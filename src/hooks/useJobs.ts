import { showConflictAlert } from "@/components/ConflictAlertDialog";
import * as Sentry from "@sentry/react";
import { useActivityLogs } from "@/hooks/useActivityLogs";
import { useApprovedDays } from "@/hooks/useApprovedDays";
import { useArrivalConfirmations } from "@/hooks/useArrivalConfirmations";
import {
  customerDbId,
  insertCustomer,
  isSelectableCustomer,
  updateCustomerRow,
  useCustomers,
} from "@/hooks/useCustomers";
import { useMalfunctionsInstallations } from "@/hooks/useMalfunctionsInstallations";
import { useOngoingServices } from "@/hooks/useOngoingServices";
import { useResumeRefresh } from "@/hooks/useResumeRefresh";
import { useScheduledFilterServices } from "@/hooks/useScheduledFilterServices";
import { supabase } from "@/integrations/supabase/client";
import { loadCustomersFromCSV } from "@/lib/csvParser";
import {
  buildUniquePhoneCardIndex,
  decideCard,
  derivedCardLinks,
  MIN_PHONE_KEY_LENGTH,
  phoneKey,
  uniqueNameIndex,
} from "@/lib/customerCardMatch";
import { formatHebrewDateTime } from "@/lib/dates";
import {
  buildDbJobUpdatePatch,
  buildInstallationInsert,
  buildMalfunctionInsert,
  buildOngoingServiceInsert,
  getDbJobRef,
  JobSyncPatch,
  NewJobInsertInput,
} from "@/lib/dbJobSync";
import { ConflictError, conditionalWrite } from "@/lib/conditionalWrite";
import { getDbSyncStatus } from "@/lib/dbSyncStatus";
import {
  FilterWriteAction,
  forgetFilterRow,
  writeFilterServiceRow,
} from "@/lib/filterServiceWrite";
import { joinJobNotes, splitJobNotes } from "@/lib/jobNotes";
import { isReturnedForReschedule } from "@/pages/job-category/assignmentBuckets";
import {
  isFilterJob,
  isIcsCustomer,
  isIcsJob,
  isInstallationCustomer,
  isInstallationJob,
  isMalfunctionCustomer,
  isMalfunctionJob,
  isOngoingCustomer,
  isOngoingJob,
  makeFilterJobId,
  makeInstallationCustomerId,
  makeInstallationJobId,
  makeMalfunctionCustomerId,
  makeMalfunctionJobId,
  makeOngoingJobId,
  parseDbCustomerId,
} from "@/lib/idConventions";
import { savePreviousVisit } from "@/lib/previousVisit";
import { buildCalendarServiceData } from "@/lib/ongoingServiceCalendar";
import {
  COMPLETION_STATUS_LABELS,
  COMPLETION_STATUS_CONFIG,
  CompletionStatus,
  Customer,
  Job,
  JOB_TYPE_CONFIG,
  JobStatus,
  JobType,
  SERVICE_TRACK_CONFIG,
  ServiceTrack,
} from "@/types";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";

export const CONFLICT_MESSAGE = "מנהל אחר שינה את המשימה בזמן שערכת. השינוי שלך לא נשמר. פתח את המשימה שוב ונסה מחדש.";

function shouldResetStoredCoords(data: Partial<Customer>) {
  const updatesAddress =
    Object.prototype.hasOwnProperty.call(data, "address") ||
    Object.prototype.hasOwnProperty.call(data, "city");
  const updatesCoords =
    Object.prototype.hasOwnProperty.call(data, "lat") ||
    Object.prototype.hasOwnProperty.call(data, "lng") ||
    Object.prototype.hasOwnProperty.call(data, "placeId");

  return updatesAddress && !updatesCoords;
}

