# Tal Hermon CRM: redesign brainstorm (handoff)

* **Author:** Tal Hermon
* **Date:** 2026-12-16
* **Status:** Clarification phase. Paused to continue from another account. No code changed. No Goldfish reviewers run. No commits.
* **Repo:** `C:\Users\orelc_pvv2r7h\Desktop\github\area-route`, branch `main`, clean at the start.

## How to resume

1. Read `CLAUDE.md`, then the newest file in `sessions/` (`2026-12-15-visit-status-consistency.txt`).
2. Start `/egm:egm-brainstorm` again and point it at this file. The skill asks open-ended questions one at a time in chat and only spawns reviewers (`egm-synthesizer`) after you confirm readiness.
3. The next question to answer is under "Open questions", number 1.

## Goal (from the user)

Make the app work as a CRM for Tal Hermon (a water-treatment field-service company):
- manage clients;
- build work schedules from three inputs: installations from sales, incoming malfunctions, and ongoing service (recurring technician visits to specific systems);
- track task status. A technician marks each task **done / not done / need return**, and the manager sets follow-up tasks when needed;
- keep a record of every technician visit: date, task done, status, technician notes.

Two paths to compare, without deciding yet: (a) refactor on a new branch, then present to Tal Hermon; (b) rebuild step by step, reusing the existing app, context and goal. Second priority is a UX pass (impeccable-style) on readability, clarity and consistency.

## What the user said in this session

- The most important pages, in their own view: **לוח בקרה** and **שירות שוטף** (which holds installations, malfunctions and ongoing service). They are not sure whether installations and malfunctions are in fact the ongoing service, which would make a separate ongoing-service table unnecessary.
- They would almost certainly plan, build, test and store the data differently if starting today, and asked which main pages I would build from scratch for one admin and technicians.
- Their stated need for visits: record every visit, its date, the task performed, its status and the technician's notes.

## Current app inventory (from code, not from the screen)

| Route | Page | Who | Purpose | Domain |
|---|---|---|---|---|
| `/` | AdminDashboard wrapping `MonthlyScheduleBoard` (1778 lines) | admin | Monthly board: assign jobs to days and technicians, approve and lock days, daily summary, move or swap a day. Technicians are redirected to `/daily-route`. | Jobs |
| `/malfunctions` | JobCategoryPage | admin | Table or by-area list, "ממתינים לשיבוץ" pool, open request, edit, archive. | Jobs |
| `/installations` | JobCategoryPage | admin | Same, for installations. | Jobs |
| `/service` | ServiceCyclePage (613 lines) | admin | Ongoing service by month, client search, open a service call, edit visit status, visit details. Since the 12/15 session it also shows reported malfunctions and installations. | Jobs and visits mixed |
| `/work-schedule` | WorkSchedulePage | admin | Read-only 14-day view of approved jobs. Overlaps the board. | Jobs (overlap) |
| `/technician` | TechnicianPage then TechnicianView | technician, admin | Week and day list per technician. Report done / not done / need return, edit report, WhatsApp the customer. | Visits (created here) |
| `/daily-route` | DailyRoutePage | technician, admin | Route map, route optimisation, live location sharing. Technicians land here. | Jobs (execution) |
| `/customers` | CustomersPage | admin | Directory with search, archive and restore, edit, visit history, bulk-assign service tracks. | Clients |
| `/users` | UsersPage | admin | Users, roles, technician links. | Admin tooling |
| `/login` | LoginPage | public | Supabase email and password. | Required |
| `/confirm` | CustomerConfirmation | public | Customer confirms or rejects an appointment. Nothing in `src` or `supabase` links to it and it does not touch the database. Looks like a stub. | Jobs (unfinished) |
| `*` | NotFound | any | 404 | None |

Likely dead code (each needs confirming before removal):
- `pages/Index.tsx` (Lovable "Blank App", not routed).
- `components/ScheduleBoard.tsx`, `components/WeeklyScheduleBoard.tsx` (439 lines) and `components/JobSummaryTables.tsx` have no importers.
- The `service` entry in `JobCategoryPage` is unreachable, since `/service` renders `ServiceCyclePage`.

