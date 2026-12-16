# Full-Codebase Review: area-route (Tal Hermon)

**Date:** 2026-10-22 · **Scope:** the entire repository (not a diff) · **Mode:** report only. No application code, config or data was changed.

## Top 5 to fix first

1. **Make edge functions are open to the internet** (Critical, needs verification). `receive-from-make` and `send-to-make` are deployed with `verify_jwt: false`. `receive-from-make` writes and **deletes** `malfunctions`/`installations` rows with the service-role key. Its secret check *fails open* when `MAKE_WEBHOOK_SECRET` is unset. Make is being retired, so **undeploy both functions** now. → [S1](#s1)
2. **Adding or backing up a customer can overwrite a *different* customer with the same name** (High). `upsertCustomerByImportKey` upserts on `import_key = name:<lowercased name>`. The live DB has 7,071 keyed customers and **213 duplicate names**, so silent corruption of the source of truth is plausible today. → [D1](#d1)
3. **"Saved" when nothing was saved** (High, cluster). Day approve, lock and unlock, customer create and edit, arrival confirmations, `addJob` failures (phantom jobs), updates that touch 0 rows, and the header "refresh" all report success without the write landing. Nothing rolls back. → [D2–D7](#d2)
4. **DB schema, RLS and edge functions are not in git** (High). A bare `supabase` line in `.gitignore` excludes the whole folder (`git ls-files supabase` → 0 files), and commit `da780b3` deleted the functions and early migrations. The production security model cannot be rebuilt or reviewed from the repo. This is also why 2 test files always fail to load. → [S2](#s2)
5. **Scheduling state corruption in the board and the approval dialog** (High). Re-saving a route flips reported stops back to `confirmed`. Picking several job types onto an approved day drops all groups but one. Any `customers` realtime event wipes ongoing and calendar customers until reload. Week view's "move to next day" can *unschedule* a stop. → [B1–B6](#b1)

---

## Method and limitations

| Phase | What was done | Limitation |
|---|---|---|
| 1. Map | Read CLAUDE.md, the latest `sessions/` entry, package.json, configs, routing, contexts. Split into areas A–F (below). | — |
| 2. Docs | **context7 MCP failed to connect.** Checked installed versions in `node_modules` against known API changes from memory instead. | No live doc fetch. Library notes are "needs verification" where they matter. |
| 3. Agents | 7 parallel agents: code-reviewer ×3 (core state; scheduling UI; pages+lib), silent-failure-hunter ×2, type-design-analyzer, pr-test-analyzer. Each was told to read **full files**. Then code-simplifier (suggestions only). | Findings were deduplicated and the High/Critical ones spot-checked by reading the cited code. Items marked *(agent, not re-verified)* were not personally re-read. |
| 4. Security | Grepped the repo and full git history for secrets. **Read-only** checks on the live Supabase project (`pmiglnfoalieflbzxtfa`): security advisors, `pg_policy`, trigger and function definitions, grants, edge-function list, row counts. | `get_edge_function` errored for 3 of 4 functions. Their source was taken from git history (`da780b3^`), **so it may differ from what is deployed**. Function secrets cannot be listed read-only. |
| 5. Runtime | Dev server started. **playwright MCP failed to connect.** Used Claude-in-Chrome as a fallback. | See [Runtime results](#runtime-results). |
| Checks | `pnpm lint`, `tsc -p tsconfig.app.json --noEmit`, `pnpm test`, `pnpm build` (build output went to the scratchpad, not `dist/`). | — |

**Review areas:** A, core state and sync (`useJobs`, contexts, `dbJobSync`, data hooks). B, scheduling UI (`MonthlyScheduleBoard`, `monthly-schedule/**`). C, pages and other components. D, lib, parsers and utils. E, backend and infra (Supabase, `sw.js`, Netlify, scripts). F, tests. `src/components/ui/*` and generated files were excluded.

### Validation results

| Check | Result |
|---|---|
| `pnpm lint` | 0 errors, 11 warnings (all `react-refresh/only-export-components`). A first run crashed on a transient `vite.config.ts.timestamp-*.mjs` file because it ran concurrently with the build. |
| `tsc -p tsconfig.app.json --noEmit` | **25 errors.** Most are `GenericStringError[]` → `XRow[]` casts: select lists built with `.join(',')` defeat supabase-js type inference. Also 2× `.catch` on `PromiseLike` (`useJobs.ts:371,824`) and 3 test-file type errors. |
| `pnpm test` | 409/409 tests pass. **2 test files fail to load** (`customerRlsMigration.test.ts`, `technicianLocationsMigration.test.ts`) because they read migration files that are not tracked ([S2](#s2)). |
| `pnpm build` | Passes. Main chunk `index-*.js` is 639 kB (192 kB gzip), over the 500 kB warning. |

---

## Findings

Severity: **Critical**, **High**, **Medium**, **Low**. "NV" = needs verification.

### Security and infrastructure

<a id="s1"></a>
#### S1. Critical (NV): unauthenticated Make edge functions are still deployed
- **Location:** live functions `receive-from-make` and `send-to-make` (both `verify_jwt: false`). Source: `git show da780b3^:supabase/functions/receive-from-make/index.ts`, around lines 18–22.
- **Problem:**
  - `receive-from-make` checks `if (expectedSecret && actualSecret !== expectedSecret)`. When `MAKE_WEBHOOK_SECRET` is unset, **any caller** can upsert arbitrary rows into `malfunctions`/`installations`, or delete them by `sheet_row_id`, using the **service-role key**, which bypasses RLS. The comparison is also not constant-time.
  - `send-to-make` has no auth at all. Anyone can POST arbitrary JSON, which is forwarded to `MAKE_WEBHOOK_URL` (and from there into the Google Sheet, if the scenario is live) and logged with full PII.
  - The `notify_make_on_change` trigger is no longer attached to any table (verified live), so `send-to-make` is dead code with an open endpoint.
- **Impact:** an outsider can forge, overwrite or delete jobs, or inject data into the business sheet.
- **Fix:** delete both functions (`supabase functions delete receive-from-make send-to-make`) and drop `notify_make_on_change()`. If anything must stay, set `verify_jwt` or a mandatory secret that fails closed when unset.
- **Verify:** whether `MAKE_WEBHOOK_SECRET` is set, and whether deployed v4 matches the git-history source.

<a id="s2"></a>
#### S2. High: migrations and edge functions are not version-controlled
- **Location:** `.gitignore` (last line `supabase`; also `*.sql` and `supabase/config.toml`). Commit `da780b3 "Remove supabase config foolder"`.
- **Problem:**
  - The bare `supabase` entry overrides `!supabase/migrations/*.sql`, so `git ls-files supabase` returns 0 files.
  - The RLS model (`role_based_access`, `restrict_rls_to_authenticated`, employee triggers), all edge functions and the newer migrations exist only locally or in the live DB.
  - CLAUDE.md says the opposite ("schema migrations … must stay tracked").
- **Impact:** RLS and functions cannot be reviewed, rebuilt or rolled back. Deploying to a fresh project is impossible. The two migration tests are permanently red, which trains people to ignore red tests.
- **Fix:** remove the `supabase` line, keep `supabase/.temp/` and `.env*` ignored, and commit `supabase/migrations/**` and `supabase/functions/**`. Pull the live schema with `supabase db pull` so repo and DB agree.

#### S3. Medium: employees can read every customer and every activity log; any user can forge activity logs
- **Location:** live policies `customers employee read` (`USING true`), `activity_logs_select` (`USING true`), `activity_logs_insert` (`WITH CHECK true`).
- **Problem:**
  - A technician account can read all ~7,000 customers (names, phones, addresses) and the full audit trail.
  - Any authenticated user can insert log rows with any `actor_id` and `actor_name`.
  - The repo's test `customerRlsMigration.test.ts` expects a migration `restrict_employee_customer_reads`, so read restriction was apparently intended, but the live policy is `true`.
- **Impact:** a lost or stolen technician phone exposes the full customer database, and the audit trail is not trustworthy.
- **Fix:**
  - Restrict employee customer reads to customers linked to that technician's jobs (per the intended migration).
  - Scope `activity_logs_select` to admins (or to the user's own rows).
  - Add `WITH CHECK (actor_id = auth.uid())` to inserts.
- **Verify:** whether employees need all customers (for example in the job picker). Confirm with the product owner.

#### S4. Medium: push notifications are broken end to end, silently
- **Location:**
  - `src/hooks/usePushNotifications.ts:56-66` (upsert result ignored), `:79` (`void storeSubscription()`).
  - `src/components/NotificationPermissionPrompt.tsx:39`.
  - Live DB: **no `push_subscriptions` table**, `app.send_push_url` is NULL, and no `send-push` function is deployed.
  - `notify_push_on_change` triggers are still attached to 3 tables.
- **Problem:** users are prompted to enable notifications. The subscription write fails (the table doesn't exist), the error is ignored, and `pushManager.subscribe` can reject unhandled. The prompt then disappears for good.
- **Impact:** managers and technicians believe they'll be notified of assignments and reports. They never are.
- **Fix:** either finish the feature (table + `send-push` + setting) or hide the prompt. Check `error`, catch rejections, and toast on failure.

#### S5. Low: SECURITY DEFINER helpers callable via RPC; anon table grants; leaked-password protection off
- **Location:** live advisors.
- **Problem:**
  - `is_admin`, `current_technician_id`, and the trigger functions are executable by `anon`/`authenticated` through `/rest/v1/rpc/*`. Trigger functions can't be called directly, and the two helpers only reveal the caller's own role, so the risk is low.
  - `anon` has full table grants. RLS denies everything because all policies target `authenticated`, but that leaves no defense in depth.
  - `rivhit_*` and `*_backup_20260802` tables have RLS on but no policies, so they are inaccessible. These are stale backups holding PII.
  - Leaked-password (HIBP) protection is disabled.
- **Fix:**
  - `REVOKE EXECUTE … FROM anon` on the helpers, and `REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon`.
  - Drop the backup and rivhit tables when they are no longer needed.
  - Enable leaked-password protection.
  - Set `search_path` on `rivhit_phone_key` and `rivhit_name_key`.

#### S6. Low: the public `/confirm` page shows fake data and promises actions that never happen
- **Location:** `src/pages/CustomerConfirmation.tsx:10-16` (defaults like `'שרה גולדשטיין'`, `'דוד כהן'`). The reschedule screen says "בקשת דחייה נשלחה".
- **Problem:** with no URL params, the page shows a made-up customer and technician. Confirm and reschedule record nothing (this is by design per CLAUDE.md), but the text tells the customer the request was received. Nothing links to the page.
- **Fix:** if it isn't used, remove the route. Otherwise show an error when params are missing and reword the result screens.

#### S7. Low: build and deploy hygiene
- **`netlify.toml:2`:** runs `npm run build` but the repo is pnpm-locked, so production builds ignore `pnpm-lock.yaml`. Use `pnpm build` (Netlify supports pnpm via `corepack`/`PNPM_FLAGS`).
- **`netlify.toml`:** no security headers (CSP, `X-Frame-Options`/`frame-ancestors`, `Referrer-Policy`). Add a `[[headers]]` block.
- **PII in the working tree:** about 6 PII CSV/XLSX files sit in the repo root. They are git-ignored (verified), so they are a local-only risk. Keep them out of the project folder.
- **Checked OK:**
  - No secrets in the tracked tree. History contains only an **anon** JWT (public by design, and from an old project ref).
  - `.env` is untracked.
  - The Maps key is fetched at runtime from an auth-checked function.
  - `admin-create-user` verifies the JWT and the admin role server-side.
  - `sw.js` does no caching.
  - No `dangerouslySetInnerHTML` or `eval` in `src`.
  - The `onAuthStateChange` callback is synchronous, so there is no auth deadlock.
  - Employee update triggers block employees from editing non-completion columns and locked days.

### Data integrity and silent failures (area A + hooks)

<a id="d1"></a>
#### D1. High: name-keyed upsert overwrites a different customer
- **Location:**
  - `src/hooks/useCustomers.ts:136-150` (`upsertCustomerByImportKey`, `onConflict: 'import_key'`), with `customerImportKey` at `:76-78`.
  - Callers: `src/hooks/useJobs.ts:1344` (`addCustomer`), `:1154` (`ensureCustomerInDb`), `:1390` (`updateCustomer` fallback).
- **Problem:** `import_key` is `name:<lowercased name>` and has a unique index (verified). It is set on 7,071 of 7,177 live customers, and 213 names are duplicated.
- **Impact:** adding "משה כהן" (a new person) **overwrites** the existing "משה כהן" card's phone, address and product. The new person then shares the old row. The overwrite is silent and lands in the only source of truth.
- **Fix:** use `insertCustomer` for new customers (as `useCustomerDirectory` already does). Never upsert app-originated rows on a name-only key. `ensureCustomerInDb` should insert when no card resolves.

<a id="d2"></a>
#### D2. High: day approve, unapprove and lock, plus arrival confirmations, fail silently with no rollback
- **Location:**
  - `src/hooks/useApprovedDays.ts:65-123` (`.then(({error}) => { if (error) console.error(...) })`).
  - `src/hooks/useArrivalConfirmations.ts:123-156`.
  - UI success toasts: `src/components/MonthlyScheduleBoard.tsx:253-276, 1026-1034`, `DayApprovalDialog.tsx:724-737, 1066-1073`.
- **Impact:**
  - The manager sees "approved". The technician's view (`TechnicianView.tsx:46-50`, `DailyRoutePage.tsx:53` hide unapproved days) shows an empty day.
  - A failed lock leaves the day editable while the manager believes it is locked.
  - A day swap can end half-done.
- **Fix:** return `Promise<boolean>`. Revert the Set/Map entry and `toast.error` with technician and date on failure, and await before showing success.

#### D3. High: customer create and edit lose data silently
- **Location:**
  - `src/hooks/useJobs.ts:1341-1346, 1364-1392`.
  - `src/hooks/useCustomerDirectory.ts:278-281, 306-311` (around `502-535` per one agent; line numbers differ between agents, but the code path is the same).
  - Dialogs: `NewCustomerDialog.tsx:33-40` and `CustomerEditDialog.tsx:42-52` close before the save resolves.
  - `useJobDetailsSave.ts:122-129` toasts "כרטיס הלקוח עודכן" regardless.
- **Impact:** a new customer doesn't exist after reload. An edited address or phone shows on screen while the DB keeps the old value, so the technician drives to the old address.
- **Fix:** await, return success or failure, keep the dialog open with an error on failure, and roll back the optimistic state.

#### D4. High: a failed `addJob` creates a phantom job, and every later edit to it is silently dropped
- **Location:** `src/hooks/useJobs.ts:1258-1320` (catch → toast → still pushes `j${Date.now()}` and writes an activity log), `:195-197` (`persistDbJob`: `if (!ref) return;`). `WorkSchedulePage.tsx:274-292` calls `addJob` un-awaited and then shows a success toast.
- **Impact:**
  - The manager can schedule a full day onto jobs that don't exist; they vanish on reload.
  - The append-only log records requests that never existed.
  - The user sees both a failure toast and a success toast.
- **Fix:** return `null` (do not add locally) on failure. Make `persistDbJob` loud for unknown prefixes. Await in callers.

#### D5. High: updates that match 0 rows count as success
- **Location:**
  - `persistDbJob` (`useJobs.ts:201-222`) and the other updates at `:266-302`, `:817-826`.
  - `useCustomers.updateCustomerRow:126-131`, `useApprovedDays.setDayLocked`, `useOngoingServices:312-315`, `useCustomerDirectory:630-633`.
- **Problem:** supabase-js returns `{error:null}` when RLS filters the row out or the id doesn't exist. The comment at `dbJobSync.ts:610-613` records that this already caused "silently blocked technician completions" once.
- **Fix:** chain `.select('id')` and throw when `data.length === 0`.
- **Confidence:** the mechanism is certain. How often it triggers today: NV.

#### D6. High: load failures are invisible, and the app silently falls back to a stale or missing CSV
- **Location:**
  - `src/hooks/useCustomers.ts:175-205`: a page error → `continue`, then publishes a partial list. `error` is never read by `useJobs`.
  - `src/hooks/useJobs.ts:393-403`: an empty result → `loadCustomersFromCSV('/contacts.csv')`. That file is git-ignored. Netlify's SPA fallback returns `index.html` with a 200, and `csvParser.ts:79-83` has no `response.ok` check, so it yields 0 customers with no error.
  - Same pattern: `useOngoingServices.ts:222-263` (a partial page *replaces* the full set), `useScheduledFilterServices.ts:418-422`, `useApprovedDays.ts:289-293`, `useArrivalConfirmations.ts:469-473`.
  - Only malfunctions and installations feed the header's `dbSyncStatus`.
- **Impact:**
  - Jobs show without names and customers vanish from pickers.
  - Every day looks unapproved.
  - Scheduled filter jobs return to the pool, which invites double-booking.
  - Meanwhile the header shows "live".
- **Fix:** add `error` to every hook and fold it into `getDbSyncStatus`. Keep the previous data on refresh errors. Remove the CSV fallback, or toast when it is used.

#### D7. High: manual refresh always says "הנתונים עודכנו"
- **Location:** `src/hooks/useJobs.ts:163-171` (`Promise.allSettled`; the refreshers also swallow their own errors). `src/components/HeaderSyncControl.tsx:26-35`.
- **Impact:** a technician offline, in the iOS home-screen app where this is the only recovery path, is told the data is current.
- **Fix:** return the per-source results, and toast which sources failed.

#### D8. High: a `customers` change wipes ongoing and calendar customers until reload
- **Location:** `src/hooks/useJobs.ts:383-389`. It keeps only malfunction- and installation-derived customers. `db-ongoing-cust-*`, `ics-c*` and the calendar enrichment (`filterReplacementMonth`/`serviceTrack`) are dropped. The effects that would restore them (`:445-458`, `:552`) don't re-run.
- **Trigger:** any `customers` realtime event, including the user's own edit or another device's.
- **Impact:** board chips lose names, calendar customers disappear, and the synthetic filter job set changes.
- **Fix:** derive `customersList` with one `useMemo` over all sources instead of incremental `setState` merges. At minimum, keep every derived prefix.

#### D9. High: the calendar merge effect has stale, suppressed dependencies
- **Location:** `src/hooks/useJobs.ts:552`, `[icsLoaded, dataLoaded, icsCustomers.length] // eslint-disable-line`.
- **Problem:** the effect reads `icsJobs`, `icsCustomers` and `customersList` from its closure. Edits that keep the count the same (date, description, track) never re-merge.
- **Fix:** depend on `icsCustomers` and `icsJobs` (both already memoised).

#### D10. High: clearing coordinates on an address change never reaches the DB
- **Location:** `src/hooks/useJobs.ts:1352-1354` and `useCustomerDirectory.ts:288-290` set `lat/lng/placeId: undefined`. `useCustomers.ts:94-96` (`customerToRow`) skips `undefined`. `useJobDetailsSave.ts:83-85` behaves the same way.
- **Impact:** after an address edit, the next load restores the **old** pin. Routes and maps then place the customer at the old address.
- **Fix:** send `null` for "clear" (a `CustomerPatch` type where `null` means clear and a missing key means leave unchanged).

#### D11. Medium: `unassignJob` doesn't persist `status: 'draft'`
- **Location:** `src/hooks/useJobs.ts:1118-1137` (verified).
- **Problem:** the job is set to `draft` locally, but the DB keeps `confirmed` with no technician or date. After a refetch the pool shows "מאושר", and `approveSchedule` skips the job.
- **Fix:** add `status: 'draft'` to the persist patch.

#### D12. Medium: an ongoing-service write failure never resyncs
- **Location:** `src/hooks/useJobs.ts:183-193` (`handlePersistFailure` refreshes db and filter jobs but not `refreshOngoingServices`). The toast also doesn't name the job.
- **Fix:** call `refreshAll()`, and include the customer name and date in the toast.

#### D13. Medium: rescheduling a returned filter job brings back the old report
- **Location:** `src/hooks/useJobs.ts:239-254` (`persistFilterServiceRow` upserts `status:'confirmed'` without clearing `completion_status`/`completion_notes`). The synthetic id is identical across visits.
- **Fix:** null out the completion fields on a new assignment (mirror `assignJob`'s `clearsPreviousVisit`).

#### D14. Medium: the scheduled-filter merge never removes rows deleted elsewhere
- **Location:** `src/hooks/useJobs.ts:434-437`.
- **Fix:** drop all previously DB-sourced filter jobs (track them in a ref) before appending the new set.

#### D15. Medium: unpaginated reads will truncate at 1,000 rows
- **Location:** `useScheduledFilterServices.ts:69-73`, `useApprovedDays.ts:24-26`, `useArrivalConfirmations.ts:55-57`, `useMalfunctionsInstallations.ts:197-208`.
- **Live counts:** 686 malfunctions, 202 confirmations, 118 days, so the cap is not hit yet. Confirmations and approved days grow without bound.
- **Fix:** paginate with a stable order, and scope these reads to a date window.

#### D16. Medium: offset pagination over a non-unique order
- **Location:** `useOngoingServices.ts:167` (`order('service_date')`), `useCustomers.ts:164` (`order('name')`, with pages fetched in parallel), `useCustomerDirectory.ts:162,201,376`.
- **Impact:** possible duplicate or missing rows, and React key collisions.
- **Fix:** add `.order('id')` as a tiebreaker.

#### D17. Medium: a scheduled calendar row can appear twice (`ics-{id}` and `db-ongoing-{id}`), and the `ics-` copy has no persistence route
- **Location:** `src/lib/ongoingServiceCalendar.ts:25` versus `useOngoingServices.ts:198`. *(agent, not re-verified)*
- **Fix:** also skip rows that have a `scheduled_date` or `technician_id` in `buildCalendarServiceData`.

#### D18. Medium: a failed customer backup writes an invalid `customer_id`
- **Location:** `useJobs.ts:1153-1158` (returns the unpersisted customer on failure) and `dbJobSync.ts:140-142` (`parseDbCustomerId(id) ?? input.customerId`).
- **Impact:** an `ongoing_services.customer_id` like `c1712…` or `ics-c3` links to nothing, and employee RLS never matches it.
- **Fix:** write `null` when `parseDbCustomerId` returns null, and abort or warn on backup failure.

#### D19. Medium: new malfunction and installation inserts never set `customer_id`
- **Location:** `src/lib/dbJobSync.ts:93-126`. The column exists, per migration `20260824120100`.
- **Fix:** write the resolved customer uuid.

#### D20. Medium: the profile-load error is ignored, so an admin is silently downgraded for the whole session
- **Location:** `src/contexts/AuthContext.tsx:75-92`. `{error}` is never read, the `catch` is dead code, and `loadedProfileUserId` is set anyway, so there is no retry.
- **Fix:** read `error`, leave the profile unmarked so it retries, and show an error screen.

#### D21. Medium: several mutators are local-only
- **Location:**
  - `recalcNextServiceDate` (`useJobs.ts:1428-1444`, used by AdminDashboard's "יום העבודה סוכם"). It is also buggy: `setMonth` overflows (Jan 31 + 1 → Mar 3) and it uses a UTC date.
  - `distributeServiceTracks` (`useJobs`' own copy).
  - `approveSchedule`.
  - The next-year filter job in `closeJob`.
  - `completeFilterJob`, whose completion of a `filter-` id is a no-op.
- **Fix:** persist these or delete them (most are dead; see Simplification).

#### D22. Medium: activity-log failures can destroy the only record of a reset report
- **Location:** `useActivityLogs.ts:141-147` (only logs to console) and `useJobs.ts:774-797` (`resetDayCompletions` relies on the log, then nulls the completion fields).
- **Fix:** await the log insert before the destructive reset, and abort on failure.

#### D23. Low: side effects inside `setJobs` updaters
- **Location:** `approveDaySchedule`, `markJobCompletion`, `resetDayCompletions`, `closeJob`, `returnJob` (`useJobs.ts:593-925`).
- **Problem:** `addLog` and DB writes run inside updaters. This is latent today because StrictMode is off, but enabling StrictMode or a concurrent replay would double-write to the append-only `activity_logs`.
- **Fix:** compute from `jobs` first, then call a pure `setJobs`.

#### D24. Low: UTC "today" between 00:00 and 03:00 Israel time
- **Location:** `useJobs.ts:1249, 1306`, `ongoingServiceCalendar.ts:19`, `SmartDistributionDialog.tsx:15-19`, `DailySummaryDialog.tsx:31` (`toISOString().split('T')[0]`).
- **Fix:** use `format(new Date(), 'yyyy-MM-dd')` from date-fns.

#### D25. Low: refresh responses can arrive out of order
- **Location:** `useScheduledFilterServices`, `useApprovedDays`, `useArrivalConfirmations`, `useCompletedDayRecords` refresh on every realtime event, with no debounce or generation guard.
- **Fix:** add a generation counter (as `useOngoingServices` already has).

### Scheduling UI (area B)

<a id="b1"></a>
#### B1. High: saving the route order or re-approving flips reported stops back to `confirmed`
- **Location:** `MonthlyScheduleBoard.tsx:224-248` → `useJobs.ts:612-633` (`approveDaySchedule` forces `status: "confirmed"` for every stop; verified).
- **Impact:** a stop the technician already reported loses its close and return actions, regains the remove button, and `markJobCompletion` re-stamps `completed_at`.
- **Fix:** exclude stops that have a `completionStatus`, or preserve `status` for them.

#### B2. High: picking several job types onto an approved day drops all groups but one
- **Location:** `UnifiedJobPickerDialog.tsx:268-272` calls three handlers. Each calls `withApprovedDayGuard` (`MonthlyScheduleBoard.tsx:645-655`), which **overwrites** the single `pendingApprovedAdd` slot (verified).
- **Impact:** with a malfunction plus a filter selected, "הוסף לסוף המסלול" schedules only the filter. The selection was already cleared, so nothing on screen shows what was lost.
- **Fix:** build one combined guarded action.

#### B3. High: stale local filter-job copies shadow live state
- **Location:** `MonthlyScheduleBoard.tsx:539-553` (`extraFilterAssignments` wins over global `jobs`).
- **Impact:**
  - Filter stops added this session show no time, status or report.
  - Appended jobs can overlap them.
  - A day swap writes `scheduled_time: null` over the approved time.
- **Fix:** let global `jobs` win, or retire `extraFilterAssignments`.

#### B4. High: the approval dialog ignores content changes to its jobs
- **Location:** `DayApprovalDialog.tsx:235-247` (the merge effect is keyed only on the id list).
- **Impact:**
  - After "אשר יום" or "שמור סדר מסלול", the dialog still shows "unsaved".
  - A technician's realtime report isn't shown.
  - Durations and addresses edited elsewhere are ignored.
- **Fix:** also merge on a content signature, keeping the manual order.

#### B5. High: week view keeps the previous month's data, so "move to next day" can unschedule a stop
- **Location:** `MonthlyScheduleBoard.tsx:1276/1332` (week navigation doesn't update `currentMonth`), `:716-821` (`findNearestAreaDay` finds no candidate → `onUnassignJob`/`onUnassignFilterService`).
- **Fix:** search past the month boundary, keep `currentMonth` in sync, and never unassign when no target is found.

#### B6. High: calendar ongoing rows skip the approved-day guard and land at 08:00
- **Location:** `MonthlyScheduleBoard.tsx:702-713`. `addedJobs` is looked up only in `jobs`, and calendar rows aren't there.
- **Impact:** the stop is written into a live route at 08:00 with no append-or-replan prompt. `assignJob` never sets `confirmed`, so the technician doesn't see it.
- **Fix:** look up jobs in `[...jobs, ...unassignedOngoingJobs]`.

#### B7. High: edits to synthetic `filter-*` jobs show success but are never saved
- **Location:** `monthly-schedule/hooks/useJobEditForm.ts:147, 336-361` and `DailyRoutePage.tsx:150-160` → `persistDbJob` no-op (`useJobs.ts:195-197`). `useJobDetailsSave.ts` guards this case; `useJobEditForm` doesn't.
- **Also:** `DayApprovalDialog.tsx:877-878`, where `parseInt(value) || 0` turns a cleared field into a 0-minute stop.
- **Fix:** route through `persistFilterServiceRow`, or block the edit with a message. Validate duration ≥ 1.

#### B8. Medium: removing a filter stop from another month goes down the wrong path
- **Location:** `MonthlyScheduleBoard.tsx:1573-1580` (`filterJobs.some(...)` holds only this month).
- **Fix:** classify by id prefix (`isFilterJob(jobId)`).

#### B9. Medium: "אפס יום" deletes technician reports and ignores the day lock
- **Location:** `MonthlyScheduleBoard.tsx:895-921`.
- **Fix:** skip stops with a `completionStatus`, and block or hide reset on locked days.

#### B10. Medium: leftover `isAuto` checks can leave a deleted filter stop on screen, or on two days
- **Location:** `MonthlyScheduleBoard.tsx:778-790, 826-838, 901-914`.
- **Fix:** delete `filterDistribution`/`distributeFilterJobs` (dead, and `perDay = 3` contradicts its "15" comment). Always prune the local map.

#### B11. Medium: the append-to-approved-day path sends two un-awaited writes to the same row
- **Location:** `MonthlyScheduleBoard.tsx:669-684` (`apply()` writes 08:00, then `onApproveDaySchedule` writes the real time).
- **Impact:** the writes can apply in either order, so 08:00 may win.
- **Fix:** skip `apply()`'s write in the append path.

#### B12. Medium: the 09:00–17:00 rule is not enforced (NV on the intended start time)
- **Location:** `monthly-schedule/utils.ts:96` (`DAY_START_MINUTES = 10*60`), `DayApprovalDialog.tsx:335` (hardcoded `10*60`). Nothing caps the end of the day, and placeholders use 08:00.
- **Fix:** confirm the start hour, warn when a route runs past 17:00, and centralise `isWorkingDay` and `DAY_END_MINUTES`.

#### B13. Medium: closing the approval dialog discards a hand-arranged order without warning
- **Location:** `DayApprovalDialog.tsx:427`.
- **Fix:** ask for confirmation when `hasUnsavedOrder`.

#### B14. Medium: success toasts appear before the background write
- **Location:** `DayApprovalDialog.tsx:965-968, 980-987, 1087-1094`; `MonthlyScheduleBoard.tsx:686-690, 766, 803, 871, 1040-1050`; `JobEditDialog.tsx:155-156`; `JobCategoryPage.tsx:93-98, 138-141`; `TechnicianView.tsx:111-123, 137-142`.
- **Worst case:** a technician's completion notes show "סומנה כבוצעה", and are then wiped by the resync after the failure.
- **Fix:** have the mutations return promises, and await them before toasting.

#### B15. Medium: follow-up task creation over-reports and can get stuck
- **Location:** `FollowUpTasksPopover.tsx:139-142` (counts `selected`, not the ones saved; no try/finally, so `creating` can stay true).
- **Fix:** count the saved tasks and wrap the loop in `finally`.

#### B16. Low: RTL violations
- **Location:**
  - `MonthlyScheduleBoard.tsx`: 1256, 1472, 1631–1705.
  - `DayApprovalDialog.tsx`: 969, 988, 1230, 1233.
  - `UnifiedJobPickerDialog.tsx`: 344, 349, 374, 438.
  - `FollowUpTasksPopover.tsx`: 166, 234, 263, 266.
  - `AddToApprovedDayDialog.tsx`: 42, 46.
  - `UpdateCustomerCardDialog.tsx`: 37, 41.
  - `ServiceCyclePage.tsx`: 338–349, 416–560.
- **Problem:** these use `ml-*`, `mr-*`, `pr-*`, `right-*` and `text-right`.
- **Fix:** use `ms-`/`me-`/`ps-`/`start-`/`text-start`.

### Pages, components and lib (areas C + D)

#### C1. High: maps failures block address entry app-wide and leave the day map spinning forever
- **Location:** `AddressAutocomplete.tsx:300-317, 430` (stays `disabled` without a key or on `loadError`); `DayRouteMap.tsx:89-106, 138` (the error branch is unreachable, and `loadError` is ignored).
- **Impact:** a key or quota failure stops anyone from typing an address in any dialog. There is no message and no retry.
- **Fix:** fall back to a plain enabled input with a hint, and render an error state with a retry. `GoogleMapsPlanner` and `RoutePlannerView` already do this correctly.

#### C2. Medium: fake coordinates feed route optimisation
- **Location:** `src/lib/customerCoords.ts:183-186`.
- **Problem:** an unknown city falls back to Tel Aviv. `parseInt(id.replace('c',''))` gives NaN → 0 for every `db-cust-uuid`, so all such customers are offset by the same 14 km. `DayRouteMap.tsx:144-192` reports these as resolved coordinates.
- **Fix:** return `null` and leave unknown stops out of optimisation.

#### C3. Medium: geocoding failures are silent and erase stored coordinates
- **Location:** `geocodeAddress.ts:244-283` (every failure becomes `null`). Callers `EditableRouteStop.tsx:396-400`, `useJobEditForm.ts:297-301`, `useJobDetailsSave.ts:82-85`. Also `useGeocodeCustomers.ts` `.catch(() => null)`.
- **Fix:** return a status, warn the user, and keep the old pin on transient errors.

#### C4. Medium: `isInstallation` false positives drop service rows (verified)
- **Location:** `src/lib/icsParser.ts:23-25`. The regex `/הת['׳]|התק/` matches inside "להתקשר" and "התקלה".
- **Impact:** that customer's service never appears in the service cycle.
- **Fix:** anchor the match to word boundaries or tokens.

#### C5. Medium: `extractCustomerName` cuts hyphenated names
- **Location:** `src/lib/icsParser.ts:42-44` (verified). "בן-דוד יוסי - תלת" → "בן", and all "בן-*" customers then merge into one.
- **Fix:** split only on a dash surrounded by spaces.

#### C6. Medium: the ICS merge matches names by bidirectional substring
- **Location:** `useJobs.ts:492-497, 515-516, 542-545` (`ct.includes(n) || n.includes(ct)`).
- **Impact:** a short name like "כהן" overwrites `filterReplacementMonth`/`serviceTrack` on many customers. *(agent, not re-verified)*
- **Fix:** exact match on the normalised name, or name + phone.

#### C7. Medium: "add task" in WorkSchedulePage is saved as `draft` but shown as confirmed
- **Location:** `WorkSchedulePage.tsx:274-292` with `dbJobSync.ts` insert builders that hardcode `status: 'draft'`.
- **Impact:** after a refresh the task disappears from the work schedule and from the technician's views.
- **Fix:** pass the status through, or approve after the insert. Await `addJob`.

#### C8. Medium: dialogs close before the save resolves
- **Location:** `OpenJobDialog.tsx:104-137`, `OpenServiceCallDialog.tsx:99-114`, `ServiceEditDialogs.tsx:57-73`.
- **Impact:** a failed save loses everything the user typed.
- **Also:** a one-time customer gets a city only when an autocomplete suggestion is picked, otherwise the area becomes "לא משויך".
- **Fix:** await, and close only on success.

#### C9. Medium: `distributeFilterJobs` silently drops overflow jobs
- **Location:** `monthly-schedule/utils.ts:55-94`. Its only consumer is the dead `isAuto` path (B10), so in practice this is dead code. Delete it.

#### C10. Low: other pages-and-lib issues
- **"Messages sent" wording:** `DayApprovalDialog.tsx:1051, 1076` says "הודעות נשלחו ללקוחות", but no sender exists (the Make triggers were dropped). NV. Reword.
- **Wrong-card matching:** `customerCardMatch.ts:44-55` takes the first card with the same name and has no phone-uniqueness check, so an edit can land on the wrong card.
- **Notes/description round-trip:** `jobNotes.ts` joins and splits description and notes lossily. `JobEditDialog.tsx:130-134` can move the notes text into the description column, which renames calendar rows. The real fix is separate `description`/`notes` fields on `Job` (type finding T1).
- **Unprotected storage access:** `JobCategoryPage.tsx:76,82` and `NotificationPermissionPrompt.tsx:16,23` call `localStorage`/`sessionStorage` without try/catch, so the page crashes when storage is blocked.
- **History looks empty on error:** `useActivityLogs.fetchCustomerLogs` returns `[]` on error, so a failed load looks like "no history".
- **Raw ids shown:** `WorkSchedulePage.tsx:43-46` and `DailySummaryDialog.tsx:46,67` display raw customer ids as names.
- **Dead code:** `malfunctionCsvParser.ts`, `installationCsvParser.ts`, `parseICS`, `WeeklyScheduleBoard.tsx`, `ScheduleBoard.tsx`, `JobSummaryTables.tsx`, `pages/Index.tsx`. Delete them.

#### C11. High: saving a route stop doubles the description into notes and overwrites the customer's master address (verified)
- **Location:** `src/components/EditableRouteStop.tsx:51` (form seeded with the joined `job.notes`), `:75` (`notes: form.notes`), `:80-83` (`customerData` always sent).
- **Impact:** every save turns "תיאור | הערה" into "תיאור | תיאור | הערה". Editing only the notes still writes the job location over the customer card's address.
- **Fix:** seed the form with `splitJobNotes(job.notes).notes`, and send notes and `customerData` only when they changed.

> **Upgrade C7 to High.** The C+D reviewer confirmed that WorkSchedulePage tasks never reach the technician. The same path uses an 08:00 default, doesn't shift the jobs after the inserted one, and doubles the service label into both columns.
>
> **Upgrade C2 to High.** All `db-cust-*` customers are shifted by a constant (-0.1°, -0.1°), which puts coastal cities (Tel Aviv, Netanya, Haifa, Ashdod) in the sea.

#### C12. Medium: area lookup misses "City, street" values (verified)
- **Location:** `src/lib/areas.ts:201-208`. Tokens keep their commas, and the token fallback checks only `CITY_AREA`, not `SETTLEMENT_AREA`.
- **Fix:** try `split(',')[0]` through the full lookup first, strip punctuation from tokens, and include settlements in the token pass.

#### C13. Medium: further page and component issues *(agent, not re-verified)*
- **Service edit dialog** (`ServiceEditDialogs.tsx:155`): picking an address stores the full Google address as the row's city, so the job drops to "לא משויך". The date field can be emptied or set to Fri/Sat.
- **Day map remounts** (`DayRouteMap.tsx:250`): `key={mapRenderKey}` remounts the map on every coordinate batch, so it flickers and loses zoom.
- **Planner recentres** (`GoogleMapsPlanner.tsx:88,155` / `RoutePlannerView.tsx:217`): unmemoised `stops` makes the map jump back to centre on every 30 s location tick.
- **Planner keeps the old day** (`DailyRoutePage.tsx:185-196`): changing the date doesn't reset `orderedJobIds`/`plannerMode`, so "שמור מסלול" saves the wrong set.
- **Empty daily report** (`DailySummaryDialog.tsx:218`): the report is empty right after confirming, because the closed jobs were already removed from `jobs`.
- **Calendar jobs lose name and phone fallbacks** (`WorkSchedulePage.tsx:45`, `TechnicianView.tsx:259`, `JobCard.tsx:82`): use the `dayExport/rows.ts` fallback pattern.
- **Stale live pin** (`useTechnicianLocation.ts:36-63`): the location response isn't guarded against a technician switch.
- **Location toggle race** (`useShareLocation.ts:116-133`): toggling off can race an in-flight upsert, which recreates the row.

#### C14. Low: miscellaneous
- **New customer requires email** (verified, `NewCustomerDialog.tsx:35`): email is the only required field, while name and phone are optional. Customers without email can't be added.
- **Empty WhatsApp message** (`TechnicianView.tsx:287`): the link has no `?text=`. `normalizeIsraeliPhone` has no length cap.
- **Future services shown as failed** (`service-cycle/status.ts:31-41`): they render a red "לא בוצע".
- **Inconsistent area** (`JobsTable.tsx:60`): derives the area differently from `JobsByArea`.
- **English text in the UI:** `MonthViews.tsx:87`, `NotFound.tsx`.
- **Wrong duration shown** (`JobCard.tsx:52`): displays the default duration, not `job.estimatedDuration`.
- **Forms rule not followed:** CLAUDE.md says forms use react-hook-form + zod, but every form uses ad-hoc `useState`. This is the root of the validation gaps.
- **RTL violations** in about 20 more files (ServiceCyclePage, JobCard, JobCategoryPage, AppLayout, …).

### Types (type-design-analyzer)

#### T1. High: `Job.notes` is overloaded (joined display text vs the notes column)
- **Location:** `useJobs.ts:1092-1106`, `useJobEditForm.ts:132-133`, `jobNotes.ts:21-34`.
- **Problem:** the field carries two shapes, which corrupts local state and can rename jobs (see C10).
- **Fix:** give `Job` separate `description` and `notes` fields.

#### T2. Medium: the job lifecycle is spread across four optional fields
- **Location:** `types/index.ts:77-103`.
- **Problem:** about 21 raw `status === '…'` checks.
- **Fix:** add a `getJobPhase()` helper, and derive `mapStatus` (`jobMappers.ts:9-16`, which omits `archived`) from `STATUS_CONFIG`.

#### T3. Medium: IDs are plain strings
- **Fix:** brand `CustomerUuid`, `DbJobId`, `FilterJobId` and `IsoDate`. That would turn D4, D18 and B7 into compile errors.

#### T4. Low-Medium: Supabase rows are cast to hand-written types
- **Problem:** `.join(',')` select strings defeat inference. This is the cause of the 25 tsc errors.
- **Fix:** use `Pick<Tables<'x'>, …>` with literal select strings.

#### T5. Low: inconsistent defaults
- `JobSyncPatch.priority` is typed `string`.
- `mapPriority` defaults malfunctions to `low`.
- Filter-job duration is 20, 25 or the config value depending on the code path.

### Tests (pr-test-analyzer)

#### F1. High: `useJobs.ts` (1,534 lines, all persistence routing) has **zero tests**
- **Most valuable additions:**
  - A pure `persistenceTargetFor(jobId)` table test.
  - A `renderHook` test proving `approveDaySchedule` on `db-ongoing-*` updates `ongoing_services` and never `scheduled_filter_services`. That routing bug already reached production once.
  - `updateJob` strips `customerName`.
  - `addJob` failure.

#### F2. Medium: `getDbJobRef` disagrees with the `idConventions` predicates
- **Location:** `dbJobSync.ts:55-69` (`getDbJobRef('db-malf-cust-x')` → `{malfunctions, 'cust-x'}`).
- **Gaps:** the test (`sync.test.ts:7-11`) has no `db-ongoing-` case and no `-cust-` case.

#### F3. Medium: untested builders and mappers
- `buildMalfunctionInsert` and `buildInstallationInsert`.
- The description column routing.
- `generateFilterJobs`.
- `resolveOngoingIdentity`.
- `malfToJobAndCustomer`.
- The ICS merge.
- The `DayApprovalDialog` reorder merge.
- Auth guards.
- `csvParser` edge cases (BOM, CRLF, multiline quoted fields).

#### F4. Medium: timezone boundaries are never exercised
- All calendar fixtures use year 2999.
- **Fix:** add `TZ=Asia/Jerusalem` + `vi.setSystemTime` tests around midnight and Dec 31.

#### F5. Low: weak tests
- The two migration-SQL string tests: brittle, and they can't pass ([S2](#s2)). Replace them with DB-level RLS tests.
- `example.test.ts` (`expect(true).toBe(true)`).
- `status.test.ts` asserts Tailwind colour substrings.
- `areas.test.ts:52` pins a mapping its own comment calls wrong (`אלון שבות → שומרון`).
- **Positive:** moveDay, scheduleTimes, followUpOptions, customerMatch, dbJobSync and arrival tests are strong, behaviour-focused and rarely mock-coupled.

### Library and docs notes (Phase 2, from installed versions; context7 unavailable)

| Library (installed) | Note |
|---|---|
| `@tanstack/react-query` 5.100 | A `QueryClient` is created (`App.tsx:29`), but **no `useQuery`/`useMutation` is used anywhere**. All data hooks hand-roll fetch, realtime, pagination and refresh. That contradicts CLAUDE.md ("Data fetching: TanStack Query") and is the root of D6, D7, D15, D16 and D25 (no retries, no stale guards, no error state). Migrating the read hooks to `useQuery` + `invalidateQueries` on realtime events would remove most of those classes. |
| `react-router-dom` 6.30 | No `future` flags (`v7_startTransition`, `v7_relativeSplatPath`), so v7 deprecation warnings appear in the console. Low. |
| `@supabase/supabase-js` 2.106 | Usage is correct (synchronous `onAuthStateChange`, channels removed on cleanup). Two issues: the `{error}` / 0-row semantics behind D5 and D20, and `.join(',')` selects defeating typed inference (T4). |
| `@react-google-maps/api` 2.20 | Shared stable `GOOGLE_MAPS_LOADER_OPTIONS` is correct. `loadError` is ignored in `DayRouteMap` and `AddressAutocomplete` (C1). |
| `react` 18.3 | `StrictMode` is not enabled (`main.tsx`). This hides the updater side effects in D23. |
| `vite` 5.4 / bundle | 639 kB main chunk. Heavy routes are already lazy. Consider `manualChunks` for vendor code (supabase, radix, date-fns). |

---

## Runtime results

**Not performed (pending).**
- The playwright MCP failed to connect.
- The Claude-in-Chrome extension connected, but every navigation to `http://localhost:8080` (and `127.0.0.1`, LAN IP) rendered a Chrome error page, even though `curl` from the same machine got HTTP 200.
- The walkthrough was paused waiting for a manual login and ended when the session's usage limit was reached.

**Flows to check by hand (log in as admin):**
1. `/login` and the redirect when logged out.
2. `/confirm` with and without params (S6).
3. Monthly board: open a day, the picker with mixed job types on an approved day (B2), the approval dialog's save-order on a day with reported stops (B1), then close without saving (B13).
4. Job category pages.
5. Customers: add without email (C14), edit address (D10).
6. Service cycle.
7. Daily route map: watch for recentring (C13).
8. Technician view.

Watch the console and network tab for failed `push_subscriptions` upserts (S4) and React Router v7 warnings.

---

## Simplification opportunities (code-simplifier, suggestions only)

**Dead code (verified by grep, safe to delete):**
- `useJobs`: `completeFilterJob`, `resetServiceCycle`, `getJobsByArea`, `completeJob`, `getUnassignedJobs`, `getJobsByTechnician`, its own `distributeServiceTracks`, `approveSchedule`/`updateJobStatus` (passed as props but never destructured), and `closedJobs` (bound as `_closedJobs`).
- `MonthlyScheduleBoard`: `filterDistribution`/`distributeFilterJobs` and the `isAuto` guards.
- Files: `WeeklyScheduleBoard.tsx`, `ScheduleBoard.tsx`, `JobSummaryTables.tsx`.
- `extraFilterAssignments` is **not** dead, but it duplicates global state (B3).

**`src/hooks/useJobs.ts`:**
1. Delete the dead API (low risk; `JobsContextType = ReturnType<typeof useJobs>` makes tsc flag any consumer you miss).
2. Add a `persistScheduling(job, patch)` router. It encodes the ID-prefix contract once, replacing the same if/else at 610, 652, 738, 789, 841 and 933.
3. Extract `applyAssignment(job, a)` to remove the duplicated branches in `approveDaySchedule` (593–682).
4. Move side effects out of `setJobs` updaters (medium risk).
5. Fold `persistDbJob`'s identical per-table `switch` into `supabase.from(ref.table)`.
6. Replace the incremental `setCustomersList` merges with one derived `useMemo` (also fixes D8 and D9).

**`src/components/MonthlyScheduleBoard.tsx`:**
1. Remove `filterDistribution` and collapse the 5 copy-pasted map-prune blocks into `removeLocalFilter(dateStr, id)`.
2. Add a shared `isWorkingDay(date)` in `src/lib/dates.ts` to replace about 7 inline Fri/Sat checks across the app.
3. Add `daysForTech()` and `mergeGlobalStatus()` helpers, and reuse `selectedTechName`.
4. Turn the inline IIFEs (1479–1551, 1706–1759) into memos.
5. Consider retiring `extraFilterAssignments` (medium risk).

**`DayApprovalDialog.tsx`:**
- Extract `<RouteStopCard>` (525–997), `<StopEditForm>`, `<ArrivalConfirmButton>` and `<DayActionsMenu>`.
- Add a `customersById` memo (it currently runs `customers.find` per stop over ~7k customers).
- Reuse `splitJobNotes` and `DAY_START_MINUTES`.

**`UnifiedJobPickerDialog.tsx`:**
- Write one `openInAreas(list)` helper for three identical memos.
- Add a `byType()` helper for the four repeated type splits.
- Build id Sets in `handleConfirm`.
- Pass `customersById` into `IncrementalJobList`.
- Use a `PRIORITY_BADGE` record.

**`ServiceCyclePage.tsx`:**
- Import `MONTH_NAMES` instead of duplicating it.
- Parse dates once in `servicesByMonth` and derive the year total from `monthStats`.
- Add `firstWorkingDayOfMonth()`.
- Merge the two archive wrappers.
- Extract the loading skeleton.

**Suggested order:** delete dead code → add shared helpers (`isWorkingDay`, persist router) → pull side effects out of updaters, with tests → extract components → only then consider retiring `extraFilterAssignments`.
