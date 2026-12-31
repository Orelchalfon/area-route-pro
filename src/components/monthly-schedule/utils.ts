import { Customer, Job } from "@/types";
import { format } from "date-fns";
import { isSelectableCustomer } from "@/hooks/useCustomers";
import { isFilterJob, makeFilterJobId } from "@/lib/idConventions";

/**
 * Customers that still produce an annual-filter reminder.
 *
 * A soft-deleted customer stops generating NEW reminders, but one whose filter job is
 * already on the board keeps it. Those scheduled jobs live in scheduled_filter_services
 * keyed by job_key === the synthetic `filter-{year}-{month}-{customerId}` id, and they
 * only render while generateFilterJobs still emits that id — so dropping the customer
 * from generation would silently erase an already-planned (possibly already-approved)
 * stop from a technician's day.
 */
export function filterEligibleCustomers(
  allCustomers: Customer[],
  jobs: Job[],
): Customer[] {
  // Nothing is soft-deleted in the overwhelmingly common case — skip the work entirely
  // and keep the same array identity, so the caller's useMemo stays cheap.
  if (allCustomers.every(isSelectableCustomer)) return allCustomers;
  const scheduled = new Set(
    jobs.filter((j) => isFilterJob(j.id)).map((j) => j.customerId),
  );
  return allCustomers.filter(
    (c) => isSelectableCustomer(c) || scheduled.has(c.id),
  );
}

/**
 * Whether the day window shows its action row (approve / save order / ⋯ menu). A day
 * with no live stops has nothing to approve or reorder, but an APPROVED one still needs
 * the menu: "בטל אישור יום" lives only there, and every stop may have been closed or
 * removed since the approval.
 */
export const showDayActions = (stopCount: number, isApproved: boolean) =>
  stopCount > 0 || isApproved;

// Generate filter replacement jobs for a given month based on customer data
export function generateFilterJobs(
  month: number,
  year: number,
  allCustomers: Customer[],
  // Jobs already in state: a filter job scheduled before its customer's month changed
  // (e.g. request-derived customers, once month 1 and now 0) keeps showing.
  jobs: Job[] = [],
  // Archived filter rows with a report (a returned visit): regenerated so they can be
  // rescheduled, even when the customer has no filter month of its own.
  reportedKeys: ReadonlySet<string> = new Set(),
  // Closed (archived) rows: that month's visit is done — never generate it again.
  closedKeys: ReadonlySet<string> = new Set(),
): Job[] {
  const known = new Set([...jobs.map((j) => j.id), ...reportedKeys]);
  const monthCustomers = allCustomers.filter((c) => {
    const id = makeFilterJobId(year, month, c.id);
    if (known.has(id)) return true;
    return c.filterReplacementMonth === month && !closedKeys.has(id);
  });
  return monthCustomers.map((customer) => ({
    id: makeFilterJobId(year, month, customer.id),
    type: "filter_replacement" as const,
    status: "draft" as const,
    priority: "low" as const,
    customerId: customer.id,
    estimatedDuration: 20,
    location: customer.address,
    city: customer.city,
    notes: "החלפת פילטר שנתית",
    createdAt: `${year}-${String(month).padStart(2, "0")}-01`,
  }));
}

// Distribute filter jobs across working days — pack up to 15 per day, mixing areas when needed
export function distributeFilterJobs(
  filterJobs: Job[],
  workingDays: Date[],
): Map<string, Job[]> {
  const distribution = new Map<string, Job[]>();
  workingDays.forEach((d) => distribution.set(format(d, "yyyy-MM-dd"), []));

  // Group jobs by city/area
  const jobsByCity: Record<string, Job[]> = {};
  filterJobs.forEach((job) => {
    if (!jobsByCity[job.city]) jobsByCity[job.city] = [];
    jobsByCity[job.city].push(job);
  });

  const dayKeys = workingDays.map((d) => format(d, "yyyy-MM-dd"));
  const perDay = 3;
  let dayIdx = 0;

  // Pack areas into days: fill each day up to perDay before moving to the next
  for (const cityJobs of Object.values(jobsByCity)) {
    const remaining = [...cityJobs];
    while (remaining.length > 0 && dayIdx < dayKeys.length) {
      const dateStr = dayKeys[dayIdx];
      const existing = distribution.get(dateStr) || [];
      const available = perDay - existing.length;
      if (available <= 0) {
        dayIdx++;
        continue;
      }
      const chunk = remaining.splice(0, available);
      distribution.set(dateStr, [...existing, ...chunk]);
      // Only advance day if this day is now full
      if (existing.length + chunk.length >= perDay) {
        dayIdx++;
      }
    }
  }

  return distribution;
}

export const DAY_START_MINUTES = 10 * 60; // 10:00

/**
 * First free minute after the day's existing stops — where an appended job starts.
 *
 * MUST agree with calculateTimeRanges: for a day whose times were written by the route
 * save (10:00 + cumulative durations), the max end computed here is exactly the start
 * calculateTimeRanges derives for a stop placed last. That agreement is what lets a job
 * be appended to an approved day with a single write, leaving every existing stop's time
 * untouched, without the approval dialog then reporting the day as unsaved.
 */
export function nextFreeMinutes(dayJobs: Job[]): number {
  let end = DAY_START_MINUTES;
  dayJobs.forEach((job) => {
    const [h, m] = (job.scheduledTime || "").split(":").map(Number);
    if (Number.isFinite(h) && Number.isFinite(m)) {
      end = Math.max(end, h * 60 + m + job.estimatedDuration);
    }
  });
  return end;
}

export function minutesToTime(minutes: number): string {
  return `${String(Math.floor(minutes / 60)).padStart(2, "0")}:${String(minutes % 60).padStart(2, "0")}`;
}

export function calculateTimeRanges(
  allJobs: Job[],
): { job: Job; startTime: string; endTime: string }[] {
  let currentMinutes = 10 * 60; // Start at 10:00
  return allJobs.map((job) => {
    const startHour = Math.floor(currentMinutes / 60);
    const startMin = currentMinutes % 60;
    const endMinutes = currentMinutes + job.estimatedDuration;
    const endHour = Math.floor(endMinutes / 60);
    const endMin = endMinutes % 60;
    const startTime = `${String(startHour).padStart(2, "0")}:${String(startMin).padStart(2, "0")}`;
    const endTime = `${String(endHour).padStart(2, "0")}:${String(endMin).padStart(2, "0")}`;
    currentMinutes = endMinutes;
    return { job, startTime, endTime };
  });
}
