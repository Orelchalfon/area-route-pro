# Bug-fix brief: concurrent admin edits, merged customers, orphan visits

* **Written:** 2026-12-16, for a Claude Code session working in this repo (area-route).
* **Status:** frozen 2026-12-20 after review round 9 (owner decisions applied). Implementation of the first batch has started; new gaps go to the code or to "Known risks", not to this text.
* **Scope:** the current production app. The rebuild (`TalHermon`) solves these by design and is out of scope here.

## סיכום בעברית (לקריאה אנושית)

שלוש בעיות במערכת הקיימת:
1. **שני מנהלים (יוסף ויפעת) משבצים באותו זמן.** שמירה של אחד יכולה לדרוס בשקט את מה שהשני עשה: סדר עצירות, שיבוץ, נעילת יום, ואפילו להחזיר ללוח משימה שנסגרה.
2. **לקוחות עם אותו שם מתמזגים לכרטיס אחד.** המערכת מזהה לקוח לפי השם בלבד. לקוח חדש עם אותו שם דורס את הטלפון והכתובת של הקיים, וההיסטוריה של שניהם מתערבבת.
3. **1,958 שורות ישנות ב-ongoing_services בלי לקוח** (רובן מיבוא היומן, רק 96 מסומנות 'ביקור שירות'). לכן הן לא מופיעות בהיסטוריה של הלקוח (ציפינו לכ-170). בעל המערכת החליט להעביר את הטיפול בהן לשלב מאוחר יותר.

*הערה: הסעיפים שמבוססים על ממצאים שטרם אומתו בקוד (המסומנים reported) הם השערות עד שמשחזרים אותם בבדיקה. בדיקות Phase 0 בוצעו (קריאה בלבד) והתוצאות בסוף המסמך. קיימת עצירה מחייבת אחרי שלב 6 של בעיה 1 ושלב 6 של בעיה 2 עד לאישור של בעל המערכת. בעל המערכת החליט: כששמירה לא יכולה לשאול את המנהל לאיזה לקוח הכוונה, לא נוצר כרטיס, והמנהל יוצר אותו ידנית אחר כך.*

הפתרון: קודם לעצור את הנזק בקוד, ורק אחר כך לתקן את הנתונים בסקריפטים, עם הרצת ניסיון, גיבוי ואישור לפני כל כתיבה. שני כללים קבועים: **לקוח מזוהה לפי המזהה שלו, אף פעם לא לפי שם בלבד**, ו**אף שמירה לא דורסת שורה שהשתנתה מאז שנקראה** (בשלב הראשון: טופס עריכת משימה, שמירה ואישור של יום, ושיבוץ פילטרים; שאר הפעולות נשארות כמו היום).

---

## 0. Before anything: rules for the session

- Read `CLAUDE.md` (it defines the job-id prefixes, tables, board, day approval and the other terms used here) and the newest file in `sessions/`. Read `REVIEW.md` items **C10, D1, D18, D19**: they describe parts of the same problems.
- **Supabase is the only backup.** No write to the live database (data fixes, migrations) without a snapshot and the user's explicit approval in chat. This session has a live Supabase connection (MCP tools), so this rule is enforced by you, not by the tooling: use only `select` statements, `list_tables` and read-only advisors until the user approves a specific write. Never call `apply_migration`, `deploy_edge_function` or `execute_sql` with DDL or DML on your own; migrations go into `supabase/migrations/` as files first.
- `src/hooks/useJobs.ts` is **hook-order sensitive**. Do not rewrite it. Keep hooks unconditional and in the same order; make the smallest change per step.
- Work in small steps that each merge and roll back on their own (one branch or commit per numbered step below).
- **Baseline:** 3 failing test files and 1 failing test exist before any work (2 gitignored migration-test imports, 1 stale technician name). Record the baseline first; do not count those as regressions.
- Typecheck with `pnpm exec tsc -p tsconfig.app.json --noEmit` (the root `tsc --noEmit` checks nothing). Also run `pnpm lint` and `pnpm test`.
- **Each finding below is a lead, not a fact.** Before fixing it, reproduce it with a failing test. Confidence labels: **[verified]** = read in the code while writing this brief; **[reported]** = found by a code search agent, not re-read. Line numbers are from 2026-12-16 and may have moved; search by function name.
- End the session with `/session-summary`.

## Phase 0: read-only checks on the live database

**Done 2026-12-16 (results in "Phase 0 results" at the end); re-run only to refresh.** The session that executes this brief has a Supabase connection (the Supabase MCP tools, pointed at the same project as `VITE_SUPABASE_URL` in `.env`). Re-run queries with `execute_sql` (or `list_tables`), read-only, and update "Phase 0 results". Do not ask the user to run them unless the connection fails. The connection can also write, so see the rule in section 0: nothing but `select` without the user's approval. The plan below changes depending on the results. Any result this brief does not cover: stop and ask the user; do not improvise a migration.

