# Handoff: bug-fix brief review and live-database findings (2026-12-16)

Written by the Claude Code session that worked on this with the user, for the next Claude session
(another account on this computer, with access to this folder). Read it top to bottom before acting.
The user writes in Hebrew; answer in Hebrew unless they write in English.

## 0. Rules that stay in force

- **Do not write to the Supabase database.** Only `select` statements and `list_tables`. Never
  `apply_migration`, `deploy_edge_function`, or DDL/DML through `execute_sql` without the user's explicit
  approval in chat. Supabase is the only backup; take a snapshot first if a write is ever approved.
  Migrations are written as files in `supabase/migrations/` first.
- Check that your Supabase MCP connection points at the same project as `VITE_SUPABASE_URL` in `.env`
  (it did here: `pmiglnfoalieflbzxtfa`). A different account may have a different MCP setup.
- Read the project `CLAUDE.md` and the newest `sessions/*.txt` first (project rule). Note: `CLAUDE.md`
  mentions a `notify_make_on_change` trigger; it does **not** exist in the live database.
- Settled owner decisions, do not re-argue: no "Alternatives Considered" section in the brief; no Postgres
  RPC for atomic multi-row writes; no DB-level constraints (FK on `customer_id`, CHECK, dropping `import_key`).
- Typecheck with `pnpm exec tsc -p tsconfig.app.json --noEmit` (root `tsc --noEmit` checks nothing).
  Test baseline already has 3 failed files / 1 failed test (two gitignored imports + a stale technician name);
  that is not a regression.
- Nothing from this session is committed. Do not commit unless the user asks.

## 1. What the user is trying to fix, and why

Users: Yosef (admin, the owner the app is built for), Yifat (second admin), two technicians.
`BUG_FIX_BRIEF.md` (repo root) covers three problems:

1. Two admins overwrite each other's edits on the schedule board.
2. Customers with the same name merge into one card, because identity was the normalised name (`import_key`).
3. Old service visits with no customer.

**The real business need (from the user, important):** Yosef must be able to *prove* he visited a customer
(documentation he can show if a customer disputes it). So a visit that is missing from a customer's history
and a visit shown on the **wrong** customer's history are both serious.

The brief was written in another Claude account with no database access. It went through three rounds of the
EGM review (`/egm:egm-review`, consolidated mode). Reports: `zoom_out_report.md`, `comprehension_report.md`,
`critic_report.md`, `intermediate_zoom_out_report.md`, `consolidated_review_report.md` (round 3), with older
rounds in `review_round1/` and `review_round2/`.

## 2. What has been done to the brief

- Rounds 1–2 edits: version token is `updated_at`, compared as the raw PostgREST string, set by a DB trigger;
  steps 7/9/10/11 of Problem 1 only if their finding reproduces; app stops using `import_key` as identity;
  hard stop after Problem 1 steps 1–5 and Problem 2 steps 1–6 until the user approves more.
- "Phase 0 results" section filled from the live DB (read-only), and the body corrected to match.
- Round-3 open majors 1, 2, 3, 4, 5 and 7 applied. **Major 6 (scenario S5, day swap, has no finding and no
  fix step) is still open: the user must choose to add a finding or drop S5.**

## 3. Live-database facts (all measured 2026-12-16, read-only)

Schema:
- Realtime publication already covers every table the board uses, so Problem 1 step 1 is not needed.
- `set_updated_at()` exists live (`NEW.updated_at = now(); RETURN NEW;`) and has triggers on `customers`,
  `installations`, `malfunctions`, `ongoing_services`. Missing: trigger on `scheduled_filter_services`;
  column + trigger on `approved_schedule_days`. Do not `CREATE OR REPLACE` the function.
- `enforce_employee_*` triggers: technicians may update only completion fields, on the same job rows, and not
  on a locked day. So a technician report bumps `updated_at`, and every report will make admins' open copies stale.
- `customers.import_key` is UNIQUE and nullable. `scheduled_filter_services.job_key` has a UNIQUE index.
- `ongoing_services.customer_id` is **text**; on `malfunctions`/`installations` it is uuid.
- Not tested: whether `.eq('updated_at', <raw string from PostgREST>)` matches through supabase-js.
  It is the first check in Problem 1 step 4.

Counts:
- `ongoing_services`: 6,288 rows. 1,107 have `customer_id`. 3,223 have no `customer_id` but have a name or
  phone. 1,958 have no `customer_id`, no name and no phone ("orphans").
- **Orphans (1,958, the brief expected about 170):** created in two batches, 1,543 on 2026-03-25 and 415 on
  2026-06-22. This matches the user's memory of importing the Outlook calendar into `ongoing_services`.
  None created in the last 30 days; 75 updated in the last 30 days. Statuses: draft 1,849, archived 71,
  confirmed 30, completed 8; **858 have `is_done`**. Only 27 titles have the "name - text" shape; most are
  2–4 words. Only 71 titles exactly equal one customer card's name. Orphans can never appear in any customer's
  history (`src/hooks/useCustomerVisits.ts` finds rows only by customer_id, phone, exact name, or row id).
- **The 3,223 with name/phone but no id:** 2,621 match exactly one card by phone (last 9 digits); 572 match
  several cards by phone; 28 match no card. The app's matching is stricter than last-9-digits, so real
  numbers may be lower.
- **Customer card collisions:** 423 phones shared by cards with different names; 100 names with different
  phones; 101 exact duplicates (same name and phone); 4 names duplicated with no phone; 215 duplicate-name
  groups overall. Only 13 names have linked jobs carrying 2+ different phones.

