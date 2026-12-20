# Handoff: continue area-route work from the admin account (Claude Max)

Written 2026-12-20 by the session running as Windows user `orelc_pvv2r7h`.
Repo: `C:\Users\orelc_pvv2r7h\Desktop\github\area-route`, branch `main`.
**Read first:** `CLAUDE.md`, the newest file in `sessions/`, `BUG_FIX_BRIEF.md` (frozen, plus its
"Known risks"), and `brainstorm_redesign.md` (addendum of 2026-12-20).

## Rules that are not in the code (they lived in the other account's memory)

- **No writes to the live Supabase database** (no INSERT/UPDATE/DELETE/DDL, no migrations, no
  edge-function deploys) without a backup and the owner's explicit approval in chat.
  Read-only `select` queries are fine. Supabase is the only backup.
- Technician `t1` is **דוד** (not שילה; "שילה" in `areas.ts` is a town). `t2` is נריה.
- Typecheck with `npx tsc -p tsconfig.app.json --noEmit` (root `tsc --noEmit` checks nothing).
  Baseline: **24** `error TS` lines, none new.
- `pnpm test` baseline: **2 failed files, 0 failed tests** (`customerRlsMigration.test.ts` and
  `technicianLocationsMigration.test.ts` read SQL files that are not on disk). 512 tests pass.
- `pnpm lint`: 0 errors, 12 warnings (all pre-existing fast-refresh warnings).
- No customer names in shared files. Owner writes Hebrew; reply in Hebrew.
- Settled: no Postgres RPC, no FK/CHECK/NOT NULL constraints, don't drop `import_key`,
  never match a customer card by name alone.

## State: everything below is UNCOMMITTED

Do not commit `review_round*/` or the five report files (`comprehension_report.md`,
`consolidated_review_report.md`, `critic_report.md`, `intermediate_zoom_out_report.md`,
`zoom_out_report.md`). `review_round1/` is staged and must be unstaged. Commit the code, tests,
`BUG_FIX_BRIEF.md`, `CLAUDE.md`, `brainstorm_redesign.md`, `sessions/`, this file.

### Done this session (all with tests in `src/hooks/useJobs.flows.test.ts`)

1. First batch of `BUG_FIX_BRIEF.md` (version-token writes, no blind filter upsert,
   `decideCard`, history "possible" visits, forms send changed fields only).
2. **Previous visit kept on reschedule** (`src/lib/previousVisit.ts`): before a returned job
   moves to a new date, its old visit is inserted as an archived `ongoing_services` row
   ("ביקור קודם — <type>"), then the report is cleared. Filter jobs: in
   `filterServiceWrite.ts` `reviveArchived`; db jobs: in `useJobs.ts` `assignJob`.
3. **Month 0 for request-derived customers** (`db-malf-cust-`, `db-inst-cust-`,
   `db-ongoing-cust-`): no more phantom January filter jobs. `generateFilterJobs` still emits a
   filter job that is already in state (7 such rows were scheduled, Dec 20 – Jan 6).
4. **Derived customer shown under its card** (`derivedCardLinks` in `customerCardMatch.ts`,
   wired in `useJobs.ts`): unique phone + same name → the job uses the card id and the derived
   customer is hidden. Kept separate: other name, shared phone, or a scheduled filter job.
   The card's history also loads the logs written under the linked derived ids.
5. Review fixes: linked activity logs; `assignFilterService` no longer clears a report locally.

### Not checked

- Live `.eq('updated_at', token)` encoding: first manual test before deploy.
- Whether RLS lets an admin insert an archived `ongoing_services` row (previous visit).
- What a technician sees for a linked job (RLS may hide the card; then it stays separate).

## Next steps (agreed order, waiting for the owner)

1. **Backup** (owner runs it in the Supabase SQL editor). Use a separate schema: a table
   created in `public` has no RLS and is readable through the public API.
   `create schema if not exists backup;` then
   `create table backup.<table>_20261220 as table public.<table>;` for `customers`,
   `ongoing_services`, `malfunctions`, `installations`, `scheduled_filter_services`,
   `activity_logs`. Compare row counts.
2. **Code first:** today an `ongoing_services` row with a `customer_id` becomes a waiting job
   (`useOngoingServices.ts`, `.filter(r => r.customer_id || r.scheduled_date || r.technician_id)`).
   Linking calendar rows would flood "ממתינים לשיבוץ". Proposal: rows linked by the backfill get
   `source = 'calendar'` (today every row is `'app'`), and the rule ignores `customer_id` for them.
3. **Then link (approval needed):** ~2,450 `ongoing_services` rows match one card for sure
   (2,310 with no name but the card's name inside `task_description`, 143 same name; ~1,135
   customers). Try 20 rows first, check on screen, then the rest. 491 unclear rows go to a manual
   list. Also 208 malfunction/installation rows (shown under the card in code already).
4. Manual review list: 72 duplicate card pairs created by the app (same phone + name).
5. 7,212 of 7,234 cards have no service track; decide before running "חלוקה חכמה".

## Supabase MCP

The other account's connection does not carry over. Set it up again and keep it read-only.
