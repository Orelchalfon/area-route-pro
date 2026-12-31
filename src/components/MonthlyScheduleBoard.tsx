import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { AnimatedCount } from "@/components/AnimatedCount";
import {
  documentationForDay,
  useCompletedDayRecords,
} from "@/hooks/useCompletedDayRecords";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useJobsContext } from "@/contexts/JobsContext";
import { ongoingCustomerName } from "@/hooks/useOngoingServices";
import { approvedDayKey } from "@/hooks/useApprovedDays";
import { getSubArea } from "@/lib/areas";
import { technicians } from "@/data/technicians";
import { pruneFilterSnapshots } from "./monthly-schedule/filterSnapshots";
import {
  isOngoingJob,
  makeDbCustomerId,
  makeOngoingCustomerId,
  makeOngoingJobId,
} from "@/lib/idConventions";
import { Job, JOB_TYPE_CONFIG, JobType } from "@/types";
import {
  hasBoardAssignment,
  isReturnedForReschedule,
  isWaitingForAssignment,
} from "@/pages/job-category/assignmentBuckets";
import {
  addMonths,
  addWeeks,
  eachDayOfInterval,
  endOfMonth,
  addDays,
  endOfWeek,
  format,
  getDay,
  isSameMonth,
  startOfMonth,
  startOfWeek,
  subMonths,
  subWeeks,
} from "date-fns";
import { he } from "date-fns/locale";
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Filter,
  Plus,
  Wrench,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { DAY_HEADERS, MONTH_NAMES } from "./monthly-schedule/constants";
import { arrivalStateFor } from "@/hooks/useArrivalConfirmations";
import { AddToApprovedDayDialog } from "./monthly-schedule/dialogs/AddToApprovedDayDialog";
import { DayApprovalDialog } from "./monthly-schedule/dialogs/DayApprovalDialog";
import { UnifiedJobPickerDialog } from "./monthly-schedule/dialogs/UnifiedJobPickerDialog";
import { DayCell } from "./monthly-schedule/DayCell";
import type {
  DayCellActions,
  DayCellData,
} from "./monthly-schedule/dayCellTypes";
import {
  cityMatchesAreas,
  jobMatchesAreas,
} from "./monthly-schedule/regions";
import {
  DAY_START_MINUTES,
  distributeFilterJobs,
  filterEligibleCustomers,
  generateFilterJobs,
  minutesToTime,
  nextFreeMinutes,
} from "./monthly-schedule/utils";
import {
  buildSwapDayPlan,
  resolveSwapApprovals,
} from "./monthly-schedule/moveDay";

interface MonthlyScheduleBoardProps {
  jobs: Job[];
  onApprove: (jobIds: string[]) => void;
  onApproveDaySchedule: (
    assignments: {
      jobId: string;
      technicianId: string;
      scheduledDate: string;
      scheduledTime: string;
    }[],
    jobObjects?: Job[],
    options?: { protect?: boolean },
  ) => Promise<string[]>;
  onStatusChange: (jobId: string, status: string) => void;
  onAssignJob: (
    jobId: string,
    technicianId: string,
    scheduledDate: string,
    scheduledTime: string,
  ) => void;
  onUnassignJob: (jobId: string) => void;
  onAssignFilterService?: (
    job: Job,
    technicianId: string,
    scheduledDate: string,
    scheduledTime: string,
  ) => void;
  onUnassignFilterService?: (jobId: string) => void;
  onCloseJob?: (jobId: string) => void;
  onReturnJob?: (jobId: string) => void;
  // Returns the created job (when it came from addJob) so a caller can offer an undo.
  onAddJob?: (data: {
    type: JobType;
    customerId: string;
    technicianId: string;
    scheduledDate: string;
    scheduledTime: string;
    notes: string;
    serviceDate?: string;
  }) => void | Promise<Job | undefined>;
}

// Stable empty default so days with no selection don't create a new Set each render.
const EMPTY_SELECTION: Set<string> = new Set();
const EMPTY_JOBS: Job[] = [];
const EMPTY_AREAS: string[] = [];