How history matching works today (`jobRowMatchesCustomer` in `src/lib/customerCardMatch.ts`): if both sides
have a phone, compare phone only; otherwise compare normalised name. So a shared phone shows a visit on every
card with that phone, and a missing phone falls back to name. Both produce visits on the wrong customer.

## 4. Open decisions waiting for the user (ask, do not assume)

1. **Done (approved and applied 2026-12-16):** edit (a) in Problem 2 step 1, edit (b) as finding 2.9 plus a
   rewritten Problem 2 step 5. Also applied: step 1's first bullet now reuses a card automatically only on
   same phone **and** same name; same phone with a different name asks the admin (non-interactive callers
   insert a new card). The two edits were:
   a. In Problem 2, the non-interactive fallback line ("reuse an existing card that has the same normalised
      name and the same phone (or both phones empty)"): remove "or both phones empty". Auto-reuse only when
      name **and** non-empty phone both match; otherwise create a new card and leave duplicates to the
      hand-checked merge script.
   b. Add a Problem 2 finding about history matching: rows with `customer_id` use only that; rows without it
      count only if name **and** phone match; a row matching several cards is shown as "possibly belongs",
      not a confirmed visit. Long term: fill `customer_id` on all rows.
2. Which orphan subset Problem 3 targets. Suggested start: the 858 `is_done` orphans (done visits nobody can
   see). Draft rows from the calendar import may be meant to stay unlinked (`CLAUDE.md`).
3. Scenario S5: add a finding and fix step, or drop it.
4. Possible read-only next step offered to the user: a report of the 858 done orphan visits (date, status,
   title) for Yosef to look at. Do not put customer names in files you share outside this repo.

**Update (later on 2026-12-16):** review round 4 ran (`consolidated_review_report.md`; round 3 in `review_round3/`).
Its accepted edits E1–E21 were applied to the brief, except **E12**. E12 would have non-interactive callers
write no card when there is no phone, which changes the user's decision, so it waits for the user.
E9 put S5 under finding 1.9. The D-B1 blocker (rescheduling a returned filter job) is fixed in Problem 1 step 5.

**Update 2 (2026-12-16):** review round 5 ran (round 4 is in `review_round4/`). Its edits R5-E1 to R5-E12 are
applied. They include the fix for a new blocker: the conflict token now comes from the object the user acted on,
not from the realtime-refreshed `jobs`. **Still open:** round-4 E12 / round-5 Z4. Non-interactive callers insert a
new card on ambiguous matches, and with no phone they do so on every save; the owner must decide. Not verified:
whether `DayApprovalDialog` keeps its own list with `updatedAt`, which S1 and S6 rely on.

**Update 3 (2026-12-16):** review round 6 ran (round 5 is in `review_round5/`). Its edits R6-E1 to R6-E16 are
applied. The main changes: the own-write token map swaps a token only when the caller's token equals the one
this browser sent, and drops the entry on conflict. Ongoing-service rows now load `updated_at` and are refetched
on conflict. Step 6 (filter merge) moved before the hard stop. The `approved_schedule_days` migration moved to
step 10. `db-ongoing-cust-*` customers keep unique-phone matching. The Problem 3 script copies helpers instead of
importing TS. The non-interactive item is marked "pending owner decision" and is **still open**.

**Update 4 (2026-12-17):** review round 7 ran (round 6 is in `review_round6/`). Its Stage 8 was a self-audit,
because the reviewer agent hit the spend limit. Edits R7-E1 to R7-E16 are applied. The token map now keeps every token
from this browser's own successful writes per (table, DB id), and swaps in the newest one when the write leaves the
per-row queue. Day saves pass the dialog's job objects, and `approveDaySchedule` takes tokens from them, never from
live state. Service-page writes carry a token. The owner must decide Problem 2 step 1 item 4 before Problem 2 step 1
starts.

**Update 5 (2026-12-17):** review round 8 ran (Goldfish, all stages; round 7 is in `review_round7/`). **The owner
accepted a narrower first batch:** the token is optional. Only the edit forms, day save/approve and filter scheduling
are protected. Drag and picker moves, unassign/close/return/archive, reset, completion marks and service-page edits
stay last-write-wins for now (list in step 4 "Scope"). S2 is deferred. Edits R8-E1 to R8-E19 are applied:
- the own-write tokens are a lineage chain, and unconditional writes never enter it;
- step 5 decides insert vs update at dequeue;
- step 6 also prunes `extraFilterAssignments`, with a generation guard;
- step 10 checks affected rows (no migration);
- a failed day save closes the dialog and blocks approval.

Problem 2 step 1 item 4 now lists options (a) insert a new card and (b) write no card. **The owner must pick before
Problem 2 step 1.**

## 5. Where to look in code

- `src/hooks/useCustomerVisits.ts`: customer history loader and matching.
- `src/lib/customerCardMatch.ts`: `phoneKey`, `jobRowMatchesCustomer`, `customerImportKey`, `buildUniquePhoneCardIndex`.
- `src/hooks/useCustomers.ts`: `upsertCustomerByImportKey` (the overwrite bug).
- `src/components/monthly-schedule/dialogs/UnifiedJobPickerDialog.tsx` and `pickerCustomerName.ts`: the
  picker shows a name for calendar rows without a card (display only; scheduling does not link a customer).
- `src/components/monthly-schedule/hooks/useJobDetailsSave.ts` and `dialogs/UpdateCustomerCardDialog.tsx`:
  the ask-the-admin pattern the brief reuses.
- `src/lib/dbJobSync.ts`: job-ID prefix → table mapping.
