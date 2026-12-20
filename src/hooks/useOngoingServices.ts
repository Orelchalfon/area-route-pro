import { useEffect, useRef, useState, useCallback } from 'react';
import { supabase } from '@/integrations/supabase/client';
import { Job, Customer, JOB_TYPE_CONFIG, CompletionStatus } from '@/types';
import { mapCompletionStatus, mapPriority, mapStatus } from '@/lib/jobMappers';
import { makeDbCustomerId, makeOngoingCustomerId, makeOngoingJobId } from '@/lib/idConventions';

export interface OngoingService {
  id: string;
  service_date: string;
  task_description: string;
  location: string;
  is_done: boolean | null;
  status_label: string | null;
  // Technician completion (בוצע / לא בוצע / צריך לחזור), written by the app on the
  // ongoing_services row. Drives the service-cycle status pill; falls back to the
  // calendar-synced is_done/status_label when absent.
  completion_status: CompletionStatus | null;
  // App-created (שירות שוטף) rows carry a customer_id; calendar-derived rows don't.
  customer_id: string | null;
  // Null on calendar rows — their client name is embedded in task_description instead.
  // Read through ongoingCustomerName(), never directly, so every surface picks the same one.
  customer_name: string | null;
  // Set once the manager schedules the service onto a day (via the monthly board).
  // Used to keep already-scheduled rows out of the picker's "to schedule" pool.
  scheduled_date: string | null;
  // Customer phone — mostly empty on calendar rows; backfilled/edited on the service page.
  phone: string | null;
  // A done visit whose call was closed (row archived). History only: shown read-only.
  closed?: boolean;
  // Who went and what they wrote: shown in the visit-details dialog.
  technician_id?: string | null;
  completion_notes?: string | null;
  // Version token for conditional writes; carried onto every Job built from this row.
  updated_at?: string;
}

// Full row shape including the scheduling/customer columns added in
// 20260623000000_extend_ongoing_services.sql. Rows created as app requests carry a
// customer_id; calendar-derived and follow-up rows do not.
type OngoingServiceRow = {
  id: string;
  service_date: string;
  task_description: string;
  location: string | null;
  is_done: boolean | null;
  status_label: string | null;
  customer_id: string | null;
  customer_name: string | null;
  phone: string | null;
  city: string | null;
  address: string | null;
  status: string | null;
  priority: string | null;
  technician_id: string | null;
  scheduled_date: string | null;
  scheduled_time: string | null;
  estimated_duration: number | null;
  completion_status: string | null;
  completion_notes: string | null;
  notes: string | null;
  source: string | null;
  updated_at: string;
};

const ONGOING_SERVICE_COLUMNS = [
  'id',
  'service_date',
  'task_description',
  'location',
  'is_done',
  'status_label',
  'customer_id',
  'customer_name',
  'phone',
  'city',
  'address',
  'status',
  'priority',
  'technician_id',
  'scheduled_date',
  'scheduled_time',
  'estimated_duration',
  'completion_status',
  'completion_notes',
  'notes',
  'source',
  'updated_at',
].join(',');

/**
 * The customer name for an ongoing_services row.
 *
 * Calendar-derived rows have no customer_name — their task_description embeds the client
 * (e.g. "יאיר כהן -ביקור שירות"), which is exactly what the service-cycle pages already
 * render as the row title (see service-cycle/MonthViews.tsx, ClientSearchResults.tsx).
 *
 * Exported so the monthly board's picker pool derives the name the SAME way instead of
 * re-deriving it: that pool is built straight from `services` (not from `jobs`), and when
 * it dropped the name every calendar row in the picker's 'שירות' tab rendered "—".
 */
export function ongoingCustomerName(row: {
  customer_name?: string | null;
  task_description?: string | null;
}): string {
  return row.customer_name || row.task_description || 'ללא שם';
}