// Hook ordering stable v2 - malfunctions added
export function useJobs() {
  const [jobs, setJobs] = useState<Job[]>([]);
  const [customersList, setCustomersList] = useState<Customer[]>([]);
  const [closedJobs, setClosedJobs] = useState<Job[]>([]);
  const { activityLogs, addLog, fetchCustomerLogs } = useActivityLogs();
  const [dataLoaded, setDataLoaded] = useState(false);
  const {
    customers: dbBaseCustomers,
    loaded: baseCustomersLoaded,
    refresh: refreshBaseCustomers,
  } = useCustomers();
  const {
    jobs: dbJobs,
    customers: dbCustomers,
    loaded: dbLoaded,
    loading: dbLoading,
    error: dbSyncError,
    lastSyncedAt: dbLastSyncedAt,
    realtimeStatus,
    refresh: refreshDbJobs,
  } = useMalfunctionsInstallations();
  const {
    jobs: scheduledFilterJobs,
    reported: reportedFilterRows,
    loaded: scheduledFilterLoaded,
    refresh: refreshScheduledFilterServices,
  } =
    useScheduledFilterServices();
  const {
    approvedDayKeys,
    lockedDayKeys,
    approveDay,
    unapproveDay,
    lockDay,
    unlockDay,
    refresh: refreshApprovedDays,
  } = useApprovedDays();
  const {
    arrivalConfirmations,
    confirmArrival,
    unconfirmArrival,
    refresh: refreshArrivalConfirmations,
  } = useArrivalConfirmations();
  const {
    jobs: ongoingJobs,
    customers: ongoingCustomers,
    services: ongoingServices,
    closedServices: closedOngoingServices,
    loaded: ongoingLoaded,
    refresh: refreshOngoingServices,
    // Re-exported below so ServiceCyclePage can edit services through THIS instance
    // instead of mounting a second useOngoingServices with its own cache.
    updateOngoingService,
    archiveOngoingService,
  } = useOngoingServices();

  // Calendar-derived service enrichment (filterReplacementMonth / serviceTrack / service
  // jobs) is rebuilt from the ongoing_services rows already fetched above, instead of
  // re-fetching and parsing the 3 MB /calendar_1.ics on every load. Same data, no extra
  // network. Kept under the `ics*` names so the existing merge effect is unchanged.
  const { customers: icsCustomers, jobs: icsJobs } = useMemo(
    () => buildCalendarServiceData(ongoingServices),
    [ongoingServices],
  );
  const icsLoaded = ongoingLoaded;
  const dbSyncStatus = getDbSyncStatus({
    loading: dbLoading,
    error: dbSyncError,
    realtimeStatus,
    loaded: dbLoaded,
  });

  // Single "everything the board needs is in" flag so the UI can reveal all job
  // types at once instead of painting synthetic filter jobs first and letting
  // the fetched malfunctions/installations pop in a beat later. It is flipped in
  // an effect (below) — after the merge effects have folded the fetched data into
  // `jobs` — not computed during render, which would go true a frame too early.
  const [boardReady, setBoardReady] = useState(false);

  // Refetch every Supabase-backed source in one call. Used by the resume listener below
  // (to recover changes the realtime socket missed while the app was backgrounded) and by
  // the header's manual refresh button.
  // Returns a promise so the header's refresh button can show a spinner for the real
  // duration. `allSettled` — one failing table must not abandon the other five.
  const refreshAll = useCallback(async () => {
    await Promise.allSettled([
      refreshDbJobs(),
      refreshScheduledFilterServices(),
      refreshOngoingServices(),
      refreshBaseCustomers(),
      refreshApprovedDays(),
      refreshArrivalConfirmations(),
    ]);
  }, [
    refreshDbJobs,
    refreshScheduledFilterServices,
    refreshOngoingServices,
    refreshBaseCustomers,
    refreshApprovedDays,
    refreshArrivalConfirmations,
  ]);

  useResumeRefresh(refreshAll);

  // Refetch every source a failed or conflicting write can touch, so the screen shows
  // what the database holds instead of the lost optimistic change.
  const refreshAfterFailure = useCallback(() => {
    void refreshDbJobs();
    void refreshScheduledFilterServices();
    void refreshOngoingServices();
  }, [refreshDbJobs, refreshScheduledFilterServices, refreshOngoingServices]);

  const handlePersistFailure = useCallback(
    (message: string, error: unknown) => {
      console.error(message, error);
      if (error instanceof ConflictError) {
        showConflictAlert(
          error.deleted ? "המשימה נמחקה או נסגרה מאז שנפתחה" : CONFLICT_MESSAGE,
        );
      } else {
        // Conflicts are expected between admins; only real save failures go to Sentry.
        Sentry.captureException(error, { extra: { message } });
        toast.error("שמירת השינוי נכשלה", {
          description: "הנתונים יסונכרנו מחדש",
        });
      }
      refreshAfterFailure();
    },
    [refreshAfterFailure],
  );

  // Writes one db-* row and resolves to its new token. `token` undefined = last-write-wins
  // (as before); a string or null = a protected save, conditional on that token.
  const persistDbJob = useCallback(
    async (jobId: string, data: JobSyncPatch, token?: string | null): Promise<string | undefined> => {
      const ref = getDbJobRef(jobId);
      if (!ref) return undefined;
      const table = () => supabase.from(ref.table);
      const patch = buildDbJobUpdatePatch(ref.table, data);

      if (token === undefined) {
        const { data: rows, error } = await table()
          .update(patch)
          .eq("id", ref.dbId)
          .select("updated_at");
        if (error) throw error;
        return (rows as { updated_at: string }[] | null)?.[0]?.updated_at;
      }
      return conditionalWrite(
        `${ref.table}:${ref.dbId}`,
        token,
        async (sent) => {
          const { data: rows, error } = await table()
            .update(patch)
            .eq("id", ref.dbId)
            .eq("updated_at", sent)
            .select("updated_at");
          return { data: rows as { updated_at: string }[] | null, error };
        },
        async () => {
          const { data: row } = await table().select("id").eq("id", ref.dbId).maybeSingle();
          return !!row;
        },
      );
    },
    [],
  );

  // Keep the in-memory job's token in step with this browser's own write.
  const applyToken = useCallback((jobId: string, updatedAt: string | undefined) => {
    if (!updatedAt) return;
    setJobs((prev) => prev.map((j) => (j.id === jobId ? { ...j, updatedAt } : j)));
  }, []);

  // Who a previous visit belongs to, for the archived row that keeps it (previousVisit.ts).
  const visitOwner = useCallback(
    (job: Job) => {
      const customer = customersList.find((c) => c.id === job.customerId);
      return {
        label: JOB_TYPE_CONFIG[job.type].label,
        customerName: customer?.name || null,
        phone: job.phone || customer?.phone || null,
        customerId: parseDbCustomerId(job.customerId),
      };
    },
    [customersList],
  );

  // Filter (ongoing-service) jobs are synthetic and have no malfunctions/installations
  // row, so persistDbJob no-ops for them. Their scheduling lives in scheduled_filter_services
  // keyed by job_key (= the synthetic job id). No blind upsert: see filterServiceWrite.ts.
  const persistFilterServiceRow = useCallback(
    (
      job: Job,
      technicianId: string,
      scheduledDate: string,
      scheduledTime: string,
      action: FilterWriteAction,
    ) =>
      writeFilterServiceRow(
        {
          job_key: job.id,
          customer_id: job.customerId,
          scheduled_date: scheduledDate,
          scheduled_time: scheduledTime || null,
          technician_id: technicianId || null,
          estimated_duration: job.estimatedDuration,
          location: job.location || "",
          city: job.city || "",
          notes: job.notes || "",
        },
        action,
        !!job.hasRow,
        visitOwner(job),
      ),
    [visitOwner],
  );

  // Persist a technician's completion report for a synthetic filter job (filter-…),
  // which has no malfunctions/installations row (persistDbJob no-ops for it). Its row
  // lives in scheduled_filter_services keyed by job_key (= the synthetic id); updating
  // it there lets the change reach the manager board via that table's realtime channel.
  const persistFilterServiceCompletion = useCallback(
    async (jobId: string, completionStatus: CompletionStatus, notes: string) => {
      const { data, error } = await supabase
        .from("scheduled_filter_services")
        .update({
          status: "completed",
          completion_status: completionStatus,
          completion_notes: notes,
          updated_at: new Date().toISOString(),
        })
        .eq("job_key", jobId)
        // A closed or returned job must not be revived by a late report.
        .neq("status", "archived")
        .neq("status", "returned")
        .select("job_key");
      if (error) throw error;
      if (!data?.length) throw new ConflictError(true);
    },
    [],
  );

  const persistDbJobSafely = useCallback(
    (jobId: string, data: JobSyncPatch, token?: string | null) => {
      void persistDbJob(jobId, data, token)
        .then((next) => applyToken(jobId, next))
        .catch((error) => handlePersistFailure(`Failed to persist job ${jobId}`, error));
    },
    [applyToken, handlePersistFailure, persistDbJob],
  );

  // Undo a technician's completion report for a synthetic filter job (filter-…),
  // mirroring persistFilterServiceCompletion in reverse: back to 'confirmed' with
  // the completion fields cleared, without touching the assignment itself.
  const persistFilterServiceReset = useCallback(async (jobId: string) => {
    const { error } = await supabase
      .from("scheduled_filter_services")
      .update({
        status: "confirmed",
        completion_status: null,
        completion_notes: null,
        updated_at: new Date().toISOString(),
      })
      .eq("job_key", jobId);
    if (error) throw error;
  }, []);

  const persistFilterServiceResetSafely = useCallback(
    (jobId: string) => {
      void persistFilterServiceReset(jobId).catch((error) =>
        handlePersistFailure(`Failed to reset filter completion ${jobId}`, error),
      );
    },
    [handlePersistFailure, persistFilterServiceReset],
  );

  const persistFilterServiceRowSafely = useCallback(
    (
      job: Job,
      technicianId: string,
      scheduledDate: string,
      scheduledTime: string,
    ) => {
      void persistFilterServiceRow(job, technicianId, scheduledDate, scheduledTime, "schedule").catch((error) =>
        handlePersistFailure(`Failed to persist scheduled filter service ${job.id}`, error),
      );
    },
    [handlePersistFailure, persistFilterServiceRow],
  );

  const persistFilterServiceCompletionSafely = useCallback(
    (jobId: string, completionStatus: CompletionStatus, notes: string) => {
      void persistFilterServiceCompletion(jobId, completionStatus, notes).catch((error) =>
        handlePersistFailure(`Failed to persist filter completion ${jobId}`, error),
      );
    },
    [handlePersistFailure, persistFilterServiceCompletion],
  );

  // Schedule a filter job to a day: persist to DB and reflect it in global jobs so it
  // renders immediately and survives refresh.
  const assignFilterService = useCallback(
    (
      job: Job,
      technicianId: string,
      scheduledDate: string,
      scheduledTime: string,
    ) => {
      persistFilterServiceRowSafely(job, technicianId, scheduledDate, scheduledTime);
      const scheduledJob: Job = {
        ...job,
        status: "confirmed",
        technicianId,
        scheduledDate,
        scheduledTime,
      };
      setJobs((prev) => {
        const withoutSelf = prev.filter((j) => j.id !== job.id);
        return [...withoutSelf, scheduledJob];
      });
    },
    [persistFilterServiceRowSafely],
  );

  // Remove a scheduled filter job: delete the DB row and drop it from global jobs.
  const unassignFilterService = useCallback((jobId: string) => {
    forgetFilterRow(jobId);
    void supabase
      .from("scheduled_filter_services")
      .delete()
      .eq("job_key", jobId)
      .then(({ error }) => {
        if (error) throw error;
      })
      .catch((error) => {
        handlePersistFailure(`Failed to remove scheduled filter service ${jobId}`, error);
      });
    setJobs((prev) => prev.filter((j) => j.id !== jobId));
  }, [handlePersistFailure]);

  // Load base customers: prefer the Supabase `customers` table (source of truth).
  // During the spreadsheet-retirement transition, fall back to the bundled
  // contacts.csv only while the customers table is still empty/unavailable.
  useEffect(() => {
    if (!baseCustomersLoaded) return;

    const setBaseCustomers = (base: Customer[]) => {
      setCustomersList((prev) => {
        const derived = prev.filter(
          (c) => isMalfunctionCustomer(c.id) || isInstallationCustomer(c.id),
        );
        return [...base, ...derived];
      });
      setDataLoaded(true);
    };

    if (dbBaseCustomers.length > 0) {
      setBaseCustomers(dbBaseCustomers);
      return;
    }

    loadCustomersFromCSV("/contacts.csv")
      .then(setBaseCustomers)
      .catch((err) => {
        console.error("Failed to load customers CSV fallback:", err);
        setDataLoaded(true);
      });
  }, [baseCustomersLoaded, dbBaseCustomers]);

  // A request row whose customer is an existing card (unique phone + same name) shows
  // under that card, not as a second customer. Customers with a scheduled filter job keep
  // their own id, because that job's id is built from it.
  // Same content keeps the same Map, so the merges below do not re-run (and overwrite
  // local edits with the last fetch) on every unrelated refresh.
  const derivedLinksRef = useRef(new Map<string, string>());
  const derivedLinks = useMemo(() => {
    const next = derivedCardLinks(
      [...dbCustomers, ...ongoingCustomers.filter((c) => isOngoingCustomer(c.id))],
      dbBaseCustomers,
      new Set([...scheduledFilterJobs, ...reportedFilterRows].map((j) => j.customerId)),
    );
    const prev = derivedLinksRef.current;
    const same = next.size === prev.size && [...next].every(([k, v]) => prev.get(k) === v);
    if (!same) derivedLinksRef.current = next;
    return derivedLinksRef.current;
  }, [dbCustomers, ongoingCustomers, dbBaseCustomers, scheduledFilterJobs, reportedFilterRows]);
  // Returned filter jobs (status 'returned'): the board regenerates them so they can
  // be rescheduled, even for a customer with no filter month (request-derived).
  const reportedFilterKeys = useMemo(
    () => new Set(reportedFilterRows.map((r) => r.jobKey)),
    [reportedFilterRows],
  );
  const linkToCards = useCallback(
    (list: Job[]) =>
      list.map((j) => {
        const card = derivedLinks.get(j.customerId);
        return card ? { ...j, customerId: card } : j;
      }),
    [derivedLinks],
  );

  // A card's history also shows the logs written under the request ids linked to it.
  const fetchLinkedCustomerLogs = useCallback(
    (customerId: string) =>
      fetchCustomerLogs(
        customerId,
        [...derivedLinks].filter(([, card]) => card === customerId).map(([id]) => id),
      ),
    [fetchCustomerLogs, derivedLinks],
  );

  // Sync malfunctions + installations from DB (replaces previous CSV loaders)
  useEffect(() => {
    if (!dataLoaded || !dbLoaded) return;

    setCustomersList((prev) => {
      const withoutDb = prev.filter(
        (c) => !isMalfunctionCustomer(c.id) && !isInstallationCustomer(c.id),
      );
      return [...withoutDb, ...dbCustomers.filter((c) => !derivedLinks.has(c.id))];
    });

    setJobs((prev) => {
      const withoutDb = prev.filter(
        (j) => !isMalfunctionJob(j.id) && !isInstallationJob(j.id),
      );
      return [...withoutDb, ...linkToCards(dbJobs)];
    });
  }, [dataLoaded, dbLoaded, dbJobs, dbCustomers, dbLastSyncedAt, derivedLinks, linkToCards]);

  // Merge persisted scheduled filter (ongoing-service) jobs from the DB. These reconcile
  // with the board's synthetic filter ids via job_key (id === job_key), so a job that was
  // scheduled to a day survives a refresh instead of disappearing.
  useEffect(() => {
    if (!scheduledFilterLoaded) return;
    setJobs((prev) => {
      // scheduled_filter_services is only for synthetic filter-… jobs. Ignore any row
      // whose job_key is a real DB id (e.g. a stale db-ongoing-* row left by the old
      // approve path) so it can't hijack the ongoing_services-sourced job of the same id.
      const filterOnly = scheduledFilterJobs.filter((j) => isFilterJob(j.id));
      const loadedIds = new Set(filterOnly.map((j) => j.id));
      // A job that came from a row which the refetch no longer returns was archived or
      // deleted (by another admin, too): drop it. Generated jobs never had a row and stay.
      const withoutLoaded = prev.filter(
        (j) => !loadedIds.has(j.id) && !(isFilterJob(j.id) && j.hasRow),
      );
      return [...withoutLoaded, ...filterOnly];
    });
  }, [scheduledFilterLoaded, scheduledFilterJobs]);

  // Merge ongoing-service request jobs from the DB (rows created via "פניה חדשה" →
  // שירות שוטף, identified by id prefix db-ongoing-). Only fallback derived customers
  // (db-ongoing-cust-) are folded in here; request rows that reference a real customer_id
  // already have their customer from useCustomers.
  useEffect(() => {
    if (!ongoingLoaded) return;
    setCustomersList((prev) => {
      const withoutOngoing = prev.filter((c) => !isOngoingCustomer(c.id));
      const derived = ongoingCustomers.filter(
        (c) => isOngoingCustomer(c.id) && !derivedLinks.has(c.id),
      );
      return [...withoutOngoing, ...derived];
    });
    setJobs((prev) => {
      const withoutOngoing = prev.filter(
        (j) => !isOngoingJob(j.id),
      );
      return [...withoutOngoing, ...linkToCards(ongoingJobs)];
    });
  }, [ongoingLoaded, ongoingJobs, ongoingCustomers, derivedLinks, linkToCards]);

  // Reveal the board only once all sources are loaded. Declared after the
  // merge effects above so, on the commit where the last source resolves, their
  // setJobs and this setBoardReady batch into one render — the skeleton hides on
  // the same frame the merged data becomes visible, never a frame early.
  useEffect(() => {
    if (dataLoaded && dbLoaded && scheduledFilterLoaded && ongoingLoaded)
      setBoardReady(true);
  }, [dataLoaded, dbLoaded, scheduledFilterLoaded, ongoingLoaded]);

  // Merge calendar service data (derived from ongoing_services): update existing customers'
  // filterReplacementMonth & serviceTrack, add calendar-only customers, and add service jobs.
  useEffect(() => {
    if (!icsLoaded || !dataLoaded || icsCustomers.length === 0) return;

    // Exact normalised names only, and only when exactly one card has the name
    // (BUG_FIX_BRIEF Problem 2 step 3): substring matching merged "דנה לוי" into
    // "דנה לוי אברהם", and a shared name is not one person.
    const icsByName = uniqueNameIndex(icsCustomers);

    // Update existing customers with calendar data (match by name). Drop any
    // previously-added calendar-only customers first so a realtime refresh re-syncs
    // instead of accumulating stale ics-c entries.
    setCustomersList((prev) => {
      const kept = prev.filter((c) => !isIcsCustomer(c.id));
      const cardsByName = uniqueNameIndex(kept);
      const updated = kept
        .map((c) => {
          const ic = cardsByName.get(c.name) === c ? icsByName.get(c.name) : undefined;
          if (ic) {
            return {
              ...c,
              filterReplacementMonth: ic.filterReplacementMonth,
              serviceTrack: c.serviceTrack || ic.serviceTrack,
              city: c.city || ic.city,
            };
          }
          return c;
        });

      // Add calendar customers whose exact name no card has.
      const newCustomers = icsCustomers.filter((ic) => !cardsByName.has(ic.name));

      return [...updated, ...newCustomers];
    });

    // Add calendar service jobs, remapping customerIds to match existing customers.
    // Drop any previously-merged ics- jobs first so a realtime refresh of the
    // underlying ongoing_services rows re-syncs instead of appending duplicates.
    setJobs((prev) => {
      const withoutIcs = prev.filter((j) => !isIcsJob(j.id));
      // Precompute lookups once: calendar customer by id, and existing customers'
      // normalized names (same case-sensitivity split as above).
      const icsById = new Map(icsCustomers.map((ic) => [ic.id, ic]));
      const cardsByName = uniqueNameIndex(
        customersList.filter((c) => !isIcsCustomer(c.id)),
      );
      const newJobs = icsJobs.map((job) => {
        const icsCustomer = icsById.get(job.customerId);
        const match = icsCustomer && cardsByName.get(icsCustomer.name);
        return match ? { ...job, customerId: match.id } : job;
      });

      return [...withoutIcs, ...newJobs];
    });
  }, [icsLoaded, dataLoaded, icsCustomers.length]); // eslint-disable-line react-hooks/exhaustive-deps

  const updateJobStatus = (jobId: string, status: JobStatus) => {
    setJobs((prev) => prev.map((j) => (j.id === jobId ? { ...j, status } : j)));
    persistDbJobSafely(jobId, { status });
  };

  const approveSchedule = (jobIds: string[]) => {
    setJobs((prev) =>
      prev.map((j) =>
        jobIds.includes(j.id) && j.status === "draft"
          ? { ...j, status: "pending_customer" as JobStatus }
          : j,
      ),
    );
  };

  // Saves a day's stops and resolves to the ids that were NOT saved.
  //
  // `protect` is for the day dialog only (BUG_FIX_BRIEF Problem 1 step 4): each db-* row
  // is written conditionally on the token of the dialog's copy (jobObjects), never on
  // `jobs`, and failures are left to the caller (one toast, one refetch). The other
  // callers (append, swap, DailyRoutePage) stay last-write-wins with per-row error toasts.
  const approveDaySchedule = (
    assignments: {
      jobId: string;
      technicianId: string;
      scheduledDate: string;
      scheduledTime: string;
    }[],
    jobObjects?: Job[],
    options?: { protect?: boolean },
  ): Promise<string[]> => {
    const protect = !!options?.protect;
    const assignmentMap = new Map(assignments.map((a) => [a.jobId, a]));
    const known = new Map(jobs.map((j) => [j.id, j]));
    const copies = new Map((jobObjects ?? []).map((j) => [j.id, j]));

    // Approving a day schedules rows too, so it has to name them exactly as assignJob
    // does. Without this an ongoing row reaches the board with customer_name still NULL
    // and its chip falls back to the task description — which is the whole reason
    // customer_name exists. This is the path the manager actually uses (day approval,
    // "add to an approved day", moving a day), so skipping it here left a steady trickle
    // of unnamed chips that a one-off backfill had to keep mopping up.
    const resolvedNames = new Map<string, string>();
    for (const job of [...jobs, ...(jobObjects ?? [])]) {
      if (!assignmentMap.has(job.id) || resolvedNames.has(job.id)) continue;
      const name = resolveOngoingIdentity(job);
      if (name) resolvedNames.set(job.id, name);
    }

    // Writes are started here, outside any setJobs updater (React may run an updater
    // twice), and awaited together below.
    const writes: { jobId: string; done: Promise<unknown> }[] = [];
    const scheduled = new Map<string, Job>();
    for (const assignment of assignments) {
      const j = known.get(assignment.jobId) ?? copies.get(assignment.jobId);
      if (!j) continue;
      // Re-approving a day must not wipe a stop the technician already reported:
      // same slot + already completed = nothing to schedule. A moved slot re-opens it.
      if (
        j.status === "completed" &&
        j.technicianId === assignment.technicianId &&
        j.scheduledDate === assignment.scheduledDate &&
        j.scheduledTime === assignment.scheduledTime
      ) {
        continue;
      }
      addLog(
        j.customerId,
        "שיבוץ",
        `שובץ לתאריך ${assignment.scheduledDate} בשעה ${assignment.scheduledTime}`,
        j.id,
      );
      // Route by id, not by type: db-ongoing-* rows are typed "filter_replacement"
      // yet live in the ongoing_services table, so routing on type wrongly sent them
      // to scheduled_filter_services and their real row never got status:'confirmed'
      // (the ongoing merge then reverted them to 'draft' → dropped from the tech view).
      if (getDbJobRef(j.id)) {
        const resolvedName = resolvedNames.get(j.id);
        const token = protect ? (copies.get(j.id)?.updatedAt ?? null) : undefined;
        const done = persistDbJob(
          j.id,
          {
            status: "confirmed",
            technicianId: assignment.technicianId,
            scheduledDate: assignment.scheduledDate,
            scheduledTime: assignment.scheduledTime,
            ...(resolvedName ? { customerName: resolvedName } : {}),
          },
          token,
        ).then((next) => applyToken(j.id, next));
        writes.push({ jobId: j.id, done });
      } else if (isFilterJob(j.id)) {
        writes.push({
          jobId: j.id,
          done: persistFilterServiceRow(
            j,
            assignment.technicianId,
            assignment.scheduledDate,
            assignment.scheduledTime,
            "save-order",
          ),
        });
      }
      scheduled.set(j.id, {
        ...j,
        status: "confirmed" as JobStatus,
        technicianId: assignment.technicianId,
        scheduledDate: assignment.scheduledDate,
        scheduledTime: assignment.scheduledTime,
      });
    }

    // Existing jobs are updated in place; jobs not in global state yet (e.g.
    // locally-generated filter jobs) are appended.
    setJobs((prev) => {
      const existingIds = new Set(prev.map((j) => j.id));
      const updated = prev.map((j) => scheduled.get(j.id) ?? j);
      for (const [id, job] of scheduled) if (!existingIds.has(id)) updated.push(job);
      return updated;
    });

    // Show the resolved names straight away — the realtime refresh that re-derives them
    // from the rows is debounced (same reason as in assignJob).
    if (resolvedNames.size > 0) {
      const byCustomerId = new Map<string, string>();
      for (const job of [...jobs, ...(jobObjects ?? [])]) {
        const name = resolvedNames.get(job.id);
        if (name) byCustomerId.set(job.customerId, name);
      }
      setCustomersList((prev) =>
        prev.map((c) =>
          byCustomerId.has(c.id) ? { ...c, name: byCustomerId.get(c.id)! } : c,
        ),
      );
    }

    return Promise.allSettled(writes.map((w) => w.done)).then((results) => {
      const failed = writes.filter((_, i) => results[i].status === "rejected");
      if (failed.length === 0) return [];
      results.forEach((r, i) => {
        if (r.status !== "rejected") return;
        if (protect) console.error(`Day save: ${writes[i].jobId} not saved`, r.reason);
        else handlePersistFailure(`Failed to persist job ${writes[i].jobId}`, r.reason);
      });
      if (protect) refreshAfterFailure();
      return failed.map((w) => w.jobId);
    });
  };

  const markJobCompletion = (
    jobId: string,
    completionStatus: CompletionStatus,
    notes: string,
  ) => {
    const statusLabels = COMPLETION_STATUS_LABELS;
    setJobs((prev) => {
      const job = prev.find((j) => j.id === jobId);
      if (job)
        addLog(
          job.customerId,
          `דיווח טכנאי: ${statusLabels[completionStatus]}`,
          notes || "ללא הערות",
          jobId,
        );
      if (job) {
        // Route by id: db-malf/inst/ongoing rows persist via persistDbJob; synthetic
        // filter-… jobs have no such row, so their completion goes to scheduled_filter_services.
        if (getDbJobRef(jobId)) {
          persistDbJobSafely(jobId, {
            status: "completed",
            completionStatus,
            completionNotes: notes,
          });
        } else if (isFilterJob(jobId)) {
          persistFilterServiceCompletionSafely(jobId, completionStatus, notes);
        }
      }
      return prev.map((j) =>
        j.id === jobId
          ? {
              ...j,
              status: "completed" as JobStatus,
              completionStatus,
              completionNotes: notes,
            }
          : j,
      );
    });
  };

  // Undo every technician completion report for a technician's day, e.g. when a
  // manager cancels day approval and chooses to reset it. Unlike returnJob, this
  // keeps the job assigned (technicianId/scheduledDate/scheduledTime untouched) —
  // only the completion report itself is cleared, back to 'confirmed'.
  const resetDayCompletions = (technicianId: string, dateStr: string) => {
    setJobs((prev) => {
      const dayJobs = prev.filter(
        (j) =>
          j.technicianId === technicianId &&
          j.scheduledDate === dateStr &&
          j.completionStatus,
      );
      dayJobs.forEach((job) => {
        // Embed the report being destroyed. The source row keeps only ONE mutable
        // completion triple, so nulling it here is the one place a visit that really
        // happened could vanish from the record — the log entry is what preserves it.
        const priorLabel = job.completionStatus
          ? COMPLETION_STATUS_LABELS[job.completionStatus]
          : "ללא דיווח";
        const priorNotes = job.completionNotes?.trim();
        addLog(
          job.customerId,
          "איפוס דיווח",
          `אישור היום בוטל — הדיווח אופס. הדיווח שהיה: ${priorLabel}${
            priorNotes ? ` — ${priorNotes}` : ""
          }`,
          job.id,
        );
        if (getDbJobRef(job.id)) {
          persistDbJobSafely(job.id, {
            status: "confirmed",
            completionStatus: null,
            completionNotes: null,
          });
        } else if (isFilterJob(job.id)) {
          persistFilterServiceResetSafely(job.id);
        }
      });
      const dayJobIds = new Set(dayJobs.map((j) => j.id));
      return prev.map((j) =>
        dayJobIds.has(j.id)
          ? {
              ...j,
              status: "confirmed" as JobStatus,
              completionStatus: undefined,
              completionNotes: undefined,
            }
          : j,
      );
    });
  };

  // Archive a synthetic filter job's scheduled_filter_services row (persistDbJob no-ops for
  // filter-… ids). Used by closeJob/archiveJob so closed/deleted filter jobs don't reload
  // onto the board or the service list.
  // "returned" (החזר קריאה) brings the job back to the picker; "archived" (closed) does not.
  const archiveFilterServiceRow = useCallback((jobId: string, status: "archived" | "returned" = "archived") => {
    // Rescheduling it later must insert or revive the archived row, not update it.
    forgetFilterRow(jobId);
    void supabase
      .from("scheduled_filter_services")
      .update({ status, updated_at: new Date().toISOString() })
      .eq("job_key", jobId)
      .then(({ error }) => {
        if (error) throw error;
      })
      .catch((error) => {
        handlePersistFailure(`Failed to archive scheduled filter service ${jobId}`, error);
      });
  }, [handlePersistFailure]);

  const closeJob = (jobId: string) => {
    setJobs((prev) => {
      const job = prev.find((j) => j.id === jobId);
      if (!job) return prev;
      // A call closed with no technician report leaves no proof of the visit (it archived
      // 4 paper-ticked stops with no status). Refuse, so the gap is visible instead.
      if (!job.completionStatus) {
        toast.error("לא ניתן לסגור קריאה בלי דיווח טכנאי (בוצע / לא בוצע / צריך לחזור)");
        return prev;
      }

      addLog(
        job.customerId,
        "סגירת קריאה",
        `קריאה ${JOB_TYPE_CONFIG[job.type].label} נסגרה`,
        jobId,
      );
      // Mark closed (archived) so the row is hidden everywhere on next load but kept in the DB.
      if (isFilterJob(jobId)) {
        archiveFilterServiceRow(jobId);
      } else {
        persistDbJobSafely(jobId, { status: "archived" });
      }
      setClosedJobs((old) => [...old, job]);

      if (job.type === "filter_replacement") {
        const customer = customersList.find((c) => c.id === job.customerId);
        const currentYear = parseInt(job.createdAt.split("-")[0]);
        const nextYear = currentYear + 1;
        const month =
          customer?.filterReplacementMonth ||
          parseInt(job.createdAt.split("-")[1]);
        const nextJobId = makeFilterJobId(nextYear, month, job.customerId);
        const existing = prev.find((j) => j.id === nextJobId);
        if (!existing) {
          addLog(
            job.customerId,
            "תזמון שירות",
            `שירות שוטף תוזמן לשנה הבאה (${nextYear})`,
            nextJobId,
          );
          const newJob: Job = {
            id: nextJobId,
            type: "filter_replacement",
            status: "draft",
            priority: "low",
            customerId: job.customerId,
            estimatedDuration: 25,
            location: customer?.address || job.location,
            city: customer?.city || job.city,
            notes: "החלפת פילטר שנתית",
            createdAt: `${nextYear}-${String(month).padStart(2, "0")}-01`,
          };
          return [...prev.filter((j) => j.id !== jobId), newJob];
        }
      }
      return prev.filter((j) => j.id !== jobId);
    });
  };

  const returnJob = (jobId: string) => {
    setJobs((prev) => {
      const job = prev.find((j) => j.id === jobId);
      if (!job) return prev;
      addLog(
        job.customerId,
        "החזרת קריאה",
        `קריאה ${JOB_TYPE_CONFIG[job.type].label} הוחזרה למאגר`,
        jobId,
      );

      // Synthetic filter (שירות שוטף) jobs have no malfunctions/installations row, so
      // persistDbJob no-ops for them and they'd stay on the board. Archive their
      // scheduled_filter_services row instead: the job drops back into the auto-generated
      // unassigned pool and no longer renders on any day, exactly as before — but the
      // row (with its date, technician and completion report) survives, so the visit
      // still shows on the board as documentation. Deleting it destroyed that outright.
      if (isFilterJob(jobId)) {
        archiveFilterServiceRow(jobId, "returned");
        return prev.filter((j) => j.id !== jobId);
      }

      // Keep the whole visit stamp — the day, the technician and the report. The manager
      // still needs to see that someone was at this customer, and clearing these was the
      // only reason a returned call vanished from the board without a trace. Only the
      // clock time goes, since the job no longer holds a slot in anyone's route.
      // `status: 'draft'` is what marks it as returned: isReturnedForReschedule() reads
      // draft + a completionStatus, which keeps the job out of the day's live chips and
      // back in the "ממתינים לשיבוץ" pool despite still carrying a date.
      persistDbJobSafely(jobId, {
        status: "draft",
        scheduledTime: null,
      });
      return prev.map((j) =>
        j.id === jobId
          ? {
              ...j,
              status: "draft" as JobStatus,
              scheduledTime: undefined,
            }
          : j,
      );
    });
  };

  // Hide a job from the active pages/board without deleting it: mark its row 'archived'
  // (kept in the DB) and drop it from local state. Synthetic filter jobs archive their
  // scheduled_filter_services row; db-malf/inst/ongoing go through persistDbJob.
  const archiveJob = useCallback(
    (jobId: string) => {
      if (isFilterJob(jobId)) {
        archiveFilterServiceRow(jobId);
      } else {
        persistDbJobSafely(jobId, { status: "archived" });
      }
      setJobs((prev) => {
        const job = prev.find((j) => j.id === jobId);
        // Leave a trace of who/what archived the job: it used to vanish with no log.
        if (job) addLog(job.customerId, "ארכוב קריאה", `קריאה ${JOB_TYPE_CONFIG[job.type].label} הועברה לארכיון`, jobId);
        return prev.filter((j) => j.id !== jobId);
      });
    },
    [archiveFilterServiceRow, persistDbJobSafely, addLog],
  );

  // A name for an ongoing_services row that has none of its own.
  //
  // Calendar rows arrive with customer_id AND customer_name null, so
  // ongoingCustomerName() names them after task_description — which is why a board chip can
  // read "תלת" or "BB", and why editing the job's notes renames it there: the description
  // is doubling as the customer's identity. When the row's phone belongs to exactly one
  // customer card we can name it independently of its description, so the name is persisted
  // into customer_name the moment the row is scheduled. That is a NAME, not a link:
  // customer_id is never written, so nothing here asserts two records are the same customer.
  //
  // Returns undefined — leaving the row untouched — unless every condition holds, because a
  // wrong confident name is worse than a description.
  const resolveOngoingIdentity = (job: Job): string | undefined => {
    if (!isOngoingJob(job.id)) return undefined;

    const customer = customersList.find((c) => c.id === job.customerId);
    // A db-cust- customer means the row has a real customer_id; leave those alone.
    if (!customer || !isOngoingCustomer(customer.id)) return undefined;

    // The only client-side way to tell "customer_name is null" from "customer_name is set":
    // when it is null the derived name IS the task description, which is the first half of
    // the displayed notes. A row that already carries its own name is never overwritten.
    if (customer.name !== splitJobNotes(job.notes).description) return undefined;

    const key = phoneKey(job.phone || customer.phone);
    if (key.length < MIN_PHONE_KEY_LENGTH) return undefined;

    const card = buildUniquePhoneCardIndex(customersList).get(key);
    if (!card?.name || card.name === customer.name) return undefined;
    return card.name;
  };

  const assignJob = (
    jobId: string,
    technicianId: string,
    scheduledDate: string,
    scheduledTime: string,
  ) => {
    // Scheduling a returned call starts a NEW visit, so its previous report has to go:
    // the row can only hold one, and leaving it would keep the job matching
    // isReturnedForReschedule() — documented, never drawn as live work again. This is
    // the point where the old visit's record is released (one row, one visit).
    const job = jobs.find((j) => j.id === jobId);
    const clearsPreviousVisit = !!job && isReturnedForReschedule(job);
    // The row is about to lose the old report, so keep the visit as proof in the log.
    if (job && clearsPreviousVisit && job.completionStatus) {
      addLog(
        job.customerId,
        "ביקור קודם",
        `ביקור ב-${job.scheduledDate ?? ""}: ${COMPLETION_STATUS_CONFIG[job.completionStatus].label}${job.completionNotes ? ` — ${job.completionNotes}` : ""}`,
        jobId,
      );
    }
    // Scheduling is where an ongoing row first needs a name on the board, so it is where
    // we give it one. Undefined for every other job type and for rows already named.
    const resolvedName = job ? resolveOngoingIdentity(job) : undefined;

    setJobs((prev) =>
      prev.map((j) =>
        j.id === jobId
          ? {
              ...j,
              technicianId,
              scheduledDate,
              scheduledTime,
              ...(clearsPreviousVisit
                ? {
                    status: "confirmed" as JobStatus,
                    completionStatus: undefined,
                    completionNotes: undefined,
                  }
                : {}),
            }
          : j,
      ),
    );
    // Show the resolved name straight away. The realtime refresh that re-derives it from
    // the row is debounced, so without this the chip keeps showing the task description for
    // a beat after it lands on the day.
    if (resolvedName && job) {
      setCustomersList((prev) =>
        prev.map((c) => (c.id === job.customerId ? { ...c, name: resolvedName } : c)),
      );
    }

    const patch: JobSyncPatch = {
      technicianId,
      scheduledDate,
      scheduledTime,
      ...(resolvedName ? { customerName: resolvedName } : {}),
      ...(clearsPreviousVisit
        ? {
            status: "confirmed" as JobStatus,
            completionStatus: null,
            completionNotes: null,
          }
        : {}),
    };
    if (!job || !clearsPreviousVisit || !job.completionStatus || !job.scheduledDate) {
      persistDbJobSafely(jobId, patch);
      return;
    }
    // Save the previous visit as its own row first; the report is cleared only after.
    const ref = getDbJobRef(jobId);
    const customer = customersList.find((c) => c.id === job.customerId);
    void (async () => {
      let customerId = parseDbCustomerId(job.customerId);
      if (!customerId && ref) {
        const { data } = await supabase.from(ref.table).select("customer_id").eq("id", ref.dbId);
        customerId = (data as { customer_id: string | null }[] | null)?.[0]?.customer_id ?? null;
      }
      await savePreviousVisit({
        ...visitOwner(job),
        customerId,
        scheduledDate: job.scheduledDate!,
        technicianId: job.technicianId ?? null,
        completionStatus: job.completionStatus!,
        completionNotes: job.completionNotes ?? null,
        address: job.location || customer?.address || null,
        city: job.city || customer?.city || null,
      });
      applyToken(jobId, await persistDbJob(jobId, patch));
    })().catch((error) => handlePersistFailure(`Failed to persist job ${jobId}`, error));
  };

  // `description` is the first half of the displayed `Job.notes` string and lives in
  // its own column per table (see src/lib/jobNotes.ts). Callers pass it separately so
  // the joined display string is never written back into `notes`; locally we re-join
  // the two halves, since `Job` only carries the combined value.
  const updateJob = (
    jobId: string,
    data: Partial<
      Pick<
        Job,
        | "location"
        | "city"
        | "notes"
        | "estimatedDuration"
        | "priority"
        | "type"
        | "phone"
      >
    > & { lat?: number; lng?: number; description?: string },
    // The token of the copy the form edited (`copy.updatedAt ?? null`). Undefined keeps
    // the old last-write-wins save; only the edit forms pass it.
    token?: string | null,
  ) => {
    const { description, ...jobFields } = data;

    setJobs((prev) =>
      prev.map((j) => {
        if (j.id !== jobId) return j;
        const next = { ...j, ...jobFields };
        if (description !== undefined) {
          const rest =
            jobFields.notes !== undefined
              ? jobFields.notes
              : splitJobNotes(j.notes).notes;
          next.notes = joinJobNotes(description, rest);
        }
        return next;
      }),
    );

    // `customerName` is identity, not an editable job field — only assignJob sets it, from
    // a phone match. Strip it here so a field added to the day-approval edit form can never
    // ride a spread into the patch and let a note edit rename the job on the board. That is
    // precisely the bug this whole path exists to close, so it is guarded structurally
    // rather than left to the caller's type.
    const { customerName: _ignored, ...persistable } = data as JobSyncPatch;
    persistDbJobSafely(jobId, persistable, token);
  };

  const unassignJob = (jobId: string) => {
    setJobs((prev) =>
      prev.map((j) =>
        j.id === jobId
          ? {
              ...j,
              status: "draft" as JobStatus,
              technicianId: undefined,
              scheduledDate: undefined,
              scheduledTime: undefined,
            }
          : j,
      ),
    );
    persistDbJobSafely(jobId, {
      technicianId: null,
      scheduledDate: null,
      scheduledTime: null,
    });
  };

  // The card a new request links to (BUG_FIX_BRIEF Problem 2 step 1). This caller cannot
  // ask the admin, so when only the phone or only the name matches a card it writes no
  // card and the request is created without one; the admin links it by hand later
  // (owner decision 2026-12-20). Never an upsert by name: that merged two different
  // people with one name into one card.
  // Cards this session inserted, by the customer they were made for. A loop that opens
  // several requests for one new customer (service-call options, follow-ups) sees a stale
  // customersList on every pass, so without this each pass inserted another card.
  const insertedCardsRef = useRef(new Map<string, Promise<Customer | undefined>>());
  const ensureCustomerInDb = useCallback(
    async (customer?: Customer): Promise<Customer | undefined> => {
      if (!customer) return undefined;
      const pending = insertedCardsRef.current.get(customer.id);
      if (pending) return pending;
      const decision = decideCard(customer, customersList);
      if (decision.kind === "reuse") return decision.card;
      if (decision.kind !== "insert") return undefined;
      const inserted = insertCustomer(customer).catch((e) => {
        console.error("Failed to back up customer to DB:", e);
        insertedCardsRef.current.delete(customer.id); // let the next request retry
        return undefined;
      });
      insertedCardsRef.current.set(customer.id, inserted);
      return inserted;
    },
    [customersList],
  );

  // Create a new request ("פניה חדשה"). It is written to its source table
  // (malfunction→malfunctions, installation→installations, filter_replacement→ongoing_services)
  // and — when no technician/date is provided — stays unscheduled, landing in the
  // "ממתינים לשיבוץ" pool and OFF the monthly board until the manager schedules it.
  const addJob = async (data: {
    type: JobType;
    customerId: string;
    technicianId: string;
    scheduledDate: string;
    scheduledTime: string;
    notes: string;
    status?: JobStatus;
    id?: string;
    estimatedDuration?: number;
    location?: string;
    city?: string;
    oneTimeCustomer?: {
      name: string;
      phone?: string;
      address?: string;
      city?: string;
    };
    // filter_replacement only — where the request sits in the service cycle
    // (ongoing_services.service_date). Independent of scheduledDate, so a service call can
    // be dated into a future month while staying unscheduled and off the board.
    serviceDate?: string;
    // What the request IS (ongoing_services.task_description). Kept apart from `notes` so
    // the two halves of the displayed Job.notes persist to their own columns.
    description?: string;
  }) => {
    // A one-time (non-client) request skips the real customer lookup/backup entirely —
    // its name/phone/address are free text on the malfunction/installation row itself,
    // same as any other request (neither table has a customer_id FK).
    const oneTime = data.oneTimeCustomer;
    const customer = oneTime
      ? undefined
      : customersList.find((c) => c.id === data.customerId);
    const config = JOB_TYPE_CONFIG[data.type];
    const persistedCustomer = oneTime
      ? undefined
      : await ensureCustomerInDb(customer);
    const location =
      data.location || (oneTime ? oneTime.address : customer?.address) || "";
    const city = data.city || (oneTime ? oneTime.city : customer?.city) || "";
    const estimatedDuration = data.estimatedDuration || config.duration;

    const input: NewJobInsertInput = {
      customerId: persistedCustomer?.id,
      customerName: (oneTime ? oneTime.name : customer?.name) || "ללא שם",
      phone: (oneTime ? oneTime.phone : customer?.phone) || "",
      city,
      address: location,
      notes: data.notes,
      taskDescription: data.description,
      productType: customer?.product || "",
      technicianId: data.technicianId || null,
      scheduledDate: data.scheduledDate || null,
      scheduledTime: data.scheduledTime || null,
      estimatedDuration,
    };

    let newId: string | null = null;
    let newDbId: string | null = null;
    let newToken: string | undefined;
    try {
      if (data.type === "malfunction") {
        const { data: row, error } = await supabase
          .from("malfunctions")
          .insert(buildMalfunctionInsert(input))
          .select("id, updated_at")
          .single();
        if (error) throw error;
        newDbId = row.id;
        newToken = row.updated_at;
        newId = makeMalfunctionJobId(row.id);
      } else if (data.type === "installation") {
        const { data: row, error } = await supabase
          .from("installations")
          .insert(buildInstallationInsert(input))
          .select("id, updated_at")
          .single();
        if (error) throw error;
        newDbId = row.id;
        newToken = row.updated_at;
        newId = makeInstallationJobId(row.id);
      } else {
        const serviceDate =
          data.serviceDate ||
          data.scheduledDate ||
          new Date().toISOString().split("T")[0];
        const { data: row, error } = await supabase
          .from("ongoing_services")
          .insert(buildOngoingServiceInsert(input, serviceDate))
          .select("id, updated_at")
          .single();
        if (error) throw error;
        newToken = row.updated_at;
        newId = makeOngoingJobId(row.id);
      }
    } catch (e) {
      console.error("Failed to persist new job:", e);
      toast.error("שמירת הפנייה נכשלה — נסה שוב");
    }

    // Optimistically mirror the synthetic customer that useMalfunctionsInstallations
    // will derive from the row on the next realtime refresh (same id scheme), so the
    // one-time customer's name/phone/address show up immediately instead of flashing
    // "ללא שם" until that refresh lands.
    let oneTimeCustomerId: string | undefined;
    if (oneTime && newDbId) {
      if (data.type === "malfunction") {
        oneTimeCustomerId = makeMalfunctionCustomerId(newDbId);
      } else if (data.type === "installation") {
        oneTimeCustomerId = makeInstallationCustomerId(newDbId);
      }
      if (oneTimeCustomerId) {
        const syntheticCustomer: Customer = {
          id: oneTimeCustomerId,
          name: oneTime.name || "ללא שם",
          phone: oneTime.phone || "",
          address: oneTime.address || "",
          city: oneTime.city || "",
          email: "",
          product: "",
          filterReplacementMonth: 0, // no filter cycle of its own
        };
        setCustomersList((prev) => [...prev, syntheticCustomer]);
      }
    }

    const newJob: Job = {
      id: newId || data.id || `j${Date.now()}`,
      type: data.type,
      status: data.status || "draft",
      priority: config.priority,
      customerId: oneTimeCustomerId || persistedCustomer?.id || data.customerId,
      technicianId: data.technicianId || undefined,
      scheduledDate: data.scheduledDate || undefined,
      scheduledTime: data.scheduledTime || undefined,
      estimatedDuration,
      location,
      city,
      // Job.notes is the joined display string (description | notes) the loaders rebuild on
      // refetch — join it the same way here so the card doesn't flicker from one to the other.
      notes: data.description
        ? joinJobNotes(data.description, data.notes)
        : data.notes,
      createdAt: new Date().toISOString().split("T")[0],
      // date stamp — when the request is opened (Hebrew display, date + time)
      openedDate: formatHebrewDateTime(),
      updatedAt: newToken,
    };
    addLog(
      newJob.customerId,
      "פתיחת קריאה",
      `${config.label} — ${data.notes}`,
      newJob.id,
    );
    setJobs((prev) => [...prev, newJob]);
    // Returned so callers can offer an undo. Note the id falls back to a local
    // `j{timestamp}` when the insert above failed — callers must check the id
    // actually names a DB row (isOngoingJob/isFilterJob) before offering to revert.
    return newJob;
  };

  const updateCustomer = useCallback(
    (customerId: string, data: Partial<Customer>) => {
      const nextData = shouldResetStoredCoords(data)
        ? { ...data, lat: undefined, lng: undefined, placeId: undefined }
        : data;

      setCustomersList((prev) =>
        prev.map((c) => (c.id === customerId ? { ...c, ...nextData } : c)),
      );
      addLog(customerId, "עדכון פרטים", "פרטי הלקוח עודכנו");

      // Persist the edit. db-cust- customers update their row directly. Any other
      // (job-derived, calendar, CSV) customer updates its card only when exactly one
      // card has its phone and name, inserts one when nothing matches, and otherwise
      // writes no card: this path cannot ask the admin (BUG_FIX_BRIEF Problem 2 step 1).
      const uuid = customerDbId(customerId);
      const existing = uuid ? undefined : customersList.find((c) => c.id === customerId);
      const decision = existing ? decideCard(existing, customersList) : undefined;
      const cardUuid = uuid ?? (decision?.kind === "reuse" ? customerDbId(decision.card.id) : null);
      if (cardUuid) {
        updateCustomerRow(cardUuid, nextData).catch((e) =>
          console.error("Failed to update customer:", e),
        );
      } else if (existing && decision?.kind === "insert") {
        insertCustomer({ ...existing, ...nextData }).catch((e) =>
          console.error("Failed to back up customer:", e),
        );
      }
    },
    [addLog, customersList],
  );

  const distributeServiceTracks = (
    assignments: {
      customerId: string;
      track: ServiceTrack;
      nextServiceDate: string;
    }[],
  ) => {
    setCustomersList((prev) => {
      const map = new Map(assignments.map((a) => [a.customerId, a]));
      return prev.map((c) => {
        const a = map.get(c.id);
        if (a) {
          addLog(
            c.id,
            "שיוך מסלול",
            `שויך למסלול ${SERVICE_TRACK_CONFIG[a.track].label} — שירות הבא: ${a.nextServiceDate}`,
          );
          return {
            ...c,
            serviceTrack: a.track,
            nextServiceDate: a.nextServiceDate,
          };
        }
        return c;
      });
    });
  };

  const recalcNextServiceDate = (customerId: string) => {
    setCustomersList((prev) =>
      prev.map((c) => {
        if (c.id !== customerId || !c.serviceTrack) return c;
        const interval = SERVICE_TRACK_CONFIG[c.serviceTrack].intervalMonths;
        const next = new Date();
        next.setMonth(next.getMonth() + interval);
        const nextDate = next.toISOString().split("T")[0];
        addLog(
          c.id,
          "עדכון מועד",
          `שירות הבא עודכן ל-${nextDate} (${SERVICE_TRACK_CONFIG[c.serviceTrack].label})`,
        );
        return { ...c, nextServiceDate: nextDate };
      }),
    );
  };

  const resetServiceCycle = useCallback(() => {
    setJobs((prev) => prev.filter((j) => j.type !== "filter_replacement"));
    setCustomersList((prev) =>
      prev.map((c) => ({ ...c, filterReplacementMonth: 0 })),
    );
  }, []);

  const getUnassignedJobs = () =>
    jobs.filter((j) => !j.technicianId && !j.scheduledDate);

  const getJobsByArea = () => {
    const grouped: Record<string, Job[]> = {};
    jobs.forEach((job) => {
      if (!grouped[job.city]) grouped[job.city] = [];
      grouped[job.city].push(job);
    });
    return grouped;
  };

  const getJobsByTechnician = (techId: string) => {
    return jobs.filter((j) => j.technicianId === techId);
  };

  // Customers that may be picked for NEW work. Soft-deleted customers stay in
  // `customersList` on purpose — every existing job resolves its display name from that
  // list, so filtering them out there would blank the name on all their history.
  // Job-derived customers (db-malf-cust-* etc.) carry no flag and are always active.
  const activeCustomers = useMemo(
    () => customersList.filter(isSelectableCustomer),
    [customersList],
  );

  return {
    reportedFilterKeys,
    derivedLinks,
    jobs,
    customersList,
    activeCustomers,
    closedJobs,
    ongoingServices,
    closedOngoingServices,
    activityLogs,
    dataLoaded,
    boardReady,
    dbSyncStatus,
    dbSyncError: dbSyncError || undefined,
    dbLastSyncedAt: dbLastSyncedAt || undefined,
    refreshDbJobs,
    refreshAll,
    refreshOngoingServices,
    updateOngoingService,
    archiveOngoingService,
    // Just the ongoing_services fetch, NOT boardReady: the service-cycle page only needs
    // this table to paint, and gating it on every source would slow it down for no gain.
    ongoingServicesLoaded: ongoingLoaded,
    updateJobStatus,
    approveSchedule,
    approveDaySchedule,
    approvedDayKeys,
    lockedDayKeys,
    approveDay,
    unapproveDay,
    lockDay,
    unlockDay,
    arrivalConfirmations,
    confirmArrival,
    unconfirmArrival,
    markJobCompletion,
    resetDayCompletions,
    closeJob,
    returnJob,
    archiveJob,
    addJob,
    updateCustomer,
    updateJob,
    assignJob,
    unassignJob,
    assignFilterService,
    unassignFilterService,
    getUnassignedJobs,
    getJobsByArea,
    getJobsByTechnician,
    fetchCustomerLogs: fetchLinkedCustomerLogs,
    addLog,
    distributeServiceTracks,
    recalcNextServiceDate,
    resetServiceCycle,
  };
}