```sql
-- 1. Which tables publish realtime changes? The board relies on them.
select tablename from pg_publication_tables where pubname = 'supabase_realtime' order by 1;

-- 2. updated_at columns and triggers per table.
select c.table_name, c.column_name from information_schema.columns c
where c.table_schema = 'public' and c.column_name in ('updated_at', 'version') order by 1;
select event_object_table, trigger_name, action_timing, event_manipulation
from information_schema.triggers where trigger_schema = 'public' order by 1, 2;

-- 3. Constraints on customers (import_key is expected to be UNIQUE and nullable).
select conname, pg_get_constraintdef(oid) from pg_constraint where conrelid = 'public.customers'::regclass;
select is_nullable from information_schema.columns
where table_schema = 'public' and table_name = 'customers' and column_name = 'import_key';
-- Also: is there a unique index on scheduled_filter_services.job_key? Problem 1 step 5 and S3 rely on it.
select indexdef from pg_indexes where schemaname = 'public' and tablename = 'scheduled_filter_services';

-- 4. Duplicate names among customers (the brief expected about 213, a figure of unknown source; measured 215).
select count(*) from (
  select lower(regexp_replace(trim(name), '\s+', ' ', 'g')) k from customers group by 1 having count(*) > 1
) d;

-- 5. Orphan ongoing-service rows. The brief expected about 170, a figure of unknown source; measured 1,958 (see Phase 0 results and Problem 3).
select count(*) from ongoing_services
where coalesce(customer_id, '') = '' and coalesce(customer_name, '') = '' and coalesce(phone, '') = '';

-- 6. Customer cards that probably hold two people: linked jobs with 2+ different phones.
--    Adapt column names to the real schema; this is a starting point.
select customer_name, count(distinct right(regexp_replace(phone, '\D', '', 'g'), 9)) phones
from (
  select customer_name, phone from malfunctions union all
  select customer_name, phone from installations union all
  select customer_name, phone from ongoing_services
) j
where coalesce(phone, '') <> '' and coalesce(customer_name, '') <> ''
group by 1 having count(distinct right(regexp_replace(phone, '\D', '', 'g'), 9)) > 1
order by 2 desc;

-- 7. Which updated_at trigger functions exist in the live database (none are defined in supabase/migrations).
select proname, prosrc from pg_proc
where pronamespace = 'public'::regnamespace and proname in ('set_updated_at', 'touch_updated_at');
```

## Problem 1: two admins overwrite each other on the board

### Invariant (the "once and for all" rule)

**No write may silently overwrite a row that changed since this browser read it.** This is the target. The first batch (step 4, "Scope") protects the form, day-save and filter-scheduling paths; the rest stay last-write-wins until a later batch. A protected update:
1. sends **only the fields the user changed**;
2. is **conditional** on the row's `updated_at` matching the value this browser loaded, and checks how many rows it affected. **Decision: the version token is `updated_at`, kept and compared as the raw string PostgREST returns.** Never parse it into a `Date` (JS truncates microseconds, so the match would fail on every save). The `updated_at` value must be set by a database trigger (true on `malfunctions`, `installations` and `ongoing_services`); a value sent by the client is ignored. Filter rows (`scheduled_filter_services`) carry no token (owner decision 2026-12-20; step 5 protects them without one). No separate `version` column;
3. on zero rows affected: throws a conflict error into the existing `handlePersistFailure` (`useJobs.ts`), whose refetch undoes the optimistic local change, and shows a Hebrew conflict toast such as "המשימה עודכנה מאז שנפתחה. הנתונים רועננו: סגור, פתח מחדש ונסה שוב." instead of the generic one; no call site changes for the toast except the day dialog (step 4);
4. never changes `status` back from archived or completed as a side effect.

### Findings

| # | Finding | Where | Confidence |
|---|---|---|---|
| 1.1 | Updates are keyed on `id` only, with no `updated_at` or version check. | `persistDbJob` in `src/hooks/useJobs.ts`; `buildDbJobUpdatePatch` in `src/lib/dbJobSync.ts` | verified (`.eq("id", …)` only) |
| 1.2 | Filter jobs are saved with an upsert on `job_key` that always writes `status: "confirmed"` plus technician, date, duration, location, city and notes from local state. It can **un-archive** a row another admin closed, and it is last-write-wins. | `persistFilterServiceRow` in `useJobs.ts` | verified |
| 1.3 | The merge of `scheduled_filter_services` into `jobs` only replaces ids that came back from the fetch. The fetch excludes archived rows, so a filter job another admin archived or deleted **stays on this admin's board until a full reload**. | effect around `scheduledFilterLoaded` / `scheduledFilterJobs` in `useJobs.ts` | verified |
| 1.4 | The job edit form always sends `location`, `city`, `phone` and `estimatedDuration`; only `notes` is diff-checked. Editing notes on a stale form writes back an old address or duration. | `src/components/monthly-schedule/hooks/useJobEditForm.ts` | verified |
| 1.5 | Saving the day order rewrites every stop: `status: "confirmed"`, the selected technician, and a recomputed time. The "skip completed" guard reads local state only, so a stop the technician just reported can flip back to confirmed. | `handleSaveRouteOrder` in `src/components/MonthlyScheduleBoard.tsx` and the day-save code it calls in `useJobs.ts` | verified (the completed-stop skip in `approveDaySchedule` also requires the same `scheduledTime`, which any reorder changes) |
| 1.6 | Stop order has no column; it is encoded as `scheduled_time` (10:00 plus durations). The approval dialog keeps its local order when the set of jobs is unchanged, so another admin's reorder makes "save order" light up and saving overwrites it. | `DayApprovalDialog.tsx` resync effect, `useDragReorder.ts` | reported |
| 1.7 | `extraFilterAssignments` keeps frozen `Job` snapshots per day and is used instead of the live `jobs`, so stale copies get written back. | `MonthlyScheduleBoard.tsx` (`extraFilterAssignments`, `getFilterDayJobs`) | verified: the state exists. Reported (reproduce first): stale copies get written back |
| 1.8 | `unassignJob` clears date and technician in the DB but never writes `status: 'draft'`, so DB and screen disagree. | `unassignJob` in `useJobs.ts` | reported |
| 1.9 | Day approval rows have no `updated_at`; `setDayLocked` updates by (technician, date) and treats zero rows as success. If admin A unapproves (deletes) while B locks, B's lock is lost silently. | `src/hooks/useApprovedDays.ts` | reported |
| 1.10 | Realtime subscriptions exist per table and refetch on any change, but the repo does not show whether those tables are in the `supabase_realtime` publication (Phase 0, query 1). If they are not, admins see each other's changes only after a reload or app resume. | `useMalfunctionsInstallations`, `useScheduledFilterServices`, `useOngoingServices`, `useCustomers`, `useApprovedDays` | resolved by Phase 0 query 1: all published |