Flows hidden inside `MonthlyScheduleBoard`: day approval and lock, job picker, add to approved day, move or swap a day, follow-up tasks, update customer card, printable and exported route sheet. These were not inventoried in detail.

Two customer data paths: `/customers` reads a paginated DB query (`useCustomerDirectory`), everything else reads `customersList` from `useJobs`.

## Core finding: a visit is not its own record

A visit is only the completion fields on a job row or an `ongoing_services` row.
- Editing a status overwrites the earlier one. The old report survives only in the activity log (open item in the 12/15 session).
- "צריך לחזור" followed later by "בוצע" is one row with one status.
- About 170 old service visits have no phone and no name, so no customer owns them.
- Technicians are hard-coded in `src/data/technicians`, not read from the database.

So "keep a record of every visit" needs a data-model change (a real visits record). Both paths below face that change, so it costs more than the branch decision.

## Proposed page structure if building from scratch (my proposal, not yet stress-tested by reviewers)

Ongoing service is a **recurring plan on a customer** that creates tasks. Installation and malfunction are **one-off requests**. All three are the same thing: a **task** with a type. They should not be three tables or three screens.

| Page | For | Contents |
|---|---|---|
| Planning board (לוח שיבוץ) | admin | Month and week board. Place tasks on days and technicians, approve and lock days. |
| Tasks (משימות) | admin | One list with filters by type (installation / malfunction / ongoing service) and state (awaiting scheduling / scheduled / need return). Replaces תקלות, התקנות, שירות שוטף and לוז עבודה. |
| Customers (לקוחות) | admin | Customer card with details, service cycle and a timeline of all visits. |
| Visit log (יומן ביקורים) | admin | All visits with filters by date, technician, status. Possibly redundant with the customer timeline. |
| My day (היום שלי) | technician | List and map of today in one screen, plus reporting done / not done / need return with notes. Replaces טכנאי and מסלול יומי. |
| Settings (הגדרות) | admin | Users and technicians. |
| Login, and a customer confirm page only if it will ship | public | |

Data model: customers, tasks (type, state, customer), visits (task, date, technician, status, notes; many per task), technicians as rows.

## Options (trade-offs, no decision)

**A. Refactor on a new branch (keep stack and tests).**
- Scope: delete dead code; unify status colours, page titles and nav labels; fix RTL classes; add a `visits` table with migration and backfill; merge `/work-schedule`, and merge `/technician` with `/daily-route`; split `MonthlyScheduleBoard` and `useJobs` only where a change needs it.
- Effort: about 2 to 4 weeks part-time, in small mergeable steps (my estimate, not measured).
- Risk: moderate. The visits migration touches live data. `useJobs` is hook-order sensitive. Each step merges and rolls back separately.
- Show Tal Hermon: before and after of the three core flows, a shorter nav, one status colour system, a per-customer visit timeline that no longer loses earlier reports.

**B. Step-by-step rebuild.**
- Scope: new shell and data model on the same Supabase project, then port flows one at a time (clients, then tasks, then visits).
- Effort: about 2 to 3 months (my estimate), because it must reach 25 sessions of behaviour again.
- Risk: high. `CLAUDE_CODE_BRIEF.md` (415 lines) is a rebuild spec but does not mention day lock, follow-ups, arrival confirmations or soft delete. About 461 tests and the hook-order fixes would be lost or rewritten. Two systems run side by side until cut-over.
- Show Tal Hermon: a clean three-domain demo early, but nothing replaces the current app for months.

**Provisional lean, to be stress-tested:** A, because most of the pain is inconsistency and one missing record type, not a bad foundation. The from-scratch page list above can mostly be reached by A. B only wins if Tal wants a different product shape (for example customer-first).

Counter-argument to keep in mind: the proposed page list is a merge of existing pages plus a data-model fix, which argues for A; but if the data model change is deep (tasks unified across three tables), the refactor may touch most of `useJobs`, which narrows the gap to B.

## UX findings (from code only; not checked on rendered screens)