function toService(r: OngoingServiceRow): OngoingService {
  return {
    id: r.id,
    service_date: r.service_date,
    task_description: r.task_description,
    location: r.location || '',
    is_done: r.is_done,
    status_label: r.status_label,
    completion_status: mapCompletionStatus(r.completion_status) ?? null,
    customer_id: r.customer_id,
    customer_name: r.customer_name,
    scheduled_date: r.scheduled_date,
    phone: r.phone,
    technician_id: r.technician_id,
    completion_notes: r.completion_notes,
    updated_at: r.updated_at,
  };
}

// Open rows plus closed history, for the service page only. Open wins on an id clash,
// which happens briefly while the two fetches catch up with a just-closed call.
export function withClosedServices(open: OngoingService[], closed: OngoingService[]) {
  const openIds = new Set(open.map(s => s.id));
  return [...open, ...closed.filter(s => !openIds.has(s.id))];
}

// Only rows created through the app's "פניה חדשה" flow (they carry a customer_id)
// become schedulable jobs. Calendar/follow-up rows stay out of the board.
function ongoingToJobAndCustomer(row: OngoingServiceRow): { job: Job; customer: Customer } {
  // Rows that reference a real customer resolve to the canonical `db-cust-{uuid}` id
  // used across `customersList` (so `customers.find(c => c.id === job.customerId)`
  // matches and the name renders); calendar/fallback rows keep a `db-ongoing-cust-`
  // id, which `useJobs` folds into `customersList` as a derived customer.
  const customerId = row.customer_id
    ? makeDbCustomerId(row.customer_id)
    : makeOngoingCustomerId(row.id);
  const customer: Customer = {
    id: customerId,
    name: ongoingCustomerName(row),
    phone: row.phone || '',
    address: row.address || '',
    city: row.city || row.location || '',
    email: '',
    product: '',
    // A customer built from a request row has no filter cycle of its own (0 = none).
    filterReplacementMonth: 0,
  };
  const job: Job = {
    id: makeOngoingJobId(row.id),
    type: 'filter_replacement',
    status: mapStatus(row.status),
    priority: mapPriority(row.priority),
    customerId,
    technicianId: row.technician_id || undefined,
    scheduledDate: row.scheduled_date || undefined,
    scheduledTime: row.scheduled_time || undefined,
    estimatedDuration: row.estimated_duration || JOB_TYPE_CONFIG.filter_replacement.duration,
    phone: row.phone || undefined,
    location: row.address || row.location || '',
    city: row.city || row.location || '',
    notes: [row.task_description, row.notes].filter(Boolean).join(' | '),
    completionStatus: mapCompletionStatus(row.completion_status),
    completionNotes: row.completion_notes || undefined,
    createdAt: (row.scheduled_date || row.service_date).slice(0, 10),
    updatedAt: row.updated_at,
  };
  return { job, customer };
}

