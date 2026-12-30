// Writes to scheduled_filter_services without the old blind upsert (BUG_FIX_BRIEF Problem 1
// step 5). Filter rows carry no version token (owner decision 2026-12-20); what protects
// them instead:
//  - a job with no row is INSERTED, so two admins scheduling the same generated job hit
//    the unique job_key index and the second gets a conflict (S3);
//  - a job known to have a row is UPDATED only while that row is not archived, so a stale
//    copy never brings back a job another admin closed or returned (S4);
//  - "save-order" (the day saves) never writes `status`, so it cannot undo a report.
// Known risk: on an existing row the update is last-write-wins (see "Known risks").
import { supabase } from "@/integrations/supabase/client";
import { ConflictError } from "./conditionalWrite";
import { savePreviousVisit, type PreviousVisit } from "./previousVisit";

export type FilterWriteAction = "schedule" | "save-order";

export type FilterRowFields = {
  job_key: string;
  customer_id: string;
  scheduled_date: string;
  scheduled_time: string | null;
  technician_id: string | null;
  estimated_duration: number;
  location: string;
  city: string;
  notes: string;
};

// job_keys this browser scheduled and has not since archived or deleted: their row exists
// even though the board's copy (a generated job) does not say so.
const ownRows = new Set<string>();
const queues = new Map<string, Promise<unknown>>();

export function forgetFilterRow(jobKey: string) {
  ownRows.delete(jobKey);
}

export function resetFilterServiceWrites() {
  ownRows.clear();
  queues.clear();
}

// Off the board: "archived" = closed (or deleted), "returned" = sent back to reschedule.
// Only a returned row comes back to the picker; either one is revived by scheduling it.
const OFF_BOARD = ["archived", "returned"];

const isUniqueViolation = (error: unknown) =>
  (error as { code?: string } | null)?.code === "23505";

// Who the visit belongs to; the old date, technician and report come from the row itself.
export type VisitOwner = Pick<PreviousVisit, "label" | "customerName" | "phone" | "customerId">;

async function reviveArchived(fields: FilterRowFields, updated_at: string, owner: VisitOwner) {
  const { data: old, error: readError } = await supabase
    .from("scheduled_filter_services")
    .select("scheduled_date,technician_id,completion_status,completion_notes,location,city")
    .eq("job_key", fields.job_key)
    .in("status", OFF_BOARD);
  if (readError) throw readError;
  const prev = old?.[0];
  if (!prev) return false;
  // shortcut: two admins reviving the same row at once can each save the visit (a duplicate
  // history row, no data loss); a conditional revive would close it if it ever matters.
  if (prev.completion_status && prev.scheduled_date) {
    await savePreviousVisit({
      ...owner,
      scheduledDate: prev.scheduled_date,
      technicianId: prev.technician_id,
      completionStatus: prev.completion_status,
      completionNotes: prev.completion_notes,
      address: prev.location || null,
      city: prev.city,
    });
  }
  const { data, error } = await supabase
    .from("scheduled_filter_services")
    .update({
      ...fields,
      status: "confirmed",
      completion_status: null,
      completion_notes: null,
      updated_at,
    })
    .eq("job_key", fields.job_key)
    .in("status", OFF_BOARD)
    .select("job_key");
  if (error) throw error;
  return !!data?.length;
}

export function writeFilterServiceRow(
  fields: FilterRowFields,
  action: FilterWriteAction,
  // The copy came from a loaded scheduled_filter_services row.
  hasRow: boolean,
  owner: VisitOwner,
): Promise<void> {
  const key = fields.job_key;
  const table = () => supabase.from("scheduled_filter_services");

  const run = async () => {
    const updated_at = new Date().toISOString();
    const known = hasRow || ownRows.has(key);

    if (known) {
      const { data, error } = await table()
        .update({
          ...fields,
          updated_at,
          ...(action === "schedule" ? { status: "confirmed" } : {}),
        })
        .eq("job_key", key)
        .neq("status", "archived")
        .neq("status", "returned")
        .select("job_key");
      if (error) throw error;
      // Archived or deleted since this copy was read: never bring it back.
      if (!data?.length) {
        ownRows.delete(key);
        // A day save must never bring back an archived or deleted row.
        if (action !== "schedule") throw new ConflictError(true);
        // Scheduling: the row was archived (revive it) or deleted (insert it, below).
        if (await reviveArchived(fields, updated_at, owner)) {
          ownRows.add(key);
          return;
        }
      } else {
        ownRows.add(key);
        return;
      }
    }

    const { error } = await table().insert({ ...fields, status: "confirmed", updated_at });
    if (!error) {
      ownRows.add(key);
      return;
    }
    if (!isUniqueViolation(error)) throw error;
    // The row exists. Rescheduling a returned or closed job finds it archived: revive it
    // (its old visit is saved first). Anything else is another admin's row.
    if (action === "schedule" && (await reviveArchived(fields, updated_at, owner))) {
      ownRows.add(key);
      return;
    }
    throw new ConflictError(false);
  };

  const result = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(run);
  queues.set(key, result);
  return result;
}