- Nav labels differ from page titles: "לוח בקרה" opens "ניהול לו״ז חודשי"; "מסלול יומי" opens "מפת מסלול יומי".
- "שירות שוטף" now mixes ongoing service with reported malfunctions and installations, but the nav still names one thing.
- Unreported jobs show red as "לא בוצע", which reads as failure. The 12/15 session proposes "טרם דווח".
- `/technician` and `/daily-route` both show a technician's day.
- Status colour has a fifth copy: `WorkSchedulePage.getCompletionColor` uses yellow for need-return, while `COMPLETION_STATUS_CONFIG` in `src/types/index.ts` uses amber.
- Heading levels and sizes drift (`h2` with `text-2xl` mostly, `text-xl` in `ServiceCyclePage`, `h1` and `h2` mixed in `TechnicianView`).
- 13 raw palette classes (such as `bg-green-100`) beside the semantic tokens.
- About 113 physical-direction classes (`text-right`, `ml-*`, `mr-*`, `pl-*`, `pr-*`) across 30 files, against the project's RTL rule. Some may be intentional (the email column is `dir="ltr"`).
- `MonthlyScheduleBoard` (1778 lines) and `useJobs` (1567 lines) are the biggest and slowest-to-change files.

## Open questions (ask one at a time)

1. **Next one:** when a technician marks "צריך לחזור", what should happen in the system? Does a follow-up task automatically appear in the awaiting-scheduling pool, or does the manager decide whether and when to return? Who sets the return date, the manager or the technician?
2. Which nav pages does the team use in a normal week? The user gave their view (dashboard and ongoing service most important) but not what the technicians and other staff actually use.
3. Must every visit be kept as its own record, so that need-return then done gives two entries? (The user's stated need suggests yes; confirm.)
4. Is `/confirm` meant to ship (customers confirming appointment times)? If not, it can go.
5. Is the admin one person, and do the two technicians use phones only?
6. Is the monthly board the main working screen, or would a customer-first view serve the team better?
7. Who is the presentation for, and what decision should it lead to?
8. Is a separate visit log page needed beyond the customer timeline?

## Loose ends and risks

- **The verification step cannot run as written.** `run_subagent.py` does not exist, and `.claude/agents` has no `copywriter` or `qa` agent. Create them or pick another tool before any implementation is approved.
- **The user's browser is not visible.** `/chrome` switched browsers, but the session has no tab group and cannot see the user's open tabs. A rendered-screen UX pass needs `pnpm dev` (http://localhost:8080) and a new tab opened by Claude, or screenshots pasted in. Opening a new window was not done without asking.
- **UX findings are code-only.** Impeccable's critique mode has not been run. `.claude/skills/impeccable/SKILL.md` exists; use critique only and do not let it write `DESIGN.md` until implementation is approved.
- **Unread:** `MonthlyScheduleBoard` internals, `useJobs` internals beyond size, the Supabase schema (tables and RLS), real data volumes.
- **Estimates are guesses.** The 2 to 4 week and 2 to 3 month figures are not based on measured velocity.
- **Open items from the 12/15 session** (do not re-litigate): status edit replaces the old visit; the visit details dialog and editing exist only in list view; unreported shows red; two known test-marked bugs (same-name customers merge, ongoing-service save failure not rolled back on screen); Sentry or Playwright proposed but not set up.
- **Baseline checks** (from memory notes): 3 failed test files and 1 failed test exist before any work (2 gitignored imports plus a stale technician name). Typecheck with `pnpm exec tsc -p tsconfig.app.json --noEmit`; the root `tsc --noEmit` checks nothing.
- **Process:** `concepts_brief.md` has not been written. It follows the Goldfish review. The working brief so far also lives in the plan file at `C:\Users\orelc_pvv2r7h\.claude\plans\i-would-like-to-stateful-teapot-of-64553f72-a171-408c-8305-0887eddac331.md` (local to this account).

## Suggested next steps

1. Answer open question 1 (and the others, one at a time).
2. Once the problem statement is clear, confirm readiness so the Goldfish lenses run and `concepts_brief.md` gets written.
3. Run the rendered-screen UX pass against `pnpm dev`.
4. Choose A or B, then plan the visits data-model change first, since both options depend on it.
5. Fix the verification tooling gap before any implementation is approved.