export function useOngoingServices() {
  const [services, setServices] = useState<OngoingService[]>([]);
  // Kept apart from `services`, which also feeds the board, the picker and `jobs`.
  const [closedServices, setClosedServices] = useState<OngoingService[]>([]);
  const [jobs, setJobs] = useState<Job[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [loaded, setLoaded] = useState(false);
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Bumped on every fetchAll. Background page appends check they're still the current
  // generation before setState, so a newer refresh's results are never clobbered by a
  // slower in-flight one that started earlier.
  const fetchGenerationRef = useRef(0);
  // Whether a full fetch has completed at least once. Gates progressive publishing —
  // see the comment in fetchAll.
  const hasLoadedOnceRef = useRef(false);

  // Closing a call and deleting a row both archive it. Every reported visit (done, not done, needs return) comes back as proof of the visit, minus
  // the ones the activity log records as deleted.
  // shortcut: deletions from before logging began (24/08/2026) can't be told apart from
  // closures; a separate 'closed' marker on the row would replace the log lookup.
  const deletedIdsRef = useRef(new Set<string>());
  const fetchClosed = useCallback(async (generation: number) => {
    const PAGE_SIZE = 1000;
    const rows: OngoingServiceRow[] = [];
    for (let i = 0; ; i++) {
      const { data, error } = await supabase
        .from('ongoing_services')
        .select(ONGOING_SERVICE_COLUMNS)
        .eq('status', 'archived')
        .in('completion_status', ['done', 'not_done', 'need_return'])
        .order('id')
        .range(i * PAGE_SIZE, i * PAGE_SIZE + PAGE_SIZE - 1);
      if (error) {
        console.error('Error fetching closed ongoing services:', error);
        return;
      }
      const page = (data as unknown as OngoingServiceRow[] | null) ?? [];
      rows.push(...page);
      if (page.length < PAGE_SIZE) break;
    }
    const { data: deletions, error: logError } = await supabase
      .from('activity_logs')
      .select('job_key')
      .eq('action', 'מחיקת שירות');
    if (logError) {
      console.error('Error fetching deleted ongoing services:', logError);
      return;
    }
    const deleted = new Set((deletions ?? []).map(d => d.job_key));
    if (generation !== fetchGenerationRef.current) return;
    setClosedServices(
      rows
        .filter(r => !deleted.has(makeOngoingJobId(r.id)) && !deletedIdsRef.current.has(r.id))
        .map(r => ({ ...toService(r), closed: true })),
    );
  }, []);

  const fetchAll = useCallback(async () => {
    const PAGE_SIZE = 1000;
    const generation = ++fetchGenerationRef.current;
    void fetchClosed(generation);

    const page = (i: number) =>
      supabase
        .from('ongoing_services')
        .select(ONGOING_SERVICE_COLUMNS)
        .or('status.is.null,status.neq.archived')
        // Newest first: the picker window (last 6 months + 2 weeks) and current/future
        // scheduled jobs land on page 0, so the board's relevant rows paint immediately
        // instead of waiting behind years of old calendar rows.
        .order('service_date', { ascending: false })
        .range(i * PAGE_SIZE, i * PAGE_SIZE + PAGE_SIZE - 1);

    // Derive and publish state from the rows accumulated so far. Reused for the first
    // paint and for each background page append so the mapping stays identical.
    const applyRows = (rows: OngoingServiceRow[]) => {
      if (generation !== fetchGenerationRef.current) return;

      setServices(rows.map(toService));

      // Rows become schedulable board jobs when they either originate from the app
      // (customer_id) OR have been scheduled onto a day (scheduled_date/technician_id).
      // Unscheduled calendar rows stay OUT of `jobs` — they surface in the monthly
      // picker's 'שירות' pool (built from `services`) and only become jobs once scheduled.
      const reqJobs: Job[] = [];
      const reqCustomers: Customer[] = [];
      rows
        // Calendar rows linked to a card later (source 'calendar') are history, not requests.
        .filter(r => (r.customer_id && r.source !== 'calendar') || r.scheduled_date || r.technician_id)
        .forEach(r => {
          const { job, customer } = ongoingToJobAndCustomer(r);
          reqJobs.push(job);
          reqCustomers.push(customer);
        });
      setJobs(reqJobs);
      setCustomers(reqCustomers);
    };

    // Publishing a partial page is only safe when there is nothing on screen yet.
    // applyRows REPLACES jobs/customers/services outright, and useJobs folds the result
    // in by dropping every db-ongoing- job and re-appending this hook's array — so on a
    // refresh, publishing page 0 alone wipes every ongoing chip off the board until the
    // last page lands a second or two later. Board rows are mostly calendar rows whose
    // service_date is old, so they sort behind page 0 and all of them vanish at once.
    // First load streams progressively (fast first paint, board still behind
    // boardReady); every later refresh accumulates silently and publishes once.
    const progressive = !hasLoadedOnceRef.current;

    // Page 0 first: paint the most-relevant rows and flip loaded after one round-trip
    // (no serial exact-count query — it was expensive on this large table and blocked
    // first paint). Remaining pages, if any, stream in below.
    const { data: firstData, error: firstError } = await page(0);
    if (firstError) {
      console.error('Error fetching ongoing services:', firstError);
      if (generation === fetchGenerationRef.current) {
        setLoading(false);
        setLoaded(true);
      }
      return;
    }

    const allRows: OngoingServiceRow[] = [
      ...((firstData as OngoingServiceRow[] | null) ?? []),
    ];
    if (progressive) applyRows(allRows);
    if (generation === fetchGenerationRef.current) {
      setLoading(false);
      setLoaded(true);
    }

    // Background: fetch the rest sequentially. A page shorter than PAGE_SIZE means
    // we've reached the end.
    let i = 1;
    let hasMore = allRows.length === PAGE_SIZE;
    while (hasMore) {
      if (generation !== fetchGenerationRef.current) return;
      const { data, error } = await page(i);
      if (error) {
        console.error('Error fetching ongoing services:', error);
        break;
      }
      const rows = (data as OngoingServiceRow[] | null) ?? [];
      allRows.push(...rows);
      if (progressive) applyRows(allRows);
      i += 1;
      hasMore = rows.length === PAGE_SIZE;
    }

    // The complete set, in one commit. Reached on both exits — including the `break`
    // above — so a mid-way page failure still publishes what was gathered rather than
    // leaving the previous fetch's data in place. Skipped when progressive already
    // published these rows page by page (a `break` there discards nothing, since the
    // failing page contributed no rows).
    if (!progressive) applyRows(allRows);
    hasLoadedOnceRef.current = true;
  }, [fetchClosed]);

  useEffect(() => {
    void fetchAll();

    const scheduleRefresh = () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null;
        void fetchAll();
      }, 300);
    };

    // Unique channel name — this hook can be mounted more than once (useJobs +
    // ServiceCyclePage), and two channels with the same name collide.
    const channel = supabase
      .channel(`ongoing-services-realtime-${Math.random().toString(36).slice(2)}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'ongoing_services' }, scheduleRefresh)
      .subscribe();

    return () => {
      if (refreshTimerRef.current) clearTimeout(refreshTimerRef.current);
      supabase.removeChannel(channel);
    };
  }, [fetchAll]);

  // Edit a service line (the manager's "current service" table). Optimistically updates
  // local state, then persists; a failed write is rolled back via a refresh.
  //
  // Returns whether the write actually landed. Callers MUST check it before showing a
  // success toast: this used to be fire-and-forget, so a rejected UPDATE (an RLS denial,
  // say) only reached console.error while the manager was told it had saved.
  const updateOngoingService = useCallback(
    async (
      id: string,
      patch: {
        task_description?: string;
        location?: string;
        service_date?: string;
        phone?: string;
        // Manager-editable completion status; drives the service-cycle pill.
        completion_status?: CompletionStatus | null;
      },
    ) => {
      setServices(prev =>
        prev.map(s => (s.id === id ? { ...s, ...patch } : s)),
      );
      const { error } = await supabase
        .from('ongoing_services')
        .update({ ...patch, source: 'app' })
        .eq('id', id);
      if (error) {
        console.error(`Failed to update ongoing service ${id}:`, error);
        void fetchAll();
        return false;
      }
      return true;
    },
    [fetchAll],
  );

  // Delete a service line: mark it 'archived' (kept in the DB, hidden on next load) and
  // drop it from local state immediately.
  const archiveOngoingService = useCallback(async (id: string) => {
    // The log entry lands after this write, so remember the id for refetches in between.
    deletedIdsRef.current.add(id);
    setServices(prev => prev.filter(s => s.id !== id));
    const { error } = await supabase
      .from('ongoing_services')
      .update({ status: 'archived' })
      .eq('id', id);
    if (error) {
      console.error(`Failed to archive ongoing service ${id}:`, error);
      deletedIdsRef.current.delete(id);
      void fetchAll();
      return false;
    }
    return true;
  }, [fetchAll]);

  return { services, closedServices, jobs, customers, loading, loaded, refresh: fetchAll, updateOngoingService, archiveOngoingService };
}
