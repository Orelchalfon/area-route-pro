import { isFilterJob } from "@/lib/idConventions";
import type { Job } from "@/types";

/**
 * Drops stale filter-… snapshots from the board's session-local day map (BUG_FIX_BRIEF
 * Problem 1 steps 6 and 8): a job whose row was fetched is served live from `jobs`, and a
 * job gone from `jobs` (archived, deleted, or lost a scheduling conflict) must leave the
 * day. db-ongoing-* entries are kept: they reach `jobs` only after their own refetch.
 * Returns `prev` itself when nothing changed, so the state setter is a no-op.
 */
export function pruneFilterSnapshots(
  prev: Map<string, Job[]>,
  jobs: Job[],
): Map<string, Job[]> {
  const live = new Map(jobs.map((j) => [j.id, j]));
  let changed = false;
  const next = new Map<string, Job[]>();
  prev.forEach((dayJobs, dateStr) => {
    const kept = dayJobs.filter((j) => {
      if (!isFilterJob(j.id)) return true;
      const current = live.get(j.id);
      return !!current && !current.hasRow;
    });
    if (kept.length !== dayJobs.length) changed = true;
    if (kept.length > 0) next.set(dateStr, kept);
  });
  return changed ? next : prev;
}