export function MonthlyScheduleBoard({
  jobs,
  onApproveDaySchedule,
  onAssignJob,
  onUnassignJob,
  onAssignFilterService,
  onUnassignFilterService,
  onCloseJob,
  onReturnJob,
  onAddJob,
}: MonthlyScheduleBoardProps) {
  const {
    customersList,
    ongoingServices,
    boardReady,
    approvedDayKeys,
    lockedDayKeys,
    approveDay,
    unapproveDay,
    lockDay,
    unlockDay,
    resetDayCompletions,
    arrivalConfirmations,
    reportedFilterKeys,
    closedFilterKeys,
    derivedLinks,
  } = useJobsContext();
  const [currentMonth, setCurrentMonth] = useState(new Date());
  const [selectedTechId, setSelectedTechId] = useState<string>(
    technicians[0].id,
  );
  const [viewMode, setViewMode] = useState<"month" | "week">("week");
  const [currentWeekStart, setCurrentWeekStart] = useState(() =>
    startOfWeek(new Date(), { weekStartsOn: 0 }),
  );
  const [pickerState, setPickerState] = useState<{
    open: boolean;
    dateStr: string;
    dayLabel: string;
  } | null>(null);
  // Picker checkbox selections kept per day so closing/reopening the picker for
  // the same day restores what was checked (the dialog itself unmounts on close).
  const [pickerSelections, setPickerSelections] = useState<
    Record<string, Set<string>>
  >({});
  const [pendingDayReset, setPendingDayReset] = useState<string | null>(null);
  // Day awaiting the "hand this day to the other technician" confirmation.
  const [pendingDayMove, setPendingDayMove] = useState<string | null>(null);
  const [pendingDelete, setPendingDelete] = useState<{
    jobId: string;
    fromDateStr: string;
    isFilter: boolean;
  } | null>(null);
  const [approvalState, setApprovalState] = useState<{
    open: boolean;
    dateStr: string;
  } | null>(null);
  // Parked assignment awaiting the "day already approved" decision. `apply` performs the
  // original scheduling action once the manager picks append or re-plan.
  const [pendingApprovedAdd, setPendingApprovedAdd] = useState<{
    dateStr: string;
    addedJobs: Job[];
    apply: () => void;
  } | null>(null);
  // Approved days for the selected technician, derived from the persisted
  // approved_schedule_days keys (`${technicianId}|${date}`) so the green-check /
  // "messages sent" state survives a refresh and stays in sync across managers.
  const approvedDays = useMemo(() => {
    const prefix = `${selectedTechId}|`;
    const set = new Set<string>();
    approvedDayKeys.forEach((k) => {
      if (k.startsWith(prefix)) set.add(k.slice(prefix.length));
    });
    return set;
  }, [approvedDayKeys, selectedTechId]);

  // Locked days for the selected technician — same derivation as approvedDays.
  // A locked day blocks the technician's own completion-report edits (enforced
  // both client-side in TechnicianView and via Supabase RLS triggers).
  const lockedDays = useMemo(() => {
    const prefix = `${selectedTechId}|`;
    const set = new Set<string>();
    lockedDayKeys.forEach((k) => {
      if (k.startsWith(prefix)) set.add(k.slice(prefix.length));
    });
    return set;
  }, [lockedDayKeys, selectedTechId]);

  // Persist the day's stop order. The approval dialog hands over its own copies, already
  // in route order — position is the whole payload, since order is encoded as the clock
  // times this writes (10:00 + cumulative duration). Protected: each row is written only
  // if it has not changed since the dialog loaded it. Resolves to the unsaved job ids.
  const handleSaveRouteOrder = (orderedDayJobs: Job[], dateStr: string) => {
    let currentMinutes = DAY_START_MINUTES;
    const assignments = orderedDayJobs.map((job) => {
      const scheduledTime = minutesToTime(currentMinutes);
      currentMinutes += job.estimatedDuration;
      return {
        jobId: job.id,
        technicianId: selectedTechId,
        scheduledDate: dateStr,
        scheduledTime,
      };
    });

    return onApproveDaySchedule(assignments, orderedDayJobs, { protect: true });
  };

  // First approval: save the order, then mark the day approved so the technician can
  // see it — but only if every stop was saved. Re-saving an approved day goes through
  // handleSaveRouteOrder alone — calling approveDay again would re-upsert the row and
  // risk resetting its `locked` flag.
  const handleApproveDay = async (orderedDayJobs: Job[], dateStr: string) => {
    const unsaved = await handleSaveRouteOrder(orderedDayJobs, dateStr);
    if (unsaved.length === 0) approveDay(selectedTechId, dateStr);
    return unsaved;
  };

  const handleUnapproveDay = (dateStr: string, resetCompletions: boolean) => {
    unapproveDay(selectedTechId, dateStr);
    if (resetCompletions) {
      resetDayCompletions(selectedTechId, dateStr);
      toast.success("האישור בוטל ודיווחי ההשלמה אופסו");
    } else {
      toast.success("האישור בוטל — ניתן לערוך את היום");
    }
  };

  const handleToggleLock = (dateStr: string) => {
    if (lockedDays.has(dateStr)) {
      unlockDay(selectedTechId, dateStr);
      toast.success("היום שוחרר — הטכנאי יכול לערוך שוב");
    } else {
      lockDay(selectedTechId, dateStr);
      toast.success("היום ננעל — הטכנאי לא יוכל לערוך יותר");
    }
  };

  const month = currentMonth.getMonth() + 1; // 1-12
  const year = currentMonth.getFullYear();

  // Calendar days
  const monthStart = startOfMonth(currentMonth);
  const monthEnd = endOfMonth(currentMonth);
  const allDays = eachDayOfInterval({ start: monthStart, end: monthEnd });

  // Working days (Sun-Thu, not Fri/Sat), only today and forward for distribution
  const todayDate = new Date();
  todayDate.setHours(0, 0, 0, 0);
  const workingDays = allDays.filter((d) => {
    const dow = getDay(d);
    return dow !== 5 && dow !== 6;
  });
  const futureWorkingDays = workingDays.filter((d) => d >= todayDate);

  // The dates actually on screen. Week view moves `currentWeekStart` without touching
  // `currentMonth`, so anything scoped to the month silently drops the days of a week
  // that straddles a month boundary — date-scoped lookups use this range instead.
  const { rangeStart, rangeEnd } = useMemo(() => {
    if (viewMode === "week") {
      return {
        rangeStart: format(currentWeekStart, "yyyy-MM-dd"),
        rangeEnd: format(
          endOfWeek(currentWeekStart, { weekStartsOn: 0 }),
          "yyyy-MM-dd",
        ),
      };
    }
    return {
      rangeStart: format(startOfMonth(currentMonth), "yyyy-MM-dd"),
      rangeEnd: format(endOfMonth(currentMonth), "yyyy-MM-dd"),
    };
  }, [currentMonth, currentWeekStart, viewMode]);

  // Finished visits for the visible range, archived ones included. Kept out of `jobs`
  // on purpose (see useCompletedDayRecords) — they are documentation, not work.
  const { records: documentationRecords } = useCompletedDayRecords(
    rangeStart,
    rangeEnd,
  );

  // Soft-deleted customers stop producing NEW annual-filter reminders, but keep any
  // whose filter job is already scheduled onto a day — see filterEligibleCustomers.
  const eligibleForFilterJobs = useMemo(
    () => filterEligibleCustomers(customersList, jobs),
    [customersList, jobs],
  );

  // Auto-generated filter jobs for this month, merged with global state + redistributed overdue jobs
  const filterJobs = useMemo(() => {
    const generated = generateFilterJobs(month, year, eligibleForFilterJobs, jobs, reportedFilterKeys, closedFilterKeys);
    const jobMap = new Map(jobs.map((j) => [j.id, j]));
    const generatedIds = new Set(generated.map((g) => g.id));
    const generatedCustomerIds = new Set(generated.map((g) => g.customerId));

    // Merge completion data from global jobs state
    const merged = generated.map((gj) => {
      const globalJob = jobMap.get(gj.id);
      if (globalJob) {
        return {
          ...gj,
          status: globalJob.status,
          completionStatus: globalJob.completionStatus,
          completionNotes: globalJob.completionNotes,
          hasRow: globalJob.hasRow,
        };
      }
      return gj;
    });

    // Add redistributed overdue filter jobs that landed in this month (skip if customer already has a job)
    const redistributed = jobs.filter(
      (j) =>
        j.type === "filter_replacement" &&
        !generatedIds.has(j.id) &&
        !generatedCustomerIds.has(j.customerId) &&
        j.createdAt.startsWith(`${year}-${String(month).padStart(2, "0")}`),
    );
    return [...merged, ...redistributed];
  }, [month, year, jobs, eligibleForFilterJobs, reportedFilterKeys, closedFilterKeys]);

  // Generate filter jobs for a 2-week range around a given date (for the picker)
  const getFilterJobsInRange = useCallback(
    (targetDateStr: string): Job[] => {
      const targetDate = new Date(targetDateStr + "T00:00:00");
      const twoWeeksBefore = new Date(targetDate);
      twoWeeksBefore.setDate(twoWeeksBefore.getDate() - 14);
      const twoWeeksAfter = new Date(targetDate);
      twoWeeksAfter.setDate(twoWeeksAfter.getDate() + 14);

      // Collect unique year-month combos in the range
      const monthsInRange = new Set<string>();
      const d = new Date(twoWeeksBefore);
      while (d <= twoWeeksAfter) {
        monthsInRange.add(`${d.getFullYear()}-${d.getMonth() + 1}`);
        d.setDate(d.getDate() + 1);
      }

      const jobMap = new Map(jobs.map((j) => [j.id, j]));
      const allRangeJobs: Job[] = [];
      const seenCustomerIds = new Set<string>();

      monthsInRange.forEach((key) => {
        const [y, m] = key.split("-").map(Number);
        const generated = generateFilterJobs(m, y, eligibleForFilterJobs, jobs, reportedFilterKeys, closedFilterKeys);
        generated.forEach((gj) => {
          if (seenCustomerIds.has(gj.customerId)) return;
          seenCustomerIds.add(gj.customerId);
          const globalJob = jobMap.get(gj.id);
          if (globalJob) {
            allRangeJobs.push({
              ...gj,
              status: globalJob.status,
              completionStatus: globalJob.completionStatus,
              completionNotes: globalJob.completionNotes,
              hasRow: globalJob.hasRow,
            });
          } else {
            allRangeJobs.push(gj);
          }
        });
      });

      return allRangeJobs;
    },
    [eligibleForFilterJobs, jobs, reportedFilterKeys, closedFilterKeys],
  );
  const [extraFilterAssignments, setExtraFilterAssignments] = useState<
    Map<string, Job[]>
  >(new Map());
  // Session-local snapshots go stale (BUG_FIX_BRIEF Problem 1 steps 6 and 8). Once a
  // filter-… job's row is fetched, getFilterDayJobs' global branch serves the live copy;
  // once it is gone from `jobs` (archived, deleted, or lost a scheduling conflict), the
  // snapshot must not keep it on this day. db-ongoing-* entries are left alone: they
  // reach `jobs` only after the ongoing_services refetch.
  useEffect(() => {
    setExtraFilterAssignments((prev) => pruneFilterSnapshots(prev, jobs));
  }, [jobs]);
  const [dayAreaOverrides, setDayAreaOverrides] = useState<
    Map<string, string[]>
  >(new Map());
  const filterDistribution = useMemo(
    () => distributeFilterJobs(filterJobs, futureWorkingDays),
    [filterJobs, futureWorkingDays],
  );

  const getDayAreas = useCallback((dateStr: string): string[] => {
    if (dayAreaOverrides.has(dateStr)) return dayAreaOverrides.get(dateStr)!;
    // No auto-determined areas — days start empty, areas are selected manually.
    // Stable reference so the (very common) empty result does not re-render consumers
    // that take it as a prop.
    return EMPTY_AREAS;
  }, [dayAreaOverrides]);

  // Area selection is a non-destructive view filter: it only records which areas
  // are shown for the day. Nothing is unassigned, so jobs survive a refresh and
  // reappear when the day is returned to the general (no-area) view.
  const handleAreaOverride = useCallback(
    (dateStr: string, newAreas: string[]) => {
      setDayAreaOverrides((prev) => new Map(prev).set(dateStr, newAreas));
      toast.success(`אזורים עודכנו: ${newAreas.join(", ")}`);
    },
    [],
  );

  // Unassigned filter jobs (not yet distributed to any day)
  // Manually assigned jobs (malfunction/installation) for this tech & month — exclude filter jobs which are managed separately
  const manualJobs = useMemo(
    () =>
      jobs.filter(
        (j) =>
          j.type !== "filter_replacement" &&
          j.technicianId === selectedTechId &&
          j.scheduledDate &&
          j.scheduledDate.startsWith(`${year}-${String(month).padStart(2, "0")}`),
      ),
    [jobs, month, selectedTechId, year],
  );

  // Unassigned malfunction/installation jobs. Shares the requests page's definition so a
  // returned call — which keeps its date/technician as documentation — counts as waiting
  // here too and can be scheduled again from the picker.
  const unassignedManualJobs = useMemo(
    () =>
      jobs.filter(
        (j) => j.type !== "filter_replacement" && isWaitingForAssignment(j),
      ),
    [jobs],
  );

  // The counterpart pool: open work that IS already on someone's board. The picker
  // lists these as read-only rows so a manager planning one technician's day learns
  // that a call is already taken ("משובץ: דוד · 12.8") instead of not finding it at
  // all. All job types — the picker splits them into its tabs itself.
  const assignedJobs = useMemo(
    () =>
      jobs.filter(
        (j) =>
          hasBoardAssignment(j) &&
          j.status !== "completed" &&
          j.completionStatus !== "done",
      ),
    [jobs],
  );

  // Real ongoing-service ("שירות שוטף") backlog surfaced in the picker's 'שירות' tab.
  // Sourced from `ongoingServices` (same data as ServiceCyclePage) — NOT from `jobs` —
  // so all not-done calendar rows appear, not just the few app-created ones. Kept to a
  // window of the last 6 months + next 2 weeks, not done, and not yet scheduled (a
  // scheduled row becomes a real board job and drops out of this pool).
  const unassignedOngoingJobs = useMemo(() => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const windowStart = subMonths(today, 6);
    const windowEnd = addDays(today, 14);
    return ongoingServices
      .filter((s) => {
        if (s.is_done === true || s.completion_status === "done") return false;
        if (s.scheduled_date) return false;
        const d = new Date(s.service_date.slice(0, 10) + "T00:00:00");
        return d >= windowStart && d <= windowEnd;
      })
      .map<Job>((s) => ({
        id: makeOngoingJobId(s.id),
        type: "filter_replacement",
        status: "draft",
        priority: "low",
        customerId: s.customer_id
          ? makeDbCustomerId(s.customer_id)
          : makeOngoingCustomerId(s.id),
        estimatedDuration: 20,
        phone: s.phone || undefined,
        // A calendar row's db-ongoing-cust- id points at a customer nobody creates (this
        // pool is built from `services`, and useOngoingServices only emits customers for
        // rows it turns into jobs). Carry the name here, the same way `phone` is carried,
        // or the picker has nothing to render and falls back to "—".
        customerName: ongoingCustomerName(s),
        location: s.location,
        city: s.location,
        notes: s.task_description,
        createdAt: s.service_date.slice(0, 10),
        // The picker's edit form saves through updateJob, which needs the row's token.
        updatedAt: s.updated_at,
      }));
  }, [ongoingServices]);

  // Indexed by date straight off `jobs` rather than off the month-scoped `manualJobs`,
  // so a week that crosses a month boundary still shows its manual jobs. Returned calls
  // are skipped: they keep a date so the visit stays documented, but they are no longer
  // work on that day — they render through the documentation chips instead.
  const manualJobsByDate = useMemo(() => {
    const map = new Map<string, Job[]>();
    jobs.forEach((j) => {
      if (
        j.type === "filter_replacement" ||
        j.technicianId !== selectedTechId ||
        !j.scheduledDate ||
        isReturnedForReschedule(j)
      )
        return;
      const list = map.get(j.scheduledDate);
      if (list) list.push(j);
      else map.set(j.scheduledDate, [j]);
    });
    return map;
  }, [jobs, selectedTechId]);

  const getManualDayJobs = useCallback(
    (dateStr: string) => manualJobsByDate.get(dateStr) ?? EMPTY_JOBS,
    [manualJobsByDate],
  );
  const getFilterDayJobs = useCallback((dateStr: string) => {
    const localJobs = extraFilterAssignments.get(dateStr) || [];
    const localIds = new Set(localJobs.map((j) => j.id));
    // Also include filter_replacement jobs from global state that were approved/assigned to this day
    const globalFilterJobs = jobs.filter(
      (j) =>
        j.type === "filter_replacement" &&
        j.scheduledDate === dateStr &&
        j.technicianId === selectedTechId &&
        !localIds.has(j.id) &&
        // Returned calls keep their date for documentation only — not live work.
        !isReturnedForReschedule(j),
    );
    return [...localJobs, ...globalFilterJobs];
  }, [extraFilterAssignments, jobs, selectedTechId]);

  const handleFilterPickerMoveSelect = (
    jobIds: string[],
    otherDayIdsSet: Set<string>,
    dateStr: string,
  ) => {
    // Search in ranged jobs (not just current month) so adjacent-month jobs are found
    const ranged = getFilterJobsInRange(dateStr);
    const allCandidates = [...filterJobs, ...ranged];
    const seen = new Set<string>();
    const unique = allCandidates.filter((j) => {
      if (seen.has(j.id)) return false;
      seen.add(j.id);
      return true;
    });
    const selected = unique.filter((j) => jobIds.includes(j.id));
    const movedIds = new Set(jobIds.filter((id) => otherDayIdsSet.has(id)));

    withApprovedDayGuard(dateStr, selected, () => {
      setExtraFilterAssignments((prev) => {
        const next = new Map(prev);
        if (movedIds.size > 0) {
          next.forEach((dayJobs, key) => {
            if (key !== dateStr) {
              const filtered = dayJobs.filter((j) => !movedIds.has(j.id));
              if (filtered.length > 0) next.set(key, filtered);
              else next.delete(key);
            }
          });
        }
        const existing = next.get(dateStr) || [];
        next.set(dateStr, [...existing, ...selected]);
        return next;
      });
      // Persist each scheduled service so it survives a refresh. Upsert is keyed on
      // job_key, so a job moved from another day just gets its date updated in place.
      selected.forEach((job) =>
        onAssignFilterService?.(job, selectedTechId, dateStr, ""),
      );
    });
  };

  // Customer-confirmation counts per day, for the badge on each day cell.
  const dayJobCount = useCallback(
    (dateStr: string) =>
      getFilterDayJobs(dateStr).length + getManualDayJobs(dateStr).length,
    [getFilterDayJobs, getManualDayJobs],
  );
  const confirmedArrivalCount = useCallback(
    (dateStr: string) =>
      [...getFilterDayJobs(dateStr), ...getManualDayJobs(dateStr)].filter(
        (j) => arrivalStateFor(j, arrivalConfirmations.get(j.id)) === "confirmed",
      ).length,
    [getFilterDayJobs, getManualDayJobs, arrivalConfirmations],
  );

  // Documentation chips for a day: this technician's finished visits, minus anything
  // still rendered as a live job there. A completed-but-not-yet-closed job exists in
  // both places, and the board regenerates synthetic filter ids on every render, so
  // dedupe against what is actually drawn rather than against `jobs`.
  const getDayDocumentation = useCallback(
    (dateStr: string) => {
      const live = new Set<string>();
      getFilterDayJobs(dateStr).forEach((j) => live.add(j.id));
      getManualDayJobs(dateStr).forEach((j) => live.add(j.id));
      return documentationForDay(
        documentationRecords,
        dateStr,
        selectedTechId,
        live,
      ).map((r) => {
        // scheduled_filter_services holds no name of its own — resolve it here, where
        // customersList is available (customer rows are never archived). A request-derived
        // customer shown under its card (closed job, no live row) takes the card's name.
        if (!r.customerId) return r;
        const id = derivedLinks.get(r.customerId) ?? r.customerId;
        const name = customersList.find((c) => c.id === id)?.name;
        return name ? { ...r, customerName: name } : r;
      });
    },
    [
      customersList,
      derivedLinks,
      documentationRecords,
      getFilterDayJobs,
      getManualDayJobs,
      selectedTechId,
    ],
  );

  // --- Adding work to a day that is already approved ---------------------------
  // An approved day is live: the technician sees it and the customers have times. Every
  // deliberate "put this job on this day" action funnels through this guard so the
  // manager consciously chooses between appending and re-planning.
  const withApprovedDayGuard = (
    dateStr: string,
    addedJobs: Job[],
    apply: () => void,
  ) => {
    if (!approvedDays.has(dateStr) || addedJobs.length === 0) {
      apply();
      return;
    }
    setPendingApprovedAdd({ dateStr, addedJobs, apply });
  };

  // Append: give ONLY the new jobs a time, after the current last stop. Every existing
  // stop keeps its exact scheduledTime — rebuilding the whole day here would reorder it
  // by the board's filter-jobs-first grouping and destroy the saved route order.
  const handleAppendToApprovedDay = () => {
    if (!pendingApprovedAdd) return;
    const { dateStr, addedJobs, apply } = pendingApprovedAdd;
    const addedIds = new Set(addedJobs.map((j) => j.id));
    const existing = [
      ...getFilterDayJobs(dateStr),
      ...getManualDayJobs(dateStr),
    ].filter((j) => !addedIds.has(j.id));

    apply();

    let currentMinutes = nextFreeMinutes(existing);
    const assignments = addedJobs.map((job) => {
      const scheduledTime = minutesToTime(currentMinutes);
      currentMinutes += job.estimatedDuration;
      return {
        jobId: job.id,
        technicianId: selectedTechId,
        scheduledDate: dateStr,
        scheduledTime,
      };
    });
    // This is what flips the job to 'confirmed' and replaces the 08:00 placeholder —
    // the technician's screen picks it up over the existing realtime subscriptions.
    onApproveDaySchedule(assignments, addedJobs);
    setPendingApprovedAdd(null);
    toast.success(
      addedJobs.length > 1
        ? `${addedJobs.length} משימות נוספו לסוף המסלול — הטכנאי רואה את העדכון`
        : "נוסף לסוף המסלול — הטכנאי רואה את העדכון",
    );
  };

  const handleUnapproveAndReplan = () => {
    if (!pendingApprovedAdd) return;
    const { dateStr, apply } = pendingApprovedAdd;
    apply();
    handleUnapproveDay(dateStr, false);
    setPendingApprovedAdd(null);
    setApprovalState({ open: true, dateStr });
  };

  const handlePickerSelect = (jobIds: string[]) => {
    if (!pickerState) return;
    const { dateStr } = pickerState;
    const addedJobs = jobIds
      .map((id) => jobs.find((j) => j.id === id))
      .filter(Boolean) as Job[];
    withApprovedDayGuard(dateStr, addedJobs, () => {
      jobIds.forEach((jobId) => {
        onAssignJob(jobId, selectedTechId, dateStr, "08:00");
      });
    });
  };

  // Find the nearest working day (after the removed day) that has jobs in the same area
  const findNearestAreaDay = useCallback(
    (removedDateStr: string, jobCity: string): string | null => {
      const removedDate = new Date(removedDateStr + "T00:00:00");
      // Look forward through working days for same-area days. Approved days are skipped:
      // the manager did not choose this date, so a job must never land on a live route
      // behind their back — that decision belongs to the explicit add-to-approved-day flow.
      const candidates = futureWorkingDays
        .filter(
          (d) => format(d, "yyyy-MM-dd") !== removedDateStr && d >= removedDate,
        )
        .map((d) => format(d, "yyyy-MM-dd"))
        .filter((dateStr) => !approvedDays.has(dateStr));

      // First: find a day whose selected areas include this city's sub-area.
      const jobSubArea = getSubArea(jobCity);
      if (jobSubArea) {
        for (const dateStr of candidates) {
          const area = getDayAreas(dateStr);
          if (area.includes(jobSubArea)) return dateStr;
        }
      }
      // Fallback: find any day with capacity (fewer than 15 total jobs)
      for (const dateStr of candidates) {
        const filterCount = getFilterDayJobs(dateStr).length;
        const manualCount = getManualDayJobs(dateStr).length;
        if (filterCount + manualCount < 15) return dateStr;
      }
      return null;
    },
    [
      approvedDays,
      futureWorkingDays,
      getDayAreas,
      getFilterDayJobs,
      getManualDayJobs,
    ],
  );

  // Remove a filter job from its current day and reschedule to nearest same-area day
  const handleRemoveAndRescheduleFilter = useCallback(
    (jobId: string, fromDateStr: string) => {
      // db-ongoing-* are real DB rows scheduled via assignJob — move/unschedule them
      // through the DB-job path (persists to ongoing_services), not the synthetic
      // scheduled_filter_services path.
      if (isOngoingJob(jobId)) {
        const dbJob = jobs.find((j) => j.id === jobId);
        if (!dbJob) return;
        const targetDate = findNearestAreaDay(fromDateStr, dbJob.city);
        if (targetDate) {
          onAssignJob(jobId, selectedTechId, targetDate, "08:00");
          toast.success(`שירות הועבר ל-${targetDate} (${dbJob.city})`);
        } else {
          onUnassignJob(jobId);
          toast.info("המשימה הוסרה מהלו״ז — לא נמצא יום מתאים באותו אזור");
        }
        return;
      }

      const job = filterJobs.find((j) => j.id === jobId);
      if (!job) return;

      // Remove from current day
      const isAuto = (filterDistribution.get(fromDateStr) || []).some(
        (j) => j.id === jobId,
      );
      if (!isAuto) {
        setExtraFilterAssignments((prev) => {
          const next = new Map(prev);
          const dayJobs = next.get(fromDateStr) || [];
          const filtered = dayJobs.filter((j) => j.id !== jobId);
          if (filtered.length > 0) next.set(fromDateStr, filtered);
          else next.delete(fromDateStr);
          return next;
        });
      }

      // Find nearest day with same area and add there
      const targetDate = findNearestAreaDay(fromDateStr, job.city);
      if (targetDate) {
        setExtraFilterAssignments((prev) => {
          const next = new Map(prev);
          const existing = next.get(targetDate) || [];
          next.set(targetDate, [...existing, job]);
          return next;
        });
        // Upsert (keyed on job_key) moves the persisted row to the new day
        onAssignFilterService?.(job, selectedTechId, targetDate, "");
        toast.success(`שירות הועבר ל-${targetDate} (${job.city})`);
      } else {
        // No target day — drop the persisted row entirely
        onUnassignFilterService?.(jobId);
        toast.info("המשימה הוסרה מהלו״ז — לא נמצא יום מתאים באותו אזור");
      }
    },
    [
      jobs,
      filterJobs,
      filterDistribution,
      findNearestAreaDay,
      onAssignJob,
      onUnassignJob,
      onAssignFilterService,
      onUnassignFilterService,
      selectedTechId,
    ],
  );

  // Delete a filter job from the schedule (no reschedule)
  const handleDeleteFilter = useCallback(
    (jobId: string, fromDateStr: string) => {
      const isAuto = (filterDistribution.get(fromDateStr) || []).some(
        (j) => j.id === jobId,
      );
      if (!isAuto) {
        setExtraFilterAssignments((prev) => {
          const next = new Map(prev);
          const dayJobs = next.get(fromDateStr) || [];
          const filtered = dayJobs.filter((j) => j.id !== jobId);
          if (filtered.length > 0) next.set(fromDateStr, filtered);
          else next.delete(fromDateStr);
          return next;
        });
      }
      // db-ongoing-* are real ongoing_services rows — their scheduling lives on the
      // row (technician_id/scheduled_date), NOT in scheduled_filter_services. Clear it
      // via the DB-job path so the delete actually persists across a refresh.
      if (isOngoingJob(jobId)) {
        onUnassignJob(jobId);
      } else {
        onUnassignFilterService?.(jobId);
      }
      toast.info("השירות הוסר מהלו״ז");
    },
    [filterDistribution, onUnassignFilterService, onUnassignJob],
  );

  // Delete a manual job — return it to the unassigned pool
  const handleDeleteManual = useCallback(
    (jobId: string) => {
      onUnassignJob(jobId);
      toast.info("המשימה הוסרה מהלו״ז וחזרה למאגר");
    },
    [onUnassignJob],
  );

  // Move a manual job to the nearest same-area working day
  const handleMoveManual = useCallback(
    (jobId: string, fromDateStr: string) => {
      const job =
        manualJobs.find((j) => j.id === jobId) ||
        jobs.find((j) => j.id === jobId);
      if (!job) return;
      const targetDate = findNearestAreaDay(fromDateStr, job.city);
      if (targetDate) {
        onAssignJob(jobId, selectedTechId, targetDate, "08:00");
        toast.success(`המשימה הועברה ל-${targetDate} (${job.city})`);
      } else {
        toast.info("לא נמצא יום מתאים באותו אזור");
      }
    },
    [manualJobs, jobs, findNearestAreaDay, onAssignJob, selectedTechId],
  );

  // Run the actual delete once confirmed in the popup
  const confirmDelete = useCallback(() => {
    if (!pendingDelete) return;
    if (pendingDelete.isFilter) {
      handleDeleteFilter(pendingDelete.jobId, pendingDelete.fromDateStr);
    } else {
      handleDeleteManual(pendingDelete.jobId);
    }
    setPendingDelete(null);
  }, [pendingDelete, handleDeleteFilter, handleDeleteManual]);

  // Reset a whole day — unassign every job (manual + filter/service) back to the
  // pool. Replicates handleDeleteFilter/handleDeleteManual side-effects in a
  // single pass with one summary toast instead of one toast per job. Plain
  // function (not useCallback) since it closes over the render-fresh
  // getFilterDayJobs/getManualDayJobs helpers and is only invoked on confirm.
  const handleResetDay = (dateStr: string) => {
    const filters = getFilterDayJobs(dateStr);
    const manual = getManualDayJobs(dateStr);
    const count = filters.length + manual.length;
    if (count === 0) return;
    filters.forEach((j) => {
      const isAuto = (filterDistribution.get(dateStr) || []).some(
        (f) => f.id === j.id,
      );
      if (!isAuto) {
        setExtraFilterAssignments((prev) => {
          const next = new Map(prev);
          const dayJobs = (next.get(dateStr) || []).filter(
            (f) => f.id !== j.id,
          );
          if (dayJobs.length > 0) next.set(dateStr, dayJobs);
          else next.delete(dateStr);
          return next;
        });
      }
      // db-ongoing-* schedule lives on the row; others in scheduled_filter_services.
      if (isOngoingJob(j.id)) onUnassignJob(j.id);
      else onUnassignFilterService?.(j.id);
    });
    manual.forEach((j) => onUnassignJob(j.id));
    toast.info(`${count} משימות הוסרו מהיום וחזרו למאגר`);
  };

  const confirmDayReset = () => {
    if (!pendingDayReset) return;
    handleResetDay(pendingDayReset);
    setPendingDayReset(null);
  };

  // The technician a day is swapped with — there are exactly two, so the counterpart is
  // never ambiguous and needs no picker.
  const otherTech = technicians.find((t) => t.id !== selectedTechId);
  const selectedTechName =
    technicians.find((t) => t.id === selectedTechId)?.name ?? "הטכנאי";

  // The other technician's days, indexed by date. extraFilterAssignments is cleared on every
  // technician switch (see the tech buttons below), so it never holds *their* staged jobs —
  // global `jobs` is the complete picture for them. Returned calls are excluded for the same
  // reason manualJobsByDate excludes them: they keep a date as documentation but are no
  // longer work on that day.
  const otherTechJobsByDate = useMemo(() => {
    const map = new Map<string, Job[]>();
    if (!otherTech) return map;
    jobs.forEach((j) => {
      if (
        j.technicianId !== otherTech.id ||
        !j.scheduledDate ||
        isReturnedForReschedule(j)
      )
        return;
      const list = map.get(j.scheduledDate);
      if (list) list.push(j);
      else map.set(j.scheduledDate, [j]);
    });
    return map;
  }, [jobs, otherTech]);

  // Swap a whole day between the two technicians — one is sick / away, or the manager wants
  // their routes exchanged. Goes through onApproveDaySchedule rather than a loop of
  // onAssignJob: it is the only path that routes by id, so synthetic filter-… jobs reach
  // scheduled_filter_services instead of being silently dropped by persistDbJob. Both
  // directions go in one call, so there is no intermediate state where a job has two owners.
  const handleSwapDayWithOtherTech = (dateStr: string) => {
    if (!otherTech) return;
    // A locked day is closed for reporting (client-side and via RLS triggers), so stops
    // landing there could never be reported. Read off the raw keys — `lockedDays` is derived
    // for the selected technician only, whose side is already guarded by the button.
    if (lockedDayKeys.has(approvedDayKey(otherTech.id, dateStr))) {
      toast.error(`היום של ${otherTech.name} נעול — יש לשחרר אותו לפני החלפת הימים`);
      return;
    }
    const sourceDayJobs = [
      ...getFilterDayJobs(dateStr),
      ...getManualDayJobs(dateStr),
    ];
    const otherDayJobs = otherTechJobsByDate.get(dateStr) ?? EMPTY_JOBS;

    const { toOther, toSource, assignments } = buildSwapDayPlan(
      sourceDayJobs,
      otherDayJobs,
      selectedTechId,
      otherTech.id,
      dateStr,
    );

    // Combined, not per-direction: a day whose own stops were all reported can still receive
    // the other technician's work.
    if (toOther.movedJobs.length + toSource.movedJobs.length === 0) {
      toast.info("אין משימות להחלפה — כל המשימות של שני הטכנאים כבר דווחו");
      return;
    }

    onApproveDaySchedule(assignments, [
      ...toOther.movedJobs,
      ...toSource.movedJobs,
    ]);

    // Drop the outgoing jobs from the session-local map. It is keyed by date only (not by
    // technician), so leaving them there would keep painting them on the source technician's
    // board until the next tech switch. The incoming ones need no entry — they arrive through
    // the global branch of getFilterDayJobs.
    const movedIds = new Set(toOther.movedJobs.map((j) => j.id));
    setExtraFilterAssignments((prev) => {
      const dayJobsLocal = prev.get(dateStr);
      if (!dayJobsLocal) return prev;
      const next = new Map(prev);
      const remaining = dayJobsLocal.filter((j) => !movedIds.has(j.id));
      if (remaining.length > 0) next.set(dateStr, remaining);
      else next.delete(dateStr);
      return next;
    });

    // The approval follows the work — TechnicianView only shows days approved for that
    // technician. Applied only where it changes: re-upserting an approved row would risk its
    // `locked` flag, and unapproveDay deletes the row (and with it the lock), which is why a
    // lock is never carried across a swap.
    const nextApproval = resolveSwapApprovals({
      sourceApproved: approvedDays.has(dateStr),
      otherApproved: approvedDayKeys.has(approvedDayKey(otherTech.id, dateStr)),
      sourceMoved: toOther.movedJobs.length,
      otherMoved: toSource.movedJobs.length,
      sourceSkipped: toOther.skippedJobs.length,
      otherSkipped: toSource.skippedJobs.length,
    });
    // Raw approveDay/unapproveDay, never handleUnapproveDay — that one can reset the day's
    // completions, and the reports on stay-behind stops have to survive the swap.
    if (nextApproval.source !== approvedDays.has(dateStr)) {
      if (nextApproval.source) approveDay(selectedTechId, dateStr);
      else unapproveDay(selectedTechId, dateStr);
    }
    const otherKey = approvedDayKey(otherTech.id, dateStr);
    if (nextApproval.other !== approvedDayKeys.has(otherKey)) {
      if (nextApproval.other) approveDay(otherTech.id, dateStr);
      else unapproveDay(otherTech.id, dateStr);
    }

    // A swap with an empty day on one side is a plain hand-over — say so rather than
    // reporting "0 משימות" in one of the two directions.
    const outgoing = toOther.movedJobs.length;
    const incoming = toSource.movedJobs.length;
    toast.success(
      incoming === 0
        ? outgoing > 1
          ? `${outgoing} משימות הועברו ל${otherTech.name}`
          : `המשימה הועברה ל${otherTech.name}`
        : outgoing === 0
          ? incoming > 1
            ? `${incoming} משימות של ${otherTech.name} עברו ל${selectedTechName}`
            : `משימה של ${otherTech.name} עברה ל${selectedTechName}`
          : `הימים הוחלפו — ${outgoing} משימות ל${otherTech.name}, ${incoming} משימות ל${selectedTechName}`,
    );
    const reported = toOther.skippedJobs.length + toSource.skippedJobs.length;
    if (reported > 0) {
      toast.info(
        reported > 1
          ? `${reported} משימות שכבר דווחו נשארו אצל הטכנאים שביצעו אותן`
          : "משימה שכבר דווחה נשארה אצל הטכנאי שביצע אותה",
      );
    }
  };

  const confirmDayMove = () => {
    if (!pendingDayMove) return;
    handleSwapDayWithOtherTech(pendingDayMove);
    setPendingDayMove(null);
  };

  // Every action in the approval dialog's menu replaces that dialog with another modal.
  // Close it first and defer the next one a tick: Radix locks <body> pointer-events while
  // a modal is open and restores it on unmount, and mounting the replacement in the same
  // commit can leave that lock behind (same reason the print item defers window.print()).
  // It is also the honest thing to show — a reset empties the day and a swap trades it away,
  // so the route sitting behind the confirmation would be stale either way.
  const swapDialog = (next: () => void) => {
    setApprovalState(null);
    window.setTimeout(next, 0);
  };

  // Stats
  const stats = useMemo(() => {
    const filterCount = filterJobs.length;
    // Manually-scheduled ongoing services (filter jobs) count as manual assignments too.
    // Mirror getFilterDayJobs' sources — session-local extraFilterAssignments and persisted
    // global jobs — deduped by id (a fresh add lives in both).
    const monthPrefix = `${year}-${String(month).padStart(2, "0")}`;
    const manualFilterIds = new Set<string>();
    extraFilterAssignments.forEach((dayJobs, dateStr) => {
      if (dateStr.startsWith(monthPrefix))
        dayJobs.forEach((j) => manualFilterIds.add(j.id));
    });
    jobs.forEach((j) => {
      if (
        j.type === "filter_replacement" &&
        j.technicianId === selectedTechId &&
        j.scheduledDate?.startsWith(monthPrefix)
      ) {
        manualFilterIds.add(j.id);
      }
    });
    const manualAssigned = manualJobs.length + manualFilterIds.size;
    const unassigned = unassignedManualJobs.length;
    return [
      { label: "שירות שוטף", count: filterCount, color: "bg-info" },
      { label: "משובצים ידנית", count: manualAssigned, color: "bg-secondary" },
      {
        label: "ממתינים לשיבוץ",
        count: unassigned,
        color: "bg-muted-foreground",
      },
    ];
  }, [
    filterJobs,
    manualJobs,
    unassignedManualJobs,
    extraFilterAssignments,
    jobs,
    selectedTechId,
    month,
    year,
  ]);

  // Calendar grid padding
  const startDow = getDay(monthStart); // 0=Sun

  const today = format(new Date(), "yyyy-MM-dd");

  // One place that turns a calendar day into the shape both surfaces render:
  // the desktop 7-column DayCell and the mobile MobileDayAgenda card. Every
  // context read and every filter decision stays here, so the two can never
  // drift on what a day contains — they only differ in how they draw it.
  const buildDayData = useCallback(
    (day: Date, isWeekView: boolean): DayCellData => {
      const dateStr = format(day, "yyyy-MM-dd");
      const dow = getDay(day);
      const isWeekend = dow === 5 || dow === 6;
      const inCurrentMonth = isWeekView ? true : isSameMonth(day, currentMonth);
      const dayAreas = !isWeekend && inCurrentMonth ? getDayAreas(dateStr) : [];
      // Area selection is a non-destructive view filter — hide jobs that
      // don't match the selected areas (jobMatchesAreas returns true for
      // all jobs when dayAreas is empty, i.e. the general view).
      const filterJobs = getFilterDayJobs(dateStr).filter((j) =>
        jobMatchesAreas(j, dayAreas),
      );
      const manualJobs = getManualDayJobs(dateStr).filter((j) =>
        jobMatchesAreas(j, dayAreas),
      );
      const allDayDocumentation =
        !isWeekend && inCurrentMonth ? getDayDocumentation(dateStr) : [];
      const documentation = allDayDocumentation.filter((r) =>
        cityMatchesAreas(r.city, dayAreas),
      );
      // The day's real contents, before the area view-filter. Everything that
      // decides whether the day can be opened or acted on reads this — gating on
      // the filtered lists would make a full day unreachable the moment the
      // manager selects an area none of its jobs match.
      const totalDayJobs =
        !isWeekend && inCurrentMonth ? dayJobCount(dateStr) : 0;

      return {
        day,
        dateStr,
        isWeekend,
        isToday: dateStr === today,
        inCurrentMonth,
        dayLabel: isWeekend ? "" : format(day, "EEEE d/M", { locale: he }),
        dayAreas,
        filterJobs,
        manualJobs,
        documentation,
        totalMinutes:
          filterJobs.reduce((s, j) => s + j.estimatedDuration, 0) +
          manualJobs.reduce((s, j) => s + j.estimatedDuration, 0),
        totalDayJobs,
        hasDocumentation: allDayDocumentation.length > 0,
        isOpenable: totalDayJobs > 0 || allDayDocumentation.length > 0,
        isApproved: approvedDays.has(dateStr),
        isLocked: lockedDays.has(dateStr),
        confirmedCount: confirmedArrivalCount(dateStr),
      };
    },
    [
      approvedDays,
      confirmedArrivalCount,
      currentMonth,
      dayJobCount,
      getDayAreas,
      getDayDocumentation,
      getFilterDayJobs,
      getManualDayJobs,
      lockedDays,
      today,
    ],
  );

  // Clicking a day IS the way into it, and there is now one dialog behind that
  // click. A day with live work opens on its route; a past day holding only
  // documentation opens on the technician's notes and the close/return-call
  // actions, which the approval dialog absorbed from the old detail view.
  const openDay = useCallback(
    (dateStr: string) => {
      if (dayJobCount(dateStr) > 0 || getDayDocumentation(dateStr).length > 0)
        setApprovalState({ open: true, dateStr });
    },
    [dayJobCount, getDayDocumentation],
  );

  // Callbacks out of the presentational day components — every one of these is
  // an existing board handler; no new state and no new persistence path.
  const dayActions = useMemo<DayCellActions>(
    () => ({
      onOpenDay: openDay,
      onAreaChange: (dateStr, areas) => {
        if (areas.length > 0) {
          handleAreaOverride(dateStr, areas);
        } else {
          // Allow clearing all areas
          setDayAreaOverrides((prev) => {
            const next = new Map(prev);
            next.delete(dateStr);
            return next;
          });
        }
      },
      onAddTask: (dateStr, dayLabel) =>
        setPickerState({ open: true, dateStr, dayLabel }),
      onSwapDay: (dateStr) => setPendingDayMove(dateStr),
      onResetDay: (dateStr) => setPendingDayReset(dateStr),
      onRemoveJob: (jobId, fromDateStr, isFilter) =>
        setPendingDelete({ jobId, fromDateStr, isFilter }),
      onMoveJobNext: (jobId, dateStr, isFilter) =>
        isFilter
          ? handleRemoveAndRescheduleFilter(jobId, dateStr)
          : handleMoveManual(jobId, dateStr),
    }),
    [
      handleAreaOverride,
      handleMoveManual,
      handleRemoveAndRescheduleFilter,
      openDay,
    ],
  );

  return (
    <div dir='rtl' className='space-y-5'>
      {/* Tech toggle */}
      <div className='flex items-center gap-2'>
        {technicians.map((tech) => (
          <Button
            key={tech.id}
            variant={selectedTechId === tech.id ? "default" : "outline"}
            size='sm'
            onClick={() => {
              setSelectedTechId(tech.id);
              setExtraFilterAssignments(new Map());
              setDayAreaOverrides(new Map());
            }}>
            <div className='w-5 h-5 rounded-full bg-gradient-secondary flex items-center justify-center text-secondary-foreground font-bold text-xs ml-1.5'>
              {tech.name[0]}
            </div>
            {tech.name}
          </Button>
        ))}
      </div>

      {/* View mode toggle + Navigator */}
      <div className='flex items-center justify-between'>
        <div className='flex items-center gap-1'>
          {/* Backward navigation is open: past days are the documentation view — the
              record of what was actually done — so they have to be reachable. */}
          <Button
            variant='ghost'
            size='sm'
            title='חזור אחורה'
            onClick={() => {
              if (viewMode === "month")
                setCurrentMonth((prev) => subMonths(prev, 1));
              else setCurrentWeekStart((prev) => subWeeks(prev, 1));
            }}>
            <ChevronRight className='w-4 h-4' />
          </Button>
        </div>
        <div className='flex items-center gap-3'>
          <h3 className='text-lg font-bold text-card-foreground'>
            {viewMode === "month"
              ? `${MONTH_NAMES[month - 1]} ${year}`
              : `${format(currentWeekStart, "d/M")} – ${format(endOfWeek(currentWeekStart, { weekStartsOn: 0 }), "d/M/yyyy")}`}
          </h3>
          {viewMode === "month" ? (
            <div className='flex items-center gap-1'>
              {(() => {
                // Calculate week starts for this month
                const weeks: Date[] = [];
                let ws = startOfWeek(monthStart, { weekStartsOn: 0 });
                while (ws <= monthEnd) {
                  weeks.push(ws);
                  ws = addWeeks(ws, 1);
                }
                
                return weeks.map((ws, i) => (
                  <Button
                    key={format(ws, "yyyy-MM-dd")}
                    variant='outline'
                    size='sm'
                    onClick={() => {
                      setCurrentWeekStart(ws);
                      setViewMode("week");
                    }}
                    className='gap-1 text-xs px-2'>
                    <ZoomIn className='w-3 h-3' />
                    שבוע {i + 1}
                  </Button>
                ));
              })()}
            </div>
            ) : (
              <Button
                variant='outline'
                size='sm'
                onClick={() => setViewMode("month")}
                className='gap-1.5'>
                <ZoomOut className='w-3.5 h-3.5' />
                תצוגת חודש
              </Button>
            )}
          </div>
          <div className='flex items-center gap-1'>
            <Button
              variant='ghost'
              size='sm'
              onClick={() => {
                if (viewMode === "month")
                  setCurrentMonth((prev) => addMonths(prev, 1));
                else setCurrentWeekStart((prev) => addWeeks(prev, 1));
              }}>
              <ChevronLeft className='w-4 h-4' />
            </Button>
          </div>
        </div>

      {/* Stats */}
      <div className='grid grid-cols-3 gap-4'>
        {stats.map((s) => (
          <div
            key={s.label}
            className='bg-card rounded-xl shadow-card p-4 flex items-center gap-4'>
            <div className={`w-4 h-4 rounded-full ${s.color}`} />
            <div>
              {boardReady ? (
                <AnimatedCount
                  value={s.count}
                  className='block text-2xl font-bold text-card-foreground'
                />
              ) : (
                <Skeleton className='h-7 w-10 mb-1' />
              )}
              <p className='text-sm text-muted-foreground'>{s.label}</p>
            </div>
          </div>
        ))}
      </div>

      {/* Legend */}
      <div className='flex items-center gap-5 text-sm text-muted-foreground'>
        <div className='flex items-center gap-1.5'>
          <Filter className='w-4 h-4 text-info' /> שירות שוטף
        </div>
        <div className='flex items-center gap-1.5'>
          <AlertTriangle className='w-4 h-4 text-destructive' /> תקלה
        </div>
        <div className='flex items-center gap-1.5'>
          <Wrench className='w-4 h-4 text-secondary' /> התקנה
        </div>
      </div>

      {/* Calendar grid */}
      {!boardReady ? (
        <div className='bg-card rounded-xl shadow-card overflow-x-auto'>
          {/* Day headers stay real; only the cells are placeholders so the whole
              board reveals at once when every job source has loaded. */}
          <div className='grid grid-cols-7 border-b border-border min-w-175'>
            {DAY_HEADERS.map((d, i) => (
              <div
                key={d}
                className={`text-center py-2.5 text-sm font-semibold ${i === 5 || i === 6 ? "text-muted-foreground/50" : "text-card-foreground"}`}>
                {d}
              </div>
            ))}
          </div>
          <div className='grid grid-cols-7 min-w-175'>
            {Array.from({
              length: viewMode === "week" ? 7 : startDow + allDays.length,
            }).map((_, i) => (
              <div
                key={`sk-${i}`}
                className={`${viewMode === "week" ? "min-h-70" : "min-h-32.5"} border-b border-r border-border p-1.5 space-y-1.5`}>
                <Skeleton className='h-4 w-5' />
                <Skeleton className='h-5 w-full' />
                <Skeleton className='h-5 w-2/3' />
              </div>
            ))}
          </div>
        </div>
      ) : (
        (() => {
          const isWeekView = viewMode === "week";
          // A week cell is ~7x taller than a month cell, so it can list the day in
          // full; a month cell has room for two chips before it overflows.
          const maxShow = isWeekView ? 20 : 2;
          const weekEnd = endOfWeek(currentWeekStart, { weekStartsOn: 0 });
        const displayDays = isWeekView
          ? eachDayOfInterval({ start: currentWeekStart, end: weekEnd })
          : allDays;
        const emptyBefore = isWeekView ? 0 : startDow;

        return (
          <div className='bg-card rounded-xl shadow-card overflow-x-auto'>
            {/* Day headers — min-width lets the 7-col grid scroll on mobile instead of crushing */}
            <div className='grid grid-cols-7 border-b border-border min-w-175'>
              {DAY_HEADERS.map((d, i) => (
                <div
                  key={d}
                  className={`text-center py-2.5 text-sm font-semibold ${i === 5 || i === 6 ? "text-muted-foreground/50" : "text-card-foreground"}`}>
                  {d}
                </div>
              ))}
            </div>

            {/* Calendar cells */}
            <div className='grid grid-cols-7 min-w-175'>
              {Array.from({ length: emptyBefore }).map((_, i) => (
                <div
                  key={`empty-${i}`}
                  className={`${isWeekView ? "min-h-70" : "min-h-32.5"} border-b border-r border-border bg-muted/20`}
                />
              ))}

              {displayDays.map((day) => {
                const data = buildDayData(day, isWeekView);
                return (
                  <DayCell
                    key={data.dateStr}
                    data={data}
                    isWeekView={isWeekView}
                    maxShow={maxShow}
                    otherTechName={otherTech?.name}
                    {...dayActions}
                  />
                );
              })}
            </div>
          </div>
        );
        })()
      )}

      {/* Add button for days that already have jobs */}
      <div className='flex justify-center'>
        <Button
          variant='outline'
          size='sm'
          onClick={() => {
            // Find next available working day
            const nextDay =
              workingDays.find((d) => format(d, "yyyy-MM-dd") >= today) ||
              workingDays[0];
            const dateStr = format(nextDay, "yyyy-MM-dd");
            setPickerState({
              open: true,
              dateStr,
              dayLabel: format(nextDay, "EEEE d/M", { locale: he }),
            });
          }}>
          <Plus className='w-4 h-4 ml-1' />
          הוסף משימה ידנית
        </Button>
      </div>

      {/* Picker dialog */}
      {pickerState &&
        (() => {
          const dayAreas = getDayAreas(pickerState.dateStr);
          const dayExistingFilters = getFilterDayJobs(pickerState.dateStr);
          const dayExistingIds = new Set(dayExistingFilters.map((j) => j.id));

          // Get filter jobs within 2-week range of this day
          const rangedFilterJobs = getFilterJobsInRange(pickerState.dateStr);
          const assignedIds = new Set<string>();
          extraFilterAssignments.forEach((dayJobs) =>
            dayJobs.forEach((j) => assignedIds.add(j.id)),
          );
          // Also mark jobs already assigned via global state
          jobs
            .filter((j) => j.type === "filter_replacement" && j.scheduledDate)
            .forEach((j) => assignedIds.add(j.id));

          const unassignedRangedFilters = rangedFilterJobs.filter(
            (j) => !assignedIds.has(j.id) && !dayExistingIds.has(j.id),
          );

          const fromOtherDays: Job[] = [];
          const allOtherDayIdSet = new Set<string>();
          extraFilterAssignments.forEach((dayJobs, dStr) => {
            if (dStr === pickerState.dateStr) return;
            dayJobs.forEach((j) => {
              if (!dayExistingIds.has(j.id)) {
                fromOtherDays.push(j);
                allOtherDayIdSet.add(j.id);
              }
            });
          });

          // Jobs already sitting on THIS day for THIS technician are visible on the
          // board behind the dialog — no need to repeat them. A job on the same date
          // under the other technician is deliberately kept: that is exactly the
          // double-booking the manager needs to see.
          const assignedElsewhere = assignedJobs.filter(
            (j) =>
              !(
                j.scheduledDate === pickerState.dateStr &&
                j.technicianId === selectedTechId
              ),
          );

          return (
            <UnifiedJobPickerDialog
              open={pickerState.open}
              onClose={() => setPickerState(null)}
              unassignedManualJobs={unassignedManualJobs}
              assignedJobs={assignedElsewhere}
              unassignedFilterJobs={unassignedRangedFilters}
              unassignedOngoingJobs={unassignedOngoingJobs}
              filterJobsFromOtherDays={fromOtherDays}
              otherDayIds={allOtherDayIdSet}
              onSelectManualJobs={handlePickerSelect}
              onSelectOngoingJobs={handlePickerSelect}
              onSelectFilterJobs={(jobIds, odi) =>
                handleFilterPickerMoveSelect(jobIds, odi, pickerState.dateStr)
              }
              dayLabel={pickerState.dayLabel}
              dayAreas={dayAreas}
              selectedJobIds={
                pickerSelections[pickerState.dateStr] ?? EMPTY_SELECTION
              }
              onSelectedJobIdsChange={(next) =>
                setPickerSelections((prev) => ({
                  ...prev,
                  [pickerState.dateStr]: next,
                }))
              }
            />
          );
        })()}

      {/* Day approval dialog */}
      {approvalState && (
        <DayApprovalDialog
          open={approvalState.open}
          onClose={() => setApprovalState(null)}
          dateStr={approvalState.dateStr}
          dayJobs={getManualDayJobs(approvalState.dateStr)}
          filterJobs={getFilterDayJobs(approvalState.dateStr)}
          onApprove={handleApproveDay}
          onSaveRouteOrder={handleSaveRouteOrder}
          onUnapprove={handleUnapproveDay}
          approvedDays={approvedDays}
          isLocked={lockedDays.has(approvalState.dateStr)}
          onToggleLock={() => handleToggleLock(approvalState.dateStr)}
          onAddJob={onAddJob}
          dayAreas={getDayAreas(approvalState.dateStr)}
          technicianName={
            technicians.find((t) => t.id === selectedTechId)?.name || "הטכנאי"
          }
          documentation={getDayDocumentation(approvalState.dateStr)}
          onRemoveJob={(jobId) => {
            const isFilter = filterJobs.some((j) => j.id === jobId);
            setPendingDelete({
              jobId,
              fromDateStr: approvalState.dateStr,
              isFilter,
            });
          }}
          onCloseJob={onCloseJob}
          onReturnJob={onReturnJob}
          onResetDay={() =>
            swapDialog(() => setPendingDayReset(approvalState.dateStr))
          }
          onMoveDayToOtherTech={
            otherTech
              ? () => swapDialog(() => setPendingDayMove(approvalState.dateStr))
              : undefined
          }
          otherTechName={otherTech?.name}
          moveDisabled={
            !!otherTech &&
            lockedDayKeys.has(approvedDayKey(otherTech.id, approvalState.dateStr))
          }
        />
      )}

      {/* Adding work to a day whose route is already live */}
      {pendingApprovedAdd && (
        <AddToApprovedDayDialog
          open
          onOpenChange={(o) => {
            if (!o) setPendingApprovedAdd(null);
          }}
          dayLabel={format(
            new Date(pendingApprovedAdd.dateStr + "T00:00:00"),
            "EEEE d/M",
            { locale: he },
          )}
          technicianName={
            technicians.find((t) => t.id === selectedTechId)?.name || "הטכנאי"
          }
          jobLabel={
            JOB_TYPE_CONFIG[pendingApprovedAdd.addedJobs[0].type]?.label || "משימה"
          }
          jobCount={pendingApprovedAdd.addedJobs.length}
          onAppendToRoute={handleAppendToApprovedDay}
          onUnapproveAndReplan={handleUnapproveAndReplan}
        />
      )}

      {/* Delete confirmation */}
      <AlertDialog
        open={!!pendingDelete}
        onOpenChange={(o) => {
          if (!o) setPendingDelete(null);
        }}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle className='text-right'>הסרת משימה מהלו״ז</AlertDialogTitle>
            <AlertDialogDescription className='text-right'>
              {(() => {
                if (!pendingDelete) return "האם להסיר את המשימה מהלו״ז?";
                const job =
                  [...filterJobs, ...manualJobs].find(
                    (j) => j.id === pendingDelete.jobId,
                  ) || jobs.find((j) => j.id === pendingDelete.jobId);
                const name = job
                  ? customersList.find((c) => c.id === job.customerId)?.name
                  : undefined;
                return name
                  ? `האם להסיר את המשימה של ${name} מהלו״ז?`
                  : "האם להסיר את המשימה מהלו״ז?";
              })()}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>ביטול</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDelete}
              className='bg-destructive text-destructive-foreground hover:bg-destructive/90'>
              הסר
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Day reset confirmation */}
      <AlertDialog
        open={!!pendingDayReset}
        onOpenChange={(o) => {
          if (!o) setPendingDayReset(null);
        }}>
        <AlertDialogContent dir='rtl'>
          <AlertDialogHeader>
            <AlertDialogTitle className='text-right'>איפוס יום</AlertDialogTitle>
            <AlertDialogDescription className='text-right'>
              {(() => {
                if (!pendingDayReset) return "האם להסיר את כל המשימות מהיום?";
                const count =
                  getFilterDayJobs(pendingDayReset).length +
                  getManualDayJobs(pendingDayReset).length;
                const label = format(
                  new Date(pendingDayReset + "T00:00:00"),
                  "EEEE d/M",
                  { locale: he },
                );
                return `האם להסיר את כל ${count} המשימות מ${label} ולהחזירן למאגר?`;
              })()}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>ביטול</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDayReset}
              className='bg-destructive text-destructive-foreground hover:bg-destructive/90'>
              הסר הכל
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Swap-the-day-with-the-other-technician confirmation */}
      <AlertDialog
        open={!!pendingDayMove}
        onOpenChange={(o) => {
          if (!o) setPendingDayMove(null);
        }}>
        <AlertDialogContent dir='rtl'>
          <AlertDialogHeader>
            <AlertDialogTitle className='text-right'>
              החלפת ימים בין הטכנאים
            </AlertDialogTitle>
            <AlertDialogDescription className='text-right'>
              {(() => {
                if (!pendingDayMove || !otherTech) return "";
                if (lockedDayKeys.has(approvedDayKey(otherTech.id, pendingDayMove))) {
                  return `היום הזה נעול אצל ${otherTech.name} — יש לשחרר את הנעילה לפני החלפת הימים.`;
                }
                const label = format(
                  new Date(pendingDayMove + "T00:00:00"),
                  "EEEE d/M",
                  { locale: he },
                );
                const sourceJobs = [
                  ...getFilterDayJobs(pendingDayMove),
                  ...getManualDayJobs(pendingDayMove),
                ];
                const otherJobs =
                  otherTechJobsByDate.get(pendingDayMove) ?? EMPTY_JOBS;
                const sourceMovable = sourceJobs.filter((j) => !j.completionStatus);
                const otherMovable = otherJobs.filter((j) => !j.completionStatus);
                const sourceReported = sourceJobs.length - sourceMovable.length;
                const otherReported = otherJobs.length - otherMovable.length;

                const lines: string[] = [];
                if (otherMovable.length === 0) {
                  // Nothing comes back — this is the plain hand-over.
                  lines.push(
                    `להעביר את ${sourceMovable.length} המשימות של ${label} ל${otherTech.name}?`,
                  );
                } else if (sourceMovable.length === 0) {
                  // Nothing goes out — everything here was already reported.
                  lines.push(
                    `להעביר את ${otherMovable.length} המשימות של ${otherTech.name} ב${label} ל${selectedTechName}?`,
                  );
                } else {
                  lines.push(
                    `להחליף בין הימים של ${label}? ${sourceMovable.length} משימות של ${selectedTechName} יעברו ל${otherTech.name}, ו-${otherMovable.length} משימות של ${otherTech.name} יעברו ל${selectedTechName}.`,
                  );
                }
                if (sourceReported + otherReported === 0) {
                  lines.push(
                    "השעות של כל המשימות נשמרות כמו שהן, כולל אישורי ההגעה של הלקוחות.",
                  );
                } else {
                  lines.push(
                    `${sourceReported + otherReported} משימות שכבר דווחו יישארו אצל הטכנאים שביצעו אותן ושומרות את מקומן במסלול, והמשימות שעוברות אליהם ייקבעו אחריהן — הלקוחות שלהן יצטרכו לאשר שוב את שעת ההגעה.`,
                  );
                }
                if (
                  approvedDays.has(pendingDayMove) ||
                  approvedDayKeys.has(approvedDayKey(otherTech.id, pendingDayMove))
                ) {
                  lines.push("אישור היום עובר יחד עם המשימות, כך שכל טכנאי יראה את המסלול החדש שלו מיד.");
                }
                return lines.join(" ");
              })()}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>ביטול</AlertDialogCancel>
            <AlertDialogAction
              onClick={confirmDayMove}
              disabled={
                !!pendingDayMove &&
                !!otherTech &&
                lockedDayKeys.has(approvedDayKey(otherTech.id, pendingDayMove))
              }>
              החלף ימים
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