### Fix steps (in order)

1. **Realtime publication.** *Phase 0 query 1: all six tables are already published, so skip this step.* If a table is ever missing, add a migration in `supabase/migrations/` that adds `malfunctions`, `installations`, `ongoing_services`, `scheduled_filter_services`, `customers` and `approved_schedule_days` to `supabase_realtime`. Apply only with the user's approval.
2. **`updated_at` trigger on `scheduled_filter_services`.** *Not needed: filter rows carry no token (owner decision 2026-12-20), so no migration.*
3. **Carry `updatedAt` on every loaded row.** Map `updated_at` into the `Job` objects in the loaders and in `addJob` (it selects only `id` today), as the raw string (add `updated_at` to `ONGOING_SERVICE_COLUMNS` in `useOngoingServices.ts`; it is not selected today; grep `makeOngoingJobId(` and copy it into every `Job` built from an `ongoing_services` row, such as the board's `unassignedOngoingJobs`). Filter jobs carry no token. A technician's completion report (the report on a finished stop) writes the same row: Phase 0 shows the `enforce_employee_*` triggers let a non-admin update only completion fields on these tables. Three tables (`malfunctions`, `installations`, `ongoing_services`) bump `updated_at` by trigger, so an admin's stale save of that row conflicts (this is what protects S6), and every technician report also makes admins' open copies stale, so conflicts will happen more often than between two admins alone. Technician completion writes on filter rows: see step 5. Confirm the technician screen writes only to these rows; if it writes anywhere else, list S6 as not covered and tell the user before step 4.
4. **Conditional writes.**
   - **Prerequisite:** check, against the real project and with supabase-js, that `.eq('updated_at', <the raw string PostgREST returned>)` matches one row (the `+00:00` offset in a query string is a known encoding edge case; Phase 0 could only test this in SQL). If it does not match, stop and ask the user; do not switch to `Date` parsing or a version column.
   - **Contract:** one shared helper for all conditional job writes (see Scope), in a new file under `src/lib/`, not inside the `useJobs` hook body. In `persistDbJob`: `.update(patch).eq('id', id).eq('updated_at', token).select('id, updated_at')`. The token argument is optional: a call without it stays last-write-wins, as today, and never reads the chain below. The protected paths in "Scope" always pass it, as `copy.updatedAt ?? null`; for a db-* row, `null` is a conflict, never a blind write. **The caller passes the `updatedAt` on the object the user acted on: the form or dialog copy, and for the day save the dialog's list, not `jobs`.** `PickerJobEditForm` and `EditableRouteStop` fill their form once but save with the current `job` prop, so they keep the `updatedAt` from when the form was filled. Realtime can refresh `jobs` before the user saves, so a token read from `jobs` would let a stale form overwrite the other admin's change.
   - **Day saves:** `DayApprovalDialog`'s `onSaveRouteOrder` and `onApprove` pass its `orderedJobs` (Job objects, not ids); `handleSaveRouteOrder` builds its assignments from those objects instead of looking the ids up again, and For the dialog's calls, `approveDaySchedule` takes each row's token from its `jobObjects` argument, never from `prev`. `DailyRoutePage` (`handleSaveRoute`) and the board's append (`handleAppendToApprovedDay`) and swap paths pass no token and stay last-write-wins: the append runs its own unconditional `assignJob` just before, so a token from its copies would conflict every time. When the dialog resyncs its list, kept ids keep the `updatedAt` they had. `approveDaySchedule` moves its writes out of the `setJobs` updater, awaits them with `Promise.allSettled`, and returns the unsaved rows. `onSaveRouteOrder` and `onApprove` return the unsaved rows, and the dialog shows its success toast only when there are none. If any row was not saved, in either path, `handleApproveDay` does not call `approveDay`, the dialog closes (reopening loads fresh order and tokens), and one toast lists the unsaved stops and says the day's order must be saved again.
   - **Own-write tokens:** after its own save, a form or dialog copy still holds the token it loaded, so without this its next save would conflict with itself. Per row, keyed by (table, DB id) so `db-ongoing-{uuid}` and the raw `{uuid}` share one entry, the helper keeps the chain of tokens from this browser's consecutive successful conditional writes. A successful write whose sent token is in the chain appends the returned token; any other successful conditional write starts a new chain {sent, returned}; unconditional writes never enter it. When the caller's token is in the chain, the helper sends the newest one instead. A copy that predates any other write, including this browser's own unconditional writes, still conflicts. A conflict clears the chain. Writes are queued per row, and the swap happens when a write leaves the queue, right before the request. It never retries. On success, also store the returned `updated_at` in the in-memory job.
   - **Conflict handling:** zero rows → throw a conflict error into `handlePersistFailure` (invariant item 3). After the refetch, if the row is gone, say it was deleted, not that another admin updated it. A multi-row save (the dialog's save and approve) writes row by row with the unwrapped persist functions, refetches once, and shows only the one toast that lists the rows that were not saved. Add `refreshOngoingServices()` to `handlePersistFailure` (today it skips `ongoing_services`) and flip the `it.fails.each` in `useJobs.flows.test.ts` (~289) to `it.each`.
   - **Scope of this batch.** Protected (pass the copy's token): `updateJob` from the edit forms (`useJobEditForm`, `JobEditDialog`, `useJobDetailsSave`, `DailyRoutePage`'s edit), `DayApprovalDialog`'s save and approve, and filter scheduling (step 5, without a token). These are the long-lived copies; the other actions act on the live board, so their staleness is only the realtime delay. Stay last-write-wins until a later batch (no token): `assignJob` (drag and picker), `unassignJob`, `updateJobStatus`, `closeJob`, `returnJob`, `archiveJob`, `resetDayCompletions`, `markJobCompletion`, `persistFilterServiceCompletion`, `persistFilterServiceReset`, `archiveFilterServiceRow`, the `unassignFilterService` delete, `updateOngoingService`, `archiveOngoingService` and `saveVisitStatus`. Jobs with no DB row (mock, calendar-derived) never reach the helper. Form edits to `filter-*` jobs write no row of their own (they reach `scheduled_filter_services` only with the next day save, as today) and are not protected in this batch. Delete `completeJob` and `completeFilterJob` (no callers).
   - **Test:** save one copy twice with microsecond timestamps: both succeed (the second chains); with another client's write in between, the second conflicts.
5. **Filter jobs: no blind upsert.** (Run it right after step 4, before Problem 2: filter jobs are a main source of overwrites, see S3 and S4.)
   - **Split (no token, owner decision 2026-12-20):** `persistFilterServiceRow` never upserts. `schedule` inserts (a unique violation on `job_key` means the row exists: take the reschedule retry below, else conflict). `save-order` updates by `job_key` with `.neq('status','archived')`; on zero rows it inserts, and a unique violation there is a conflict (the row was archived meanwhile), so an archived row is never brought back. Never write `status` from `save-order`; inserts write `status: 'confirmed'`. Writes for one `job_key` are queued, so the picker's insert and a day save in the same tick run in order.
   - **Action parameter:** the caller passes the action (`schedule` vs `save-order`; the dialog's approve is `save-order`); today `assignFilterService` and both day-save loops call `persistFilterServiceRow` with the same arguments, so add the parameter.
   - **Rescheduling a returned job:** `returnJob`, `closeJob` and `archiveJob` archive the row, and the board regenerates the same `filter-{year}-{month}-{customerId}` id with no `updatedAt`. On a unique violation during `schedule`, retry once with `.update(...).eq('job_key', id).eq('status','archived')`. One row means a returned or closed job is being rescheduled (keep its completion fields, as today); zero rows is a real conflict.
   - **Technician completion** writes stay unconditional, but `persistFilterServiceCompletion` gets `.neq('status','archived')`, and zero rows is a failure through `handlePersistFailure`.
   - **Test:** return, then reschedule: the row is `confirmed` again with its completion fields kept; a second admin's schedule of the same `job_key` conflicts.
6. **Fix the filter merge (1.3).** When `scheduled_filter_services` refetches, remove from `jobs` the scheduled filter jobs that are no longer returned (archived or deleted). Drop only filter jobs that came from a fetched row and are missing from the refetch; generated jobs that never had a row are kept. On each refetch, drop from the board's `extraFilterAssignments` every id the refetch returns or no longer returns (`getFilterDayJobs` serves those snapshots first; its global branch then serves the live copy, as swap already relies on), and ignore out-of-order responses with the generation counter `useOngoingServices` already uses (`fetchGenerationRef`).
7. **Send only changed fields.** Diff every field in `useJobEditForm`, `JobEditDialog`, `useJobDetailsSave` and `EditableRouteStop` the way `notes` is already diffed (finding 1.4, verified), and the patch in `ServiceLineEditDialog` (it sends the whole form). **Only if finding 1.5 reproduces:** in the day save, write only stops whose time, order or technician actually changed, and never write `status` for a stop that has a completion report.
8. **Snapshots (1.7).** Covered by step 6: once a row is fetched, the board reads that filter stop from `jobs`.
9. **Day dialog awareness (1.6).** Only if finding 1.6 reproduces. When a realtime refetch changes a job in the open day: if there is no unsaved local order, resync the list, order and tokens, from the DB; if there is, show a banner "היום עודכן על ידי מנהל אחר" with a reload action instead of silently keeping the old order.
10. **Approved days (1.9).** Only if finding 1.9 reproduces. Lock, unlock and unapprove add `.select(...)` and check affected rows; zero rows is a conflict: refetch the approved days and show the conflict toast; `handleToggleLock` shows "היום ננעל" only after the write succeeds. No migration and no token on `approved_schedule_days`.
11. **`unassignJob` (1.8).** Only if finding 1.8 reproduces. Write `status: 'draft'` to the DB together with clearing date and technician.

### Acceptance tests

Write a test for each scenario (unit tests with two simulated clients against the existing Supabase mock in `useJobs.flows.test.ts`), then the user checks every scenario not dropped or deferred by hand with two browsers and two admin accounts. Mocks test client branching only; the two-browser run on the real database is the gate for every scenario: the user runs it, on test jobs created for it, after a snapshot and their approval.

Gated on findings: S1 (1.6), S8 (1.9); each is dropped if its finding does not reproduce. S5 is covered by step 4: `approveDaySchedule` writes every job row of the day, so B's stale tokens conflict. S2 is deferred: no form assigns a technician or date, and `assignJob` (drag and picker, on the live board) stays last-write-wins in this batch. At the hard stop in "Order of work", S3, S4, S5, S6 and S7 are expected to pass (S6 and S7 through a conflict toast).

| # | Admin A | Admin B | Expected |
|---|---|---|---|
| S1 | Has the day dialog open | Reorders the same day and saves | A's list resyncs (or shows the banner); A cannot silently overwrite B's order |
| S2 | Assigns malfunction M to Sunday | From M's form, opened before A saved, assigns M to Tuesday for the other technician | The second write gets a conflict toast; M ends up where the first write put it |
| S3 | Schedules generated filter job F to a day | Schedules F to another day at the same time | One succeeds, the other gets a conflict |
| S4 | Has a stale copy of filter job F | Archives or closes F | F disappears from A's board without a reload; A's later day save does not bring F back |
| S5 | Swaps a day between technicians | Approves the same day from a stale view | B gets a conflict |
| S6 | Saves the day order | Technician reports a stop as done just before | The stop stays done |
| S7 | Edits only notes on a form opened earlier | Changed the address meanwhile | The address B saved stays on the job row (the customer card is out of scope) |
| S8 | Unapproves a day | Locks the same day | B sees a conflict and the real state, not a false "locked" |

## Problem 2: customers with the same name are merged

### Invariant

**A customer is its id.** A name alone never identifies, upserts or links a customer. Unless exactly one card matches both phone and normalised name, the code never picks a card automatically: it creates a new card or asks the user (exception: step 2's `db-ongoing-cust-*` rule).

### Findings

| # | Finding | Where | Confidence |
|---|---|---|---|
| 2.1 | The customer key is the normalised name and nothing else. | `customerImportKey` in `src/hooks/useCustomers.ts` | verified |
| 2.2 | `upsertCustomerByImportKey` upserts with `onConflict: 'import_key'` (UNIQUE constraint `customers_import_key_key`), so a second person with the same name **overwrites the first person's phone, address and product**. | `useCustomers.ts` | verified |
| 2.3 | It is reached from live paths: `ensureCustomerInDb` (used by `addJob` when no card resolves) and the `updateCustomer` fallback for calendar-derived and job-derived customers (also used by `useJobDetailsSave`). | `useJobs.ts`, `src/components/monthly-schedule/hooks/useJobDetailsSave.ts` | reported |
| 2.4 | `resolveCustomerCard` checks the **name before the phone** and takes the first card with that name, without comparing phones. Edits go to the wrong card and new `ongoing_services` rows get the wrong `customer_id`. | `src/lib/customerCardMatch.ts` | verified |
| 2.5 | The calendar merge matches names by **substring in both directions** ("כהן" matches every card containing כהן) and overwrites filter month, service track and city on those cards in memory. | calendar merge block in `useJobs.ts` (search `includes(n.trimmed)`) | verified: the substring matching exists. Reported (reproduce first): it overwrites filter month, service track and city on those cards |
| 2.6 | Visit history fetches rows by `customer_name` and `jobRowMatchesCustomer` accepts a name-only match whenever either side lacks a 7-digit phone, so same-name people see each other's visits. | `useCustomerVisits.ts`, `jobRowMatchesCustomer` in `customerCardMatch.ts` | verified: the name fallback. Reported (reproduce first): the fetch by `customer_name` |
| 2.7 | Inserts into `malfunctions` and `installations` never set `customer_id`, although the column exists with a foreign key. `ongoing_services.customer_id` and `scheduled_filter_services.customer_id` are TEXT with no foreign key. | `src/lib/dbJobSync.ts` insert builders; `20260824120100_job_customer_ids.sql`; REVIEW D18, D19 | reported |
| 2.8 | The original import collapsed same-name contacts before they reached the DB (`out.set(importKey(name), …)`), and `scripts/customerMatch.mjs` `nameKey` ignores word order, so the dedupe script can propose merging two different people. | `scripts/backfill_customers.mjs`, `scripts/customerMatch.mjs` | reported |
| 2.9 | History shows visits on the **wrong** customer in both directions. `jobRowMatchesCustomer` compares phone only when both sides have one, so a visit lands on every card sharing that phone (spouse, parent, building committee); otherwise it compares name only, so it lands on every same-name card. In the live DB: 423 phones are shared by cards with different names, 100 names have different phones, and of the 3,223 `ongoing_services` rows with a name or phone but no `customer_id`, 572 match several cards by phone (last 9 digits). For the admin, a visit on the wrong card is as bad as a missing one: the history is his proof that a visit happened. | `jobRowMatchesCustomer` in `src/lib/customerCardMatch.ts`, `src/hooks/useCustomerVisits.ts`; Phase 0 follow-up queries 2026-12-16 (queries not recorded) | verified (code); measured (counts, Phase 0 follow-up 2026-12-16) |

**Test trap:** the existing `it.fails("two different people with the same name keep two cards")` in `src/hooks/useJobs.flows.test.ts` goes through `useJobs.addCustomer`, which **no screen calls** (the customers page uses `useCustomerDirectory.addCustomer` → `insertCustomer`, which is safe). Turning that test green proves little. Add failing tests on the live paths first: `ensureCustomerInDb` via `addJob`, the `updateCustomer` fallback, `resolveCustomerCard`, and `jobRowMatchesCustomer`.

### Fix steps (code first, stops new damage)

1. **No more name upserts from the app.** `ensureCustomerInDb` and the `updateCustomer` fallback decide in this order (`db-ongoing-cust-*` customers skip it and follow step 2's unique-phone rule; with no unique phone, no card is written). Delete `useJobs.addCustomer` (no screen calls it) and its tests. Phone comparison uses `phoneKey` (in `src/lib/customerCardMatch.ts`, it strips every non-digit) and requires at least 7 digits, a different rule from the last-9-digits comparison in Phase 0 query 6. `ensureCustomerInDb` and `updateCustomer` return "needs a decision" and the calling screen asks, as `useJobDetailsSave` already does with `pendingCustomerUpdate`. Grep the callers of `addJob` and `updateCustomer`; only callers that cannot show a dialog take the non-interactive branch. In `useJobDetailsSave`, step 1's question replaces the existing `isNewCard` prompt, including in its `isFilterJob` branch (which today writes the card without asking), so the admin is asked once.
   1. **Reuse:** exactly one card has the same phone **and** the same normalised name → use that card, no question.
   2. **Ask (same phone, different name):** exactly one card has the same phone but a different name (spouse, parent, building committee) → ask the admin ("קיים כרטיס עם הטלפון הזה בשם אחר. זה אותו לקוח?"); several cards have the phone → ask, never pick one.
   3. **Ask (same name, different or missing phone):** exactly one card with the same name exists → ask the admin ("קיים לקוח בשם הזה עם טלפון אחר או בלי טלפון. זה אותו לקוח?"); for several, ask which one (non-interactive callers: item 4). Both questions follow the existing `UpdateCustomerCardDialog` pattern. "Same customer" uses that card and updates its address from the new job, and its phone only if the card has none; "different customer" inserts a new card.
   4. **Non-interactive callers (owner decision 2026-12-20: write no card):** in cases 2 and 3 the code cannot ask, so it writes no card and leaves the job without `customer_id`; the admin creates or links the card by hand later. The same name with no phone on either side is never enough to reuse a card.
   5. **Otherwise insert** a **new** row with `import_key = null` (a UNIQUE column allows many NULLs; Phase 0 query 3: the column is nullable). **Default: the app stops using `import_key` as identity.** It never reads it to find a card and never writes a name-derived value.

   `upsertCustomerByImportKey` appears in `useJobs.ts` and `useCustomers.ts`: grep the callers, remove them, and delete it. Keep `customerImportKey` as the single name normaliser (it is what `resolveCustomerCard` uses); its calls that write `import_key` go. Existing rows keep their `import_key`; do not change the column or the UNIQUE constraint in this brief. After the fix lands, update the "idempotent on `import_key`" sentence in `CLAUDE.md`.
2. **`resolveCustomerCard`: phone and name, unique only.** It returns a card only when exactly one card matches both phone and normalised name; otherwise `null`, and step 1 decides. A `db-cust-*` customer is still returned as itself; a `db-ongoing-cust-*` customer (its name is a task title) keeps phone-only matching, but only through `buildUniquePhoneCardIndex` (a unique phone); other job-derived customers need phone and name. The `db-ongoing-cust-*` rule is a deliberate exception, as in Problem 3 step 3: these customers have no real name. Accepted risk: a household phone unique to one card (a spouse's) links to that card, and because `assignJob` and `approveDaySchedule` copy that card's name into `customer_name` (`resolveOngoingIdentity`), step 5 counts such rows as confirmed visits. With no unique phone it returns `null`; `useJobDetailsSave` (which today falls back to `cardTarget = card ?? jobCustomer`) then offers no card update and writes only the job row, as `useJobEditForm` already does with `isOngoingCustomer`, so no card is named after the task title. `ensureCustomerInDb` and `useJobDetailsSave` call it first, so a looser rule here would bypass step 1's questions. Update the tests in `customerCardMatch.test.ts` (around lines 112–129: the word-swapped phone-only match and the `ics` name-only match) to expect `null`; do not loosen the rule to keep them green.
3. **Calendar merge (2.5).** Replace the substring matching at all three sites (search `includes(n.`) with exact normalised-name equality, check that generated `filter-…` jobs are not duplicated, and apply only when exactly one card matches.
4. **Write `customer_id` on every new job row** (malfunctions, installations, ongoing_services, scheduled_filter_services) from the resolved card. Form per table (live DB, checked 2026-12-17): `malfunctions` and `installations` are `uuid`, so write `parseDbCustomerId(id)` or `null`; `ongoing_services` is `text` holding the raw uuid; `scheduled_filter_services` is `text` holding app-side ids (`db-cust-…`, `db-ongoing-cust-…`, `ics-…`), so keep that form and query it in that form (today `useCustomerVisits` queries it with the raw uuid and finds nothing). History then reads by `customer_id` first.
5. **History (2.6, 2.9).** A row with `customer_id`, or a derived customer's own source row (reached by its id), counts only for that card. A row without `customer_id` counts as a confirmed visit only when **both** the name and the phone (at least 7 digits) match the card, and no other card matches it the same way. A row that matches on name only, on phone only, or matches several cards is shown separately as "ייתכן ששייך ללקוח" (possibly this customer), never mixed into confirmed visits. Long term, filling `customer_id` on old rows (Problem 3, wider scope) removes the need for this matching.
6. **Tests.** The failing tests from the test trap above go green; the old `useJobs.addCustomer` tests were deleted in step 1.

### Data repair (after the code fix is deployed)

- **Already-merged cards cannot be split automatically.** The second person's phone and address were overwritten and are gone from the row. Use Phase 0 query 6 to list suspicious cards (jobs with 2+ distinct phones), produce a review sheet, and let the admins split them by hand (create the second card, move that person's jobs to it).
- Run `scripts/dedupe_customers.mjs` and then `scripts/backfill_job_customer_ids.mjs` as **dry runs** first. Review the output, especially merges proposed by the word-order-insensitive name key (2.8). Snapshot, get approval, then write.
- Read-only: list rows whose `customer_id` card phone conflicts with the row's own phone (both at least 7 digits) and add them to the review sheet. The new history rule (step 5) trusts `customer_id`, so wrong links made by the old name-first matching (2.4) must be found by hand.

## Problem 3: old visits with no customer (1,958 measured; target subset undecided)

**Moved to a later batch (owner decision 2026-12-20).** **Stop-and-ask before any work here.** Phase 0 query 5 found 1,958 `ongoing_services` rows with no customer, not about 170. Every one has a `service_date`; 1,849 are `draft`, 71 `archived`, 30 `confirmed`, 8 `completed`; 858 are `is_done`; only 96 have "ביקור שירות" in `task_description`. None of these cuts gives 170. `CLAUDE.md` says calendar-derived and follow-up `ongoing_services` rows have no customer and are deliberately not turned into jobs, so most of these 1,958 may be meant to stay unlinked. Ask the user which subset is the target before writing the script.

### What is known

- They are rows in `ongoing_services` with `customer_id`, `customer_name` and `phone` all empty. All 1,958 have `source = 'app'`. Measured read-only on 2026-12-16: they were created in two batches, 1,543 on 2026-03-25 and 415 on 2026-06-22, and none in the last 30 days. This matches the user's account of importing the Outlook calendar into `ongoing_services`, so the app is not creating new ones.
- They still carry `task_description` (the calendar title, often "<name> - ביקור שירות"), `service_date`, `location` / `city`, `address`, `notes`, and sometimes `category`, `status_label`, `is_done`.
- No customer card shows them; earlier migrations deliberately skipped them. The raw calendar file is no longer in the repo. `scripts/sync_calendar_status.mjs` reads `sheets/calendar_fixed.csv` (an Outlook export), but that file is **not in the repo either** (checked 2026-12-16): ask the user for it if extra matching signals are needed.

### Fix steps (only after Problem 2's code fix and dedupe)

1. Write `scripts/link_orphan_visits.mjs`, modelled on `scripts/backfill_job_customer_ids.mjs` (dry run, review workbook, snapshot, `--restore`).
2. For each row in the subset the user chose: extract the name from `task_description`, normalise it, and compare the city. Import `importKeyOf` from `scripts/customerMatch.mjs` (it mirrors `customerImportKey`); copy `extractCustomerName` (`src/lib/icsParser.ts`) and `normalizeCityName` (`src/lib/areas.ts`) into the script with a keep-in-sync comment, as `backfill_city_hebrew.mjs` does (Node cannot import the TS modules, and the other `.mjs` copies run on import).
3. **Auto-link only when exactly one card has that exact name and the city matches.** This is a deliberate exception to the Problem 2 rule that a name alone never identifies a customer: these rows have no phone, so name plus city is the only signal. Write the card's uuid to `customer_id` (and fill `customer_name`).
4. Everything else (no match, several matches, title is a product code such as "BB" or "תלת", city mismatch) goes to a **manual review sheet**. Do not delete these rows.
5. A wrong link is worse than no link: the history screen trusts `customer_id`, so a wrong link shows one customer another customer's visits. When in doubt, leave it for manual review.
6. **Done** = the review sheet is produced and a 20-row sample of the auto-links is checked by hand with zero wrong.

## Order of work

1. Phase 0 checks: done 2026-12-16 (see "Phase 0 results").
2. Problem 1, steps 1–6 (realtime and `updated_at` trigger: skipped; carry `updatedAt`, conditional writes, no blind filter upsert, filter merge).
3. Problem 2, steps 1–6 (stop creating merges).

   **Hard stop after Problem 1 steps 1 to 6 and Problem 2 steps 1 to 6.** Items 4 to 5 below (Problem 1 steps 7 to 11, data repair, Problem 3) each need the user's go-ahead before starting.
4. Problem 1, steps 7–11. Steps 7 (day-save part), 9, 10 and 11 run only if their finding (1.5, 1.6, 1.9, 1.8) reproduces as a failing test.
5. Data repair: suspicious cards review, dedupe, job customer ids, then orphan visits. Each a dry run first, then a snapshot and the user's approval.
6. Session summary in `sessions/`.

## Known risks

- **Filter-only days (owner decision 2026-12-20):** filter rows carry no version token, so a stale save of a day that has only filter stops can go through and overwrite another admin's time or technician on those rows (S5 is not protected there). Inserts never overwrite and archived rows are never brought back.
- Two copies of the same row open in one browser are not protected from each other (the own-write chain is per row).
- Drag, picker, close, return, archive, swap, append, `DailyRoutePage` route saves and service-page edits stay last-write-wins in this batch.
- A unique household phone links to that card, and its rows count as confirmed visits (Problem 2 step 2).
- The forms show their success toast before the conditional write returns; a conflict toast follows it.
- Calendar merge is now exact-name only (Problem 2 step 3): a calendar customer whose name only resembles a card ("דנה לוי" vs "דנה לוי אברהם") stays a separate calendar customer, so both may generate a filter job in the same month until the admin links them.
- Only the scheduling screen's job details form asks "זה אותו לקוח?". The other screens that could ask (new-request dialog and follow-up tasks via `addJob`, `useJobEditForm`, `DailyRoutePage`'s edit) take the non-interactive path and silently write no card when only the phone or only the name matches.

## Out of scope

- Keeping every visit as its own record (status edits still overwrite the previous visit). That needs a visits table and is planned for the rebuild.
- Conditional writes for customer card edits (`updateCustomer`, `useCustomerDirectory`).
- Sharing day-area overrides between admins (`dayAreaOverrides` is never stored). It is not an overwrite, only a missing feature.

## Phase 0 results

Run 2026-12-16 through the Supabase MCP connection, read-only (`select` statements only; nothing was written). Customer names from query 6 are deliberately not recorded here; re-run the query for them.

| Query | Result | What it changes |
|---|---|---|
| 1. Realtime publication | `approved_schedule_days`, `customers`, `installations`, `malfunctions`, `ongoing_services`, `scheduled_filter_services` are all published (also `customer_arrival_confirmations`, `technician_locations`). | **Problem 1 step 1 is not needed.** Finding 1.10 is resolved: realtime is on for every table the board uses. |
| 2. `updated_at` columns | Present on `customers`, `installations`, `malfunctions`, `ongoing_services`, `scheduled_filter_services` (all `timestamptz`). **Absent on `approved_schedule_days`.** No `version` column anywhere. | No column is added (step 10 checks affected rows instead). |
| 2. Triggers | `BEFORE UPDATE ... set_updated_at()` exists on `customers`, `installations`, `malfunctions`, `ongoing_services`. **None on `scheduled_filter_services`** (the client sets its `updated_at`) and none on `approved_schedule_days`. Other triggers: `enforce_employee_*` (BEFORE UPDATE, see below) and `notify_push_*` (AFTER INSERT/UPDATE, send push notifications). **No `notify_make_on_change` trigger exists in the live database** (`CLAUDE.md` mentions it). | No trigger is added (filter rows carry no token; step 2 dropped); `approved_schedule_days` gets none (step 10). Make is not a writer to worry about. |
| 3. Constraints on `customers` | `customers_import_key_key UNIQUE (import_key)`, primary key, and three `NOT VALID` CHECK constraints (filter month, lat/lng, service track). `import_key` is **nullable**. | Problem 2 step 1: insert new cards with `import_key = null`; the `app:<uuid>` fallback is not needed. |
| 3. `scheduled_filter_services` indexes | `UNIQUE INDEX scheduled_filter_services_job_key_key ON (job_key)` exists. | Problem 1 step 5 and S3 can rely on a unique violation on `job_key`. |
| 4. Duplicate-name groups in `customers` | 215 (brief expected about 213). | Matches. |
| 5. Orphan `ongoing_services` rows (no `customer_id`, `customer_name`, `phone`) | **1,958, not about 170.** All 1,958 have `source = 'app'` and a `service_date`; by status: draft 1,849, archived 71, confirmed 30, completed 8; 858 have `is_done`; only 96 have "ביקור שירות" in `task_description`. | **Does not match the brief's "about 170".** Per the stop-and-ask rule, Problem 3 does not start until the user says which subset is the target (see Problem 3). |
| 6. Names whose jobs carry 2+ different phones | 13 names. | The suspicious-cards review sheet is small. Query 6 matches on name, so it can miss merged cards whose jobs carry different names. |
| 7. `set_updated_at()` | **Exists in the live database** with the body `NEW.updated_at = now(); RETURN NEW;` (no `search_path` set). `touch_updated_at()` does not exist. It is not defined in `supabase/migrations`. | Not used (step 2 dropped). |
| Employee triggers (`enforce_employee_job_update`, `enforce_employee_ongoing_service_update`, `enforce_employee_filter_service_update`) | A non-admin user may update only completion fields **on the same rows** (`malfunctions`, `installations`, `ongoing_services`, `scheduled_filter_services`), and may not edit a day that is locked. | A technician's completion report writes the same row. Three tables bump `updated_at` by trigger (filter rows carry no token). So an admin's next save of that row conflicts, which is the S6 protection, and it also means every technician report invalidates admins' open copies. See step 3. |
| `updated_at` format | Postgres text form is `2026-12-16 15:19:22.443148+00` (six fractional digits). | Not tested through PostgREST. The session only had SQL, so whether `.eq('updated_at', <raw string returned by PostgREST>)` matches is still unproven. Make it the first test in step 4. |
