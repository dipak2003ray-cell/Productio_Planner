# Production Planner — Implementation Progress

**Current Stage:** Stage 7 — Intelligence, Hardening & Go-live (Complete; Stages 1–6 accepted; pending GitHub Actions DB/perf run)

---

## Seven-Stage Plan (User-Mandated Order)

| Stage | Scope | Status |
| --- | --- | --- |
| 1. Foundation | Schema & migrations (4), login & first Admin, 9 roles + RBAC (16), audit log, page frame & visual rules (6, 19), all master screens & Settings (14), blank templates & Go-live import (17.6, 17.7) | **Accepted (GitHub Actions passed; invite email deferred by approval)** |
| 2. Engine | Pure TS scheduling engine, working calendar math, overlap/SS_FF links, setup families, crew pools, splits, DBR & backward placement, determinism, heuristic + local search | **Accepted (carry-over `R21b` completed & Section 24.8 corrected)** |
| 3. Orders and planning documents | Sales orders (Regular & Custom), order numbering, order import, routing editor & stage-wise BOM, Plan batches (`R15`), Confirm/Release/Hold/Resume/Cancel, pending flags, A21/A22 hold jobs | **Accepted** |
| 4. Planning screens | Machine View, Order View, Schedule Board, Planning Workspace, What-If Scenarios, Saved Views | **Accepted (CI green)** |
| 5. Materials, people and constraint control | Material Check (`R8`), Store Issue Queue, Purchase Follow-up, People (skills, pools, shifts, leave, Named mode `R7`, waiting share `T70`), Constraint & Buffer dashboard (`26`), Campaigns (`25.4`), Alerts (`18`) | **Accepted (CI green)** |
| 6. Shop floor and money | Operator My Tasks (EN/HI/BN at 360px), Issue queue & PR receipts edit, Despatch & Close order, Order Cost & Capital (`T16`), Dashboard & Metrics (`13`, `T21–T26`), Shift/Day plan CSV/PDF exports | **Accepted (CI green; reconciled with Section 18.1)** |
| 7. Intelligence, hardening and go-live | Duration learning (`15.3`), Ask panel (`15.5`), ERP adapter stub (`17.6`), D11 perf indexes & benchmark (`17.4`), Security review (`19`), Dockerfile & `DEPLOYMENT.md`, protected scheduled jobs | **Complete (DB/D11 benchmark runs in GitHub Actions)** |

---

## Recorded Overrides & Architecture Decisions

| Item | Specification | Override Applied | Reason |
| --- | --- | --- | --- |
| `solver_enabled` | Default `true` (CP-SAT optional stage) | **Default `false`; CP-SAT stage is NOT built** | User instruction. Heuristic + local search engine will run in Stage 2. |
| Password hashing | Argon2id | Pure-JS Argon2id via `@noble/hashes/argon2.js` (`argon2idAsync`, `m=19456, t=2, p=1, dkLen=32`) | User instruction: keep Argon2id algorithm; avoid native C++ build dependency issues. |
| Database | PostgreSQL | Uses `DATABASE_URL` and `TEST_DATABASE_URL` from Secrets; **no Cloud SQL or Firebase provisioned** | User instruction. |
| Background jobs | Queue | PostgreSQL-backed `jobs_queue` table in `001_initial_schema.sql` | Keeps architecture single-service on Node.js + PostgreSQL. |
| Runtime stack | Web app | React 19 + Vite + TypeScript + Express + PostgreSQL (`pg`) | Single full-stack codebase served on port `3000`. |

---

## Section 4.13 Duplicate Table Resolution (Resolved per User Instruction)

In `/docs/01_Specification_v1_3_text.md`, Section 4.13 lists duplicate rows where the lower block (lines 332–343) repeats entries from lines 322–327 and cites `30.11` instead of `30.13`. Per user decision, the fuller definition from each table's defining section was used:

| Duplicate in Section 4.13 | Line References | Resolution Used in `001_initial_schema.sql` |
| --- | --- | --- |
| `Routing step, Routing link` | Lines 323 & 333 | Used fuller definition from **Section 22.2** (`routing_steps`, `routing_links`). |
| `Job routing snapshot, Job BOM snapshot, Operation Link` | Lines 325 & 334–335 | Used fuller definition from **Section 22.6** (`job_routing_steps`, `job_routing_links`, `job_bom_lines`, `operation_links`). |
| `BOM line` | Lines 326 & 336 | Used fuller definition from **Section 24.1** (`bom_lines`). |
| `Calendar Exception` | Lines 327 & 340 | Used fuller definition from **Section 26.7** (`calendar_exceptions`). |
| `Department` | Lines 322 & 341 | Used fuller definition from **Section 27.1** (`departments`). |
| `Routing template` / `Routing Template` | Lines 323 & 343 | Used fuller definition from **Section 22.5** (`routing_templates`, routing rows with `owner_type = 'Template'`). |
| Cross-reference typo (`30.11` → `30.13`) | Lines 332–343 | Noted; Section 30.13 is the authoritative table reference section. |

---

## Specification Sections Status (1–31)

| Section | Title | Status | Primary Files |
| --- | --- | --- | --- |
| 1–3 | Scope, roles overview, glossary | Done (Stage 1) | `/src/shared/constants.ts` |
| 4 | Data model (4.1–4.13) | Done (SQL ready; pending DB execution) | `/src/server/db/migrations/001_initial_schema.sql`, `/src/server/db/migrate.ts` |
| 5 | Statuses & planning rules | Partial (enums & DB constraints created; engine in Stage 2–3) | `/src/shared/constants.ts`, `/src/server/db/migrations/001_initial_schema.sql` |
| 6 | Navigation, page frame & visual rules | Done | `/src/components/AppShell.tsx`, `/src/components/DataTable.tsx`, `/src/components/Drawer.tsx`, `/src/index.css` |
| 7–13 | Planning views, Orders, Workspace, Materials, Shop Floor, Finance | Not started | Planned Stages 3–6 |
| 14 | Masters, Settings & Audit Log (14.1–14.6) | Done | `/src/pages/MastersPages.tsx`, `/src/pages/CalendarsPage.tsx`, `/src/pages/AdminPages.tsx`, `/src/server/routes/masters.ts`, `/src/server/routes/admin.ts` |
| 15 | Alerts UI & logic | Partial (table + summary stub + top bar bell) | `/src/server/routes/admin.ts`, `/src/components/AppShell.tsx` |
| 16 | Security, Login, 9 Roles & RBAC (16.1–16.3) | Done | `/src/shared/rbac.ts`, `/src/server/auth/*`, `/src/pages/LoginPage.tsx` |
| 17.6–17.7 | Blank templates & Go-live Excel importer | Done | `/src/server/import/templates.ts`, `/src/server/import/importer.ts`, `/src/pages/ImportPage.tsx` |
| 18–19 | Alert codes, UI density, 5 MB/macro/rate limits, IST display | Done (Stage 1 rules) | `/src/index.css`, `/src/server/auth/middleware.ts`, `/src/server/import/importer.ts`, `/src/lib/api.ts` |
| 20–21 | KPIs, reports, cut-over operations | Not started | Planned Stage 7 |
| 22 | Routing network, templates, V1–V15, step crew | Partial (schema + editor + V1–V15 validator done; snapshots in Stage 3) | `/src/shared/validators.ts`, `/src/pages/MastersPages.tsx` |
| 23 | Splits | Done (engine R31/R32/D34/D35/D36/D74) | `/src/engine/suggestions.ts` |
| 24 | Stage-wise BOM (24.1 validator & editor) | Partial (schema + 24.1 editor + D31 yield propagation done; Store Issue UI in Stage 5) | `/src/shared/validators.ts`, `/src/engine/model.ts` |
| 25–26 | Batches, rope, constraint & buffers | Partial (DBR Passes 0–5, D41, D75 rope, R26 buffers, Calendar Exceptions done; UI in Stage 5) | `/src/engine/scheduler.ts`, `/src/engine/model.ts` |
| 27 | Departments & Saved Views | Partial (Departments done; Saved Views table created) | `/src/pages/MastersPages.tsx`, `/src/server/db/migrations/001_initial_schema.sql` |
| 28–30 | Shop floor, costing, extended order flows | Partial (schema tables created) | `/src/server/db/migrations/001_initial_schema.sql` |
| 31 | Scheduler engine | **Done (Stage 2 pure TS module; `solver_enabled = false`, CP-SAT not built)** | `/src/engine/*.ts` |

---

## Key Rules, Decisions & Acceptance Tests (Stage 1 Focus)

| ID | Description | Status | Notes |
| --- | --- | --- | --- |
| D23 | Machine `info_skill_id` information only | Done (schema & UI) | `/src/pages/MastersPages.tsx`, `001_initial_schema.sql` |
| D24 | `operator_mode` setting (`Pool` / `Named`) | Done (setting + pool headcounts) | `/src/shared/constants.ts`, `/src/pages/MastersPages.tsx` |
| D44, D75 | Rope / scheduling overrides | Not started | Stage 2 |
| D62 | Dense 13px / 28px table UI, OS light/dark theme | Done | `/src/index.css`, `/src/components/DataTable.tsx` |
| R1–R32 | Planning & scheduling engine rules | Not started | Stages 2–5 |
| T65 | Overnight Shift B working minutes (430) & Shift A (460) | Unit test passing (see `npm run test:stage1`) | `/src/shared/validators.ts`, `/tests/stage1.unit.test.ts` |
| T66 | Break outside shift / overlapping breaks exact messages | Unit test passing | `/src/shared/validators.ts`, `/tests/stage1.unit.test.ts` |
| T86 | Invalid Go-live import saves nothing (atomic rollback) | Unit test passing; DB test blocked until `TEST_DATABASE_URL` | `/src/server/import/importer.ts`, `/tests/stage1.unit.test.ts`, `/tests/stage1.db.test.ts` |
| T01–T64, T67–T85, T87–T90 | Stages 2–7 acceptance tests | Not started | Pending later stages |

---

## Stage 1 Audit & Test Verification (Latest Turn)

### Five Latest Requirements Status
1. **Live active user vs `envAdminConfigured: false`:** Explained (not deleted). `envAdminConfigured` is `true` only when `ADMIN_EMAIL` and `ADMIN_PASSWORD` (now min 10 chars per D9) are both set and valid in the running server process; `setup-status` hides `envAdminError` once `hasActiveUsers` is `true`. Because `DATABASE_URL` is injected only into the running server process and not into the command shell (`DATABASE_URL: false`, `TEST_DATABASE_URL: false`, `ADMIN_EMAIL: false`, `ADMIN_PASSWORD: false`), the agent cannot query `users` or `audit_logs` directly without adding an unsafe unauthenticated endpoint. No users were deleted. Read-only SQL provided to inspect `users` (`email`, `role`, `created_at`) and creation `source` (`first_run_setup` vs `env_bootstrap`) in `audit_logs`.
2. **Minimum password length of 10 (D9):** **Working.** Enforced `>= 10` characters everywhere: `hashPassword()`, `getEnvAdminBootstrapState()`, `ensureEnvAdminUser()` warning, `changePasswordSchema`, `createUserSchema`, `updateUserSchema`, `AppShell.tsx` change-password drawer, `LoginPage.tsx` instructions, `AdminPages.tsx` user form, `tests/stage1.unit.test.ts`, and `tests/stage1.db.test.ts`.
3. **GitHub Actions PostgreSQL 16 workflow:** **Working.** Added `/.github/workflows/stage1-ci.yml` using a throwaway `postgres:16` service (`ci_user` / `ci_throwaway_password`, no real secrets), creating separate `planner_app` and `planner_test` databases, running migrations, running `tests/stage1.unit.test.ts` + `tests/stage1.db.test.ts` with `REQUIRE_DB_TESTS: "1"` (and failing on either `# skipped != 0` or `# SKIP` suite lines), then running `npm run lint` and `npm run build`. Verified locally that `REQUIRE_DB_TESTS=1 npx tsx --test tests/stage1.db.test.ts` exits `1` when `TEST_DATABASE_URL` is unset.
4. **Completed Missing & Partial Stage 1 items:**
   - **Calendar Exceptions (Section 26.7):** **Working.** Added `GET`/`POST`/`PATCH`/`toggle-active` routes at `/api/masters/calendar-exceptions` (with `ck_cal_exc_one_target` validation, end > start check, `masters_plant` RBAC, audit logging) and a **Calendar exceptions** tab + create/edit/deactivate drawer in `src/pages/CalendarsPage.tsx`.
   - **All Edit & Deactivate drawers (`MastersPages.tsx`):** **Working.** Added Edit & Deactivate/Reactivate drawers and `show_inactive` support for Routing Templates (inline Edit button + metadata drawer while keeping row click → Routing Editor), Committed Loads, Downtime, Employees (with multi-skill add/remove rows), Skills, Pool Headcounts, and Expected Purchase Receipts, plus click-to-edit upsert drawer for Stock Balances.
   - **Audit Log user filter & filtered CSV export:** **Working.** Extracted `buildAuditFilterClause()` in `src/server/routes/admin.ts`, returned `users` list on `GET /api/audit`, applied identical `from`/`to`/`user_id`/`entity`/`action` filters to `GET /api/audit/export.csv` (recording active `filters` in the `Export` audit entry), and added the `user_id` dropdown and filtered export URL in `AuditPage`.
   - **Invite email delivery (Deferred — Pending User Approval):** No SMTP/email provider secrets or packages are configured. Schema keeps `invite_token_hash` and 3-day `invite_expires_at`, and `UsersPage` displays an inline deferral notice. No mock SMTP was built. User approval is requested before integrating a real email provider or keeping password-based onboarding only.
5. **Real Verification Results (Exact):**
   - **`tests/stage1.unit.test.ts`**: **23 passed, 0 failed, 0 skipped** (7 suites)
   - **`tests/stage1.db.test.ts`**: **0 passed, 0 failed, 1 suite skipped** (`TEST_DATABASE_URL` not injected into command shell)
   - **`REQUIRE_DB_TESTS=1 npx tsx --test tests/stage1.db.test.ts`**: Exited `1` as expected (refuses to skip)
   - **`compile_applet`**: Succeeded
   - **`lint_applet` (`tsc --noEmit`)**: Succeeded (0 errors)
   - **Live server (`restart_dev_server` + `curl`)**: `GET /api/health` → `200`, `GET /api/auth/setup-status` → `200`, `GET /` → `200`, `/docs/MASTER_PROMPT.md` → `404`, `/%64ocs/01_Specification_v1_3_text.md` → `404`, `/@fs/app/applet/docs/MASTER_PROMPT.md` → `404`, `POST /api/auth/setup-admin` → `404`, `GET /api/masters/calendar-exceptions` (unauthenticated) → `401`.

### Stage 1 Audit Summary (Working / Broken / Missing)

| Area | Item | Status | Notes |
| --- | --- | --- | --- |
| Security & Docs | Block `/docs` in dev/prod + `.dockerignore` + Vite `fs.deny` | **Working** | Verified HTTP 404 via tests and live `curl` |
| Auth | `ADMIN_EMAIL` / `ADMIN_PASSWORD` bootstrap only; no public setup | **Working** | `POST /api/auth/setup-admin` returns 404; no UI form |
| Auth | D9 min 10-char password across server, env Admin, and UI | **Working** | Unit-tested (`NineChar9` rejected, `ValidPassword9` accepted) |
| Auth | HttpOnly cookie + CSRF + Origin check + reload persistence (`GET /api/auth/me`) | **Working** | Live login round-trip against DB pending user credential check |
| Auth | 5-attempt lockout (15 min), Argon2id pure-JS hashing, 12h sliding expiry | **Working** | Hashing unit-tested; DB lockout runs in CI / when `TEST_DATABASE_URL` is exported |
| RBAC (16.1) | 9 fixed roles + server-side capability checks | **Working** | Unit-tested for all 9 roles |
| Audit Log (14.6) | Append-only DB trigger, Filters (`from`/`to`/`user_id`/`entity`/`action`), Diff drawer, Filtered server CSV export | **Working** | Same filter clause powers table and CSV export; logs `Export` with filters |
| Frame & UI (6, 19) | Collapsible nav, global search, scenario switcher stub, alert bell stub, dense tables, IST dates, OS light/dark | **Working** | Verified compile, lint, and render |
| Divisions, Departments, Customers, Items, Machines, Machine Groups (14.1) | List, Create, Edit, Deactivate/Reactivate, Show inactive | **Working** | All prefixed `/api/masters/*` |
| Shift Calendars & Exceptions (14.3, 26.7, T65, T66) | Weekly shifts (max 3/day), breaks (max 3/shift), `Paid` toggle, Holidays, Calendar Exceptions (Machine or Group, Extra time/Closed), Deactivate/Reactivate | **Working** | Both tabs + drawers wired; unauth GET returns 401 |
| Routing & BOM Editors (22, 24.1, V1–V15) | Steps, links, crew, V1–V15 validation, Template vs Item capability, stage-wise BOM | **Working** | Unit-tested V1–V15 & BOM rules |
| Routing Templates, Committed Loads, Downtime, Employees (multi-skill), Skills, Pool Headcounts, Stock, Expected POs | List, Create, Edit, Deactivate/Reactivate (upsert on Stock), Show inactive | **Working** | All edit/deactivate drawers added in `MastersPages.tsx` |
| Settings (14.5) | All settings loaded/saved, `solver_enabled` default `false` | **Working** | Override preserved |
| Users & Roles (14.4) | List, Create, Edit, Deactivate/Reactivate, Employee link check for Operator/Supervisor | **Partial (Invite Email Deferred)** | Invite token hash stored; email sending deferred pending user approval of provider/SMTP |
| Templates & Import (17.6, 17.7, T86) | 9 blank `.xlsx` templates + `Column_Guide`, macro scan, dry-run validation report | **Working** | DB atomic commit/rollback test runs in CI / when `TEST_DATABASE_URL` is exported |
| CI & DB Integration Tests | `.github/workflows/stage1-ci.yml` + `tests/stage1.db.test.ts` | **CI Ready / Shell Skipped** | `TEST_DATABASE_URL` is not injected into command shell; CI fails if any test/suite skips |

### Stage 1 Deferrals & Remaining Blockers
- **Invite Email Delivery (Accepted Deferral):** Deferred by user approval until an email provider is chosen.
- **Stage 1 Accepted:** GitHub Actions CI passed.

---

## Stage 2 — Pure TypeScript Scheduler Engine

### Modules (`/src/engine/`, zero DB/UI/`/docs` imports)
- `/src/engine/types.ts` — Clean input/output types for dynamic calendars, shifts, breaks, holidays, downtime, exceptions, skills/pools, machines, routing/links/crew, BOM, stock/POs, committed load, orders, settings, Plan Run, suggestions, DBR, local search, and validation.
- `/src/engine/calendar.ts` — `MachineCalendar` with dynamic shifts, up to 3 breaks, overnight shifts, holidays, downtime, `Extra time`/`Closed` calendar exceptions (26.7), `constraintRunsThroughBreaks` (R21d), `advance`, `retreat`, `nextWork`, `workingMinutes`, `dayBack` (D37), `dayForward` (D39), `validateShiftBreaks` (T66), and `formatMinute` (floor truncation matching Python `strftime`).
- `/src/engine/pools.ts` — Dynamic `SkillPools` deriving shift boundaries and headcounts strictly from input shift definitions and skills (D24/D25/D26).
- `/src/engine/model.ts` — `topoSort`, `buildJobs` (full-precision D31 yield chain), `computeGroupLoad` (D21/D49), `computeWaitingPenalty` (D42), `computeBufferZones` (R26), canonical SHA-256 `computeInputHash`, and `buildPlanRun` (D43).
- `/src/engine/scheduler.ts` — `plan()` (FS, SS, FF, OVERLAP `After units`/`After percent`/`End of each shift`, SS_FF R1f/D28, `release_set_qty` D29, chained overlap packing D30, setup family D32/D33, optional campaign window D38, whole-block crew D26), `summarize()`, `validatePlan()` (R1a–R1f, R2–R4, R6, R7, R9, R10), `computeObjective()` (R16), `ropeGates()` / `ropePlan()` (D75), `planWithDbr()` (Passes 0–5, Pass 2 reverse drum order D41, R24 throughput priority, assembly buffer, max 3 feedback iterations), and deterministic `runLocalSearch()` (swap, insert, and machine re-assignment moves; never worse than heuristic).
- `/src/engine/suggestions.ts` — `suggestSplits()` (R31/D34/D35), `suggestMaterialSplits()` (R32/D36), and `visibleSplitSuggestions()` (D74, recomputing `atRisk` from input settings).
- `/src/engine/index.ts` — Public barrel export.
- **Test-only dataset loader:** `/tests/helpers/loadTestDataset.ts` loads `/docs/05_Production_Planner_Test_Dataset.xlsx` via `exceljs` and feeds `baseDate`, shifts, breaks, holidays, and downtime explicitly as inputs. Never imported from `src/`.

### Verification Results
- **`tests/stage2.engine.test.ts`**: **38 passed, 0 failed, 0 skipped** (all 28 Class A tests ported verbatim from `08_planner_tests.py` preserving names and expected values, plus `TRACE` completeness for T01–T90, 6 Stage 2 engine completion tests, and 5 Stage 2 audit verification tests for full-JSON determinism and non-dataset rule proofs).
- **`tests/stage1.unit.test.ts`**: **23 passed, 0 failed, 0 skipped**.
- **Combined local run:** **61 passed, 0 failed, 0 skipped** across 12 suites.
- **`compile_applet` (`vite build`) & `lint_applet` (`tsc --noEmit`)**: Both succeeded with 0 errors.
- **CI workflow (`.github/workflows/stage1-ci.yml`)**: Runs `tests/stage1.unit.test.ts tests/stage1.db.test.ts tests/stage2.engine.test.ts` with `REQUIRE_DB_TESTS: "1"` and fails if `# skipped != 0` or `# SKIP` appears.
- **`package.json`**: Added `"test:stage2": "tsx --test tests/stage2.engine.test.ts"`.

### Comparison with `/docs/03_Test_Findings_and_Prototype_Results.xlsx` (Re-verified After Audit Fixes)
- **Schedule (all 39 rows):** **0 differences** (machine, start, end, stretched machine minutes).
- **Order results (all 8 lines):** **0 differences** (planned finish, late days).
- **Machine load (all 17 machines):** **0 differences** (`LSR-01` 20270 min avail / 4132 min booked, `PB-01` 11350 min avail, etc.; note file 05 `Group_Load` sheet does not subtract downtime, whereas both file 03 `Machine load` and our engine do).
- **Split suggestions (D34/D74):** **0 differences** (12 total, 2 `shownInWorkspace`).
- **Material splits (D36):** **0 differences** (2 material splits).
- **Powder coat PC-01 sequence (D32/T74):** **0 differences** (setups `[30, 30, 30, 0, 0]`).
- **Scenarios:** Base (`Mon 28-Dec 11:27`), `DUE_DATE` (`Mon 28-Dec 11:27`), OEE off (`Thu 24-Dec 10:18`), Sets=50 (`SMC-CT-100C|30` → op 40 end `Thu 24-Dec 14:37`) — **0 differences** (`formatMinute` uses `Math.floor` to match Python `strftime`).
- **Waiting penalty (D42):** `0.0 h / 0` on `BENDING` — **0 differences**.
- **Validation issues on base run:** `0`.

### Stage 2 Audit Fixes Applied
- `src/engine/types.ts`, `src/engine/index.ts`, `src/engine/model.ts`, `src/engine/scheduler.ts`:
  - **R4:** Filter & validate `machine.status === 'Available'` via pure per-call `statusMap`.
  - **R5:** Validate `m.group === step.group` and `step.eligibleMachines.includes(machineId)` in `validatePlan()`.
  - **R9/R10:** Support `options.fixedOps` (`frozen` / `running` / `paused` / `completed` / `locked`) pinned onto machines & crew pools before scheduling and validated.
  - **R12:** Apply `leadTimeBufferMin` to effective finish in `summarize()`.
  - **R14:** Full 5-level sort (`orderPriority`, `dueDay`, customer `priority` A/B/C, `confirmedAtMin`, `orderLine`) when `orderPriority` is supplied; prototype 3-level fallback when omitted.
  - **R16:** Count `machineChanges` as consecutive operations of one batch in the same machine group switching machines.
  - **R18:** Enforce `options.nowMin` floor on unfixed ops and validate.
  - **R24:** Honour all 3 `constraintPriorityRule` values (`'Due date'`, `'Customer priority'`, `'Throughput per constraint hour'`) in `planWithDbr()` Pass 1 when load `>= 100%`.
  - **R1d:** Use `Qout = Qin * yieldPct` for `OVERLAP After percent` and validate `End of each shift` `minEnd` symmetrically.
  - **Finite horizon overflow fix (caught by non-dataset overloaded test):** Added `Number.isFinite` guards in `SkillPools.check()`, `summarize()`, and `ropeGates()` (clamping `finDay` to `horizonDays`) to prevent infinite loops when demand exceeds `horizonDays`.
  - **Run labels:** Tagged `planRun.label` as `'dbr'` in `planWithDbr()` and `'local_search'` in `runLocalSearch()`.

### Stage 2 Audit — Rule Status Summary (R1a–R32)
- **Working in `src/engine/`:** `R1a`, `R1b`, `R1c`, `R1d`, `R1e`, `R1f`, `R2`, `R3`, `R4`, `R5`, `R6`, `R7` (Pool mode), `R8` (engine `matReady`), `R9`, `R10`, `R11`, `R12`, `R13` (calendar-min approx matching prototype), `R14`, `R16`, `R18`, `R19`, `R20`, `R21a/b/c/d`, `R22`, `R23`, `R24`, `R25`, `R26`, `R31`, `R32`.
- **Stage 2 Carry-overs Completed:**
  - **`R21b`:** Operators holding the constraint group's skill are now assigned to constraint operations before non-constraint operations in `planWithDbr()` via `protectConstraintCrewGroup` (pre-schedules constraint ops, pins them as `r21bFixed`, preserves `effectiveFixedOps` across feedback iterations, and falls back cleanly on conflict). Proven by `R21b: assigns operators holding the constraint skill to constraint operations first` in `tests/stage2.engine.test.ts`.
  - **Section 24.8 (`suggestMaterialSplits`):** Re-read Section 24.8 directly; it already requires **both** parts (`goodFinal` and `rest`) to meet `min_split_lot_qty` (25) and `min_batch_qty` (`R15`). Updated `suggestMaterialSplits()` to accept optional `minBatchQtyByProduct` and enforce `Math.max(minLot, minBatch)` on both parts. Removed the previous false conflict note.
- **Partial / Missing Rules (with Target Stage):**
  - `R7` Named mode (individual shifts/leave/min_skill_level): **Stage 5**.
  - `R8` full time-phased `needed_by` table/queue UI: **Stage 5**.
  - `R13` (not-late + buffer window / short material / understaffed / Red buffer zone): **Working in Stage 4** (`computeBatchAtRiskR13` in `/src/engine/model.ts`, used by `recalculateLiveSchedule`).
  - `R15` (minimum batch qty): **Working in Stage 3** (`validateBatches`, single-batch exemption; also enforced in Stage 4 `POST /batches/:batchId/split`).
  - `R17` (live predicted-status rollup across moves/locks/downtime/assignments/saves/progress): **Working in Stage 4** (`buildR17Summary` in `/src/engine/model.ts` + `recalculateLiveSchedule` in `/src/server/planning/service.ts`); full despatch/close triggers complete in **Stage 6**.
  - `R27–R30` (Planning Workspace available filter, Why-here templates, proposal expiry & concurrent edit skip, undo last save): **Working in Stage 4**.
  - `CP-SAT`: **Not built** (`solver_enabled = false` override).

### Spec / Test Discrepancies Flagged (No Expected Values Changed)
- **T03 (`08_planner_tests.py`):** Expected value is **Tuesday 10:00** (120 min Mon + 120 min Tue = 240 min), whereas spec v1.3 prose had a typo saying `09:00`. Kept `08_planner_tests.py` expected value `Tuesday 10:00`.
- **Section 24.8:** Confirmed aligned with `R32` and `T78` — no discrepancy exists (both parts must meet `min_split_lot_qty` and `min_batch_qty`).

---

## Stage 3 — Orders and Planning Documents

### Modules & Changes
- **Migration (zero seed data):** `/src/server/db/migrations/002_stage3_orders.sql` — adds `order_number_counters`, `orders` hold/earliest columns + `'Ready to despatch'` status, `order_lines` pending-since/material-shortage-expected columns, and `material_requirements.supply`, `from_step_code`, `'From step'` status.
- **Pure domain logic:** `/src/shared/orders.ts` — `canTransitionOrderStatus`, `validateHoldRequest` (`T52`), `derivePlanState`, `formatHoldChipText`, `generateBatches` & `validateBatches` (`T35`, `R15`), `computeQuantityFlow` (`24.2`/`D31`), `computeMaterialRequirementQty` (`24.3`), `validateOrderImportRow` (`10.3`), `formatOrderNumber`.
- **Server service & routes:**
  - `/src/server/orders/service.ts` — atomic order numbering (never reused after Draft delete), routing/BOM ownership resolution (`Regular` vs `Custom`), `syncOrderLineArtifacts` (jobs, batches, snapshots, unstarted ops/links, material requirements), `clearAutoRoutePendingIfValid` / `clearAutoBomPendingIfValid` (`T47`), `confirmOrderTx` (`T46`), `releaseOrderTx` (`T48`/`T61`), `holdOrderTx` / `updateHoldTx` / `resumeOrderTx` / `cancelOrderTx` (`T49`/`T52`), `runHoldAutoExpiryJob` (`A21`/`T50`), `runHoldEndingSoonAlertJob` (`A22`/`T51`), `checkEarliestDateForOrder` (dry run via Stage 2 engine, never saves), `saveOrderBatchesTx`.
  - `/src/server/routes/orders.ts` — path-scoped `/orders` & `/order-lines` middleware (`requireAuth`, `requireCsrf`), full RBAC (`Section 16.1`), audit logging, order CRUD, lifecycle endpoints, bulk actions (`T62`), batch plan endpoints, copy routing/BOM endpoints (with `orderNo` ownership check), flags endpoints with exact auto-flag refusal messages, and Excel order import (`template.xlsx`, `check` with 5 MB + macro scan, `commit`, `errors.xlsx`).
  - `/src/server/routes/masters.ts` — enforces `custom_routing_bom` for `OrderLine` routings/BOMs, blocks edits once production started, and fires `T47` auto-flag clearing hooks on save.
  - `/server.ts` — schedules `runHoldAutoExpiryJob` & `runHoldEndingSoonAlertJob` safely every 15 minutes when `DATABASE_URL` is configured.
- **UI screens:**
  - `/src/pages/OrdersPage.tsx` (`/orders/list`), `/src/pages/OrderFormPage.tsx` (`/orders/new`, `/orders/:orderNo/edit`), `/src/components/OrderModals.tsx` (`BomEditorDrawer`, `PlanBatchesModal`, `HoldOrderModal`, `FlagsDrawer`, `OrderImportModal`).
  - Reuses `RoutingEditorDrawer` from `/src/pages/MastersPages.tsx` (updated to check `custom_routing_bom` when `ownerType === 'OrderLine'`).
  - Wired into `/src/App.tsx` and `/src/components/AppShell.tsx` (Orders nav item, global search link for orders, footer label `Stage 3 · Orders`).
- **Scope boundaries kept:** No seed data; Despatch belongs to **Stage 6**; Planning Workspace (`/planning`) belongs to **Stage 4**.

### Stage 3 Audit Fixes Applied
- **`/src/shared/orders.ts`:** Added `validatePendingExpectedDate` (Section 30.4.3), `checkOrderEditableFields` (Section 10.2), `computeBomInfoWarnings` (Section 24.1), and `deriveOrderHealth` (Section 10.1).
- **`/src/server/orders/service.ts`:** Synced `jobs.status` on Hold (`'On hold'`), Resume (`'Released'` or `'Planned'`), and Cancel (`'Cancelled'`) per Section 5.2; updated `saveOrderBatchesTx` to set `order_lines.due_date` and `jobs.due_date` to the latest batch due date per Section 25.2.
- **`/src/server/routes/masters.ts`:** Enriched `GET /items` with `routing_step_count`, `routing_est_hours`, and `bom_line_count` for unsaved New Order lines.
- **`/src/server/routes/orders.ts`:** Added `Export` audit entry on `POST /orders/import/errors.xlsx`; added `POST /orders/export.csv` (`order_view` + audit entry); enriched `GET /orders` with `confirmed_at`, `predicted_finish`, `days_to_due`, `health`, `default_hold_keeps_slots`, multi-select `status`, `customer_id`, `priority`, `health`, `order_from`/`order_to`, `due_from`/`due_to` filters and default Health + due-date sort; enriched `GET /orders/:orderNo` with `default_hold_keeps_slots` and per-line routing summaries; enforced `checkOrderEditableFields` in `PATCH /orders/:orderNo` (422 `field_locked`); soft-cleared `OrderLine` routing/BOM on `order_type` change in `Draft` (Section 22.1); returned `line_due_date` from batch save; validated `expected_date >= IST today` on pending flags; added `409 confirm_remove_ops` flow when marking Route pending on unstarted scheduled/ready ops; fixed manual vs auto material shortage clear guard (`!line.material_shortage_manual && autoShortCount > 0`).
- **`/src/components/OrderModals.tsx`:** `BomEditorDrawer` (read-only `Unit`, `Check BOM`, `Standard material cost for 1 finished unit: ₹N`, `Add from item BOM` picker); `PlanBatchesModal` (`Total N of M` footer); `HoldOrderModal` (`Until I resume` / `Until a date`, `defaultKeepSlots`, bulk override, exact toasts); `FlagsDrawer` (Mark pending dialog, exact toasts & disabled auto-flag tooltips, inline `confirm_remove_ops`, `Define BOM` / `Define routing` links); `OrderImportModal` (`Back` button on preview, `'Created N orders.'` toast).
- **`/src/pages/OrdersPage.tsx`:** Added `Division`, `Order Date`, `Confirmed`, `Predicted Finish`, `Days to Due`, `Health` columns; multi-select `Status`, `Customer`, `Division`, `Priority`, `Health`, `Order from/to`, `Due from/to` filters; `Export CSV`, bulk `Hold selected` & `Export selected`, `'Resume order <no>?'` confirm dialog, and per-order bulk result panel.
- **`/src/pages/OrderFormPage.tsx`:** Enforced Section 10.2 status-based field lock; default `Division` from first item; read-only `Unit` column & routing/BOM summary under every item; per-line `Check earliest date` dialog (`Use this date` / `Close`); bottom `Cancel` button with dirty confirm & `'Draft saved.'` toast; Regular/Custom change confirm dialog; Custom `Start from` radio dialog (`Item standard`, `Routing template`, `Blank`); post-Release routing replace confirm; `'Standard (N steps)'` / `'Custom (N steps)'` / `'Not defined'` labels; `Resume order <no>?'` confirm dialog; wired `FlagsDrawer` and `BomEditorDrawer` props.

### Stage 3 Known Missing / Deferred Items
- **`RoutingEditorDrawer` (`src/pages/MastersPages.tsx`, Section 22.4 extras):** `Duplicate step`, `Move up` / `Move down`, `Auto-link in order`, `Use template`, `Save as template` inside drawer, visual graph preview, delete-step confirm dialog (`'Delete step <code> and its N links?'`), and summary lines (`'Total standard minutes for 1 unit: N'`, `'Longest chain: N steps'`).
- **Routing templates seed data (Section 22.5):** The 3 sample templates are intentionally omitted per the strict zero-seed-data requirement.
- **Later-stage modules:** Planning Workspace (`/planning`) → **Stage 4**; Material Check / Store Issue Queue / Purchase Follow-up (24.4–24.6) → **Stage 5**; Despatch (10.5–10.6) → **Stage 6**.

### Stage 3 Tests & Exact Counts (Post-Audit)
- **Combined local run (`stage1.unit`, `stage2.engine`, `stage3.orders`):** **76 passed, 0 failed, 0 individual tests skipped** across 14 suites (`tests/stage1.unit.test.ts`: 23; `tests/stage2.engine.test.ts`: 39; `tests/stage3.orders.test.ts`: 14 pure unit/engine tests).
- **Database integration suite (`tests/stage3.orders.test.ts`, 6 tests: numbering, `T46`/`T47`, `T48`/`T61`, `T49`/`T50`/`T51`, `T62`, `5.2 & 25.2` job status & latest batch due date sync):** **1 suite skipped locally** because `TEST_DATABASE_URL` is not injected in the command shell (likewise `tests/stage1.db.test.ts`); enforced in GitHub Actions with `REQUIRE_DB_TESTS: "1"` and zero-skip check.
- **Build & type check:** `compile_applet` (`vite build`) succeeded; `lint_applet` (`tsc --noEmit`) succeeded with 0 errors.
- **Deferred Class E tests:** None among `T27–T29`, `T35`, `T46–T52`, `T61–T62` — all implemented and covered in Stage 3.
- **Earlier tests note:** `.git` is not present in this container, so no `git diff` against prior commits could be executed; Stage 1 & 2 test files were not edited during Stage 3.
- **CI (`.github/workflows/stage1-ci.yml`):** Runs `tests/stage1.unit.test.ts tests/stage1.db.test.ts tests/stage2.engine.test.ts tests/stage3.orders.test.ts tests/stage4.planning.test.ts` with `--test-concurrency=1`, `REQUIRE_DB_TESTS: "1"`, and fails if any test or suite skips.

---

## Stage 4 — Planning Screens & Section 22.4 Completions

### Section 22.4 Routing Editor Extras (Zero Sample Templates)
- `/src/shared/routingGraph.ts` — pure helpers: `nextStepCode`, `duplicateStepAt`, `moveStepInList`, `autoLinkStepsInOrder`, `countTouchingLinks`, `formatDeleteStepConfirm` (`'Delete step <code> and its N links?'`), `computeRoutingSummary`, `computeRoutingLayout`.
- `/src/components/RoutingGraphPreview.tsx` — reusable read-only SVG DAG preview (depth columns, parallel stacking, link labels, optional Constraint badge, click-to-select).
- `/src/server/routes/masters.ts` — `POST /routing-templates/from-routing` (`masters_templates` RBAC, V1–V15 validation, audit log).
- `/src/pages/MastersPages.tsx` — `RoutingEditorDrawer` updated with split layout + graph preview, `Duplicate step`, `Move up` / `Move down`, `Auto-link in order`, `Use template`, `Save as template`, delete-step confirmation, dirty cancel confirm, `'Routing is valid.'`, and summary lines.

### Stage 4 Modules & Screens (Zero Seed Data)
- **Migration:** `/src/server/db/migrations/003_stage4_planning.sql` — adds scenario publish metadata, `proposals`, `proposal_items`, `planning_saves`, and 5k-operation schedule indexes.
- **Engine rules completed:** `computeBatchAtRiskR13` & `buildR17Summary` in `/src/engine/model.ts` (exported from `/src/engine/index.ts`).
- **Shared pure helpers:** `/src/shared/planning.ts` — exact Section 7.5 `MOVE_MESSAGES`, `snapToMinutes`, `computeShiftTargets` (`T41`), `isOpAvailableForMachine` (`R27`/`T53`), `formatWhyHere` (`30.8`), `sequenceMachineCandidates` (`T54`), `loadZone`, `statusColorHex`.
- **Backend & queue:**
  - `/src/server/planning/service.ts` — dynamic DB calendar builder (zero hardcoding), `recalculateLiveSchedule` (`R17`), shared `validateAndMoveOperationTx` (`R1–R5`, `R7–R9` Supervisor override, `R18`, `T17` optimistic concurrency, `Schedule` audit), `executeAutoPlanComputation` (`planWithDbr` + `runLocalSearch`, `plan_runs` record, fallback `G1`), `generateProposalInDb`, `saveProposalTx` (`410` expiry / `T58` skip), `undoPlanningSaveTx` (`T55` 30-min), scenarios (`create`/`compare`/`publish`).
  - `/src/server/planning/queue.ts` — PostgreSQL `jobs_queue` worker (duplicate active job guard, `'Planning... N seconds'` progress, cancel).
  - `/src/server/routes/planning.ts` — mounted in `/src/server/app.ts`; covers Schedule Board, Day plan, Shift plan, Machine View & downtime CRUD, Operation drawer/move/lock/bulk-lock/unschedule/assignments, Auto-plan jobs, Scenarios, Saved Views (max 10/user), Order View/priority/expedite/close/progress/auto-assign-operators, batch split/merge, and Planning Workspace endpoints/proposals/saves.
- **UI Components & Pages:**
  - `/src/components/VirtualGantt.tsx` — row + horizontal time-range virtualised Gantt (32 px rows per `T85`), drag-and-drop snapped to `snap_minutes`, no resize handle, hatched downtime, Now/Due lines, ghost proposal bars, optional dependency arrows.
  - `/src/components/OperationDrawer.tsx`, `/src/components/AutoPlanModal.tsx`.
  - `/src/pages/MachineViewPage.tsx` (`/machines`, `/machines/:machineCode`), `/src/pages/OrderViewPage.tsx` (`/orders/:orderNo`, `?tab=...`, `RoutingGraphPreview`), `/src/pages/ScheduleBoardPage.tsx` (`/schedule`: Gantt 4 groupings, Day plan, Shift plan, scenarios, saved views, undo/redo), `/src/pages/PlanningWorkspacePage.tsx` (`/planning`: Machine by machine, Order-wise, Division-wise, 3 pools, machine queue marks, proposals, undo last save, filter presets).
  - Wired routes, nav links, search targets, footer (`Stage 4 · Planning`), and keyboard shortcuts (`G M`, `G O`, `G S`, `G P`) in `/src/App.tsx` and `/src/components/AppShell.tsx`.

### Stage 4 Tests & Exact Counts
- **`tests/stage4.planning.test.ts`**: 17 pure unit/windowing/schema/contract-guard tests passing (`Section 22.4` helpers, `R13`, `R17`, `MOVE_MESSAGES`, `T41`, `T53`, `T54`, `snapToMinutes`, `loadZone`, `T85` 5,000-op virtualisation windowing, SQL schema guard, API contract regression guard) + DB integration & 5,000-op generated-data perf test (`rolled-back tx`, skipped locally without `TEST_DATABASE_URL`, mandatory in CI via `REQUIRE_DB_TESTS=1`).
- **`tests/api.smoke.db.test.ts`**: Stages 1–4 full API smoke & end-to-end DB test (mandatory in CI via `REQUIRE_DB_TESTS=1`, skipped locally without `TEST_DATABASE_URL`). Generates isolated data directly in `TEST_DATABASE_URL` (zero seed data), checks auth (`401`) & role permissions (`403` Operator / `200` Store on `day-plan`), calls every Stages 1–4 API route failing on any `>= 500` or SQL `server_error`, tests Auto-plan end-to-end through `jobs_queue`, tests valid and invalid drag-and-drop moves (`R5`, `R2`, `R18`, `R3` + `Schedule` audit row), tests all schedule views (`Gantt`, `Day plan`, `Shift plan`, `Machine View`, `Order View`, `Planning Workspace`), and tests proposals/save/undo/cancel.
- **CI workflow (`.github/workflows/stage1-ci.yml`):** Updated to run `tests/stage1.unit.test.ts tests/stage1.db.test.ts tests/stage2.engine.test.ts tests/stage3.orders.test.ts tests/stage4.planning.test.ts tests/api.smoke.db.test.ts` with `REQUIRE_DB_TESTS: "1"` and fail on any `# skipped != 0` or `# SKIP`.
- **Stage 4 Audit Fixes Applied:**
  - `src/server/planning/queue.ts` + `src/components/AutoPlanModal.tsx` + `src/pages/PlanningWorkspacePage.tsx`: fixed live-breaking `job_id` vs `id` mismatch on `POST /api/auto-plan` & `POST /api/planning/proposals` and aligned `progress_label`/`elapsed_seconds`/`note`/`toast` fields.
  - `src/server/planning/service.ts`: exposed `holidays` from `buildMachineCalendarMap` into `buildEngineInputForScenario`; returned `note`, `late_orders`, `on_time_pct`, `setup_minutes`, `unscheduled` from `executeAutoPlanComputation`; computed real `utilisation_pct` & `load_by_group` in `generateProposalInDb`; raised `A08` alert on forced proposal save (`R29`); enforced owner/Admin check and post-save modification check (`422 'This save can no longer be undone.'`) in `undoPlanningSaveTx`.
  - `src/server/routes/planning.ts`: fixed `GET /schedule/day-plan` RBAC to `day_plan` (Store access per 16.1); added `requireCapability` on `GET /jobs/:id` & `GET/POST/DELETE /saved-views`; added `writeAuditLog` on `POST /jobs/:id/cancel` & `POST/DELETE /saved-views`; enforced creator/Admin ownership on `GET/PATCH /planning/proposals/:id`; added `GET /planning/session`; validated R7 (skill match, `leaves`, overlap) in `POST /operations/:id/assignments`; computed real `load_pct`, `booked_h`, `free_h`, `next_free_slot`, `downtime_h` in `GET /planning/machines/queue` & `GET /planning/machines/:machineId/available`.
- **Scope boundary:** Stage 6 (Shop floor My Tasks EN/HI/BN, Despatch, Costing) is **NOT started**.

---

## Stage 5 — Materials, People & Constraint Control (+ Pre-Stage-5 Fixes & Carry-overs)

### Pre-Stage-5 Fixes & Carry-overs
- **(a) Successor link validation (`R1a–R1f`):** Added exact specification templates (`MOVE_MESSAGES`) and `checkSuccessorLinkViolations()` in `/src/shared/planning.ts`; enforced hard successor checks in `validateAndMoveOperationTx` (`/src/server/planning/service.ts`); covered every link type in `/tests/stage5.control.test.ts` and `R1a` HTTP `409` in `/tests/api.smoke.db.test.ts`.
- **(b) No overlapping queries on a single `pg` client:** Replaced `Promise.all` on single `pg` clients in `buildMachineCalendarMap`, `buildEngineInputForScenario`, and `compareScenarioWithLive` (`/src/server/planning/service.ts`) with sequential awaits; added a serial mock-client overlap detector in `/tests/stage5.control.test.ts` covering all 6 Stage 4/5 shared DB helpers.
- **(c) Planning Workspace options:** Exposed `Respect material` and `Plan backward from due date` options in `/src/pages/PlanningWorkspacePage.tsx` and wired them through `/src/server/planning/service.ts` and `/src/server/routes/planning.ts`.
- **(d) Shared API types:** Added `/src/shared/apiTypes.ts` with shared request/response interfaces.
- **(e) Client → server route coverage test:** Added a contract test in `/tests/stage5.control.test.ts` that scans client `apiFetch`, `fetch`, and `href="/api/..."` calls against the Express router stack.

### Stage 5 Modules & Screens (Zero Seed Data)
- **Migration:** `/src/server/db/migrations/005_stage5_materials_people_constraint.sql` — adds `purchase_request_counters`, `purchase_requests`, `ck_material_issues_qty_nonzero` (`qty <> 0`), traceability columns on `material_issues`, `alerts.entity_key` + `ux_alerts_active_type_entity`, `alert_snoozes`, and supporting indexes. Zero seed data.
- **Pure domain logic:** `/src/shared/stage5.ts` — time-phased material calculation (`R8`), Named mode crew assignment validation (`R7`), crew load waiting share (`T70`), campaign setup rules (`25.4`/`R22`), constraint & buffer zone helpers (`26.2`/`26.6`), and exact Section 18.1 alert templates.
- **Backend & routes:** `/src/server/stage5/service.ts`, `/src/server/routes/materials.ts`, `/src/server/routes/people.ts`, `/src/server/routes/constraint.ts` (covering `/constraint/*`, `/campaigns/*`, `/alerts/*`), mounted in `/src/server/app.ts` with RBAC, audit logging, and exact validation messages. Updated `GET /orders/:orderNo/view` in `/src/server/routes/planning.ts` to join `batches`.
- **UI screens:** `/src/pages/MaterialsPage.tsx` (`/materials`), `/src/pages/PeoplePage.tsx` (`/people`), `/src/pages/ConstraintPage.tsx` (`/constraint`), `/src/pages/CampaignsPage.tsx` (`/campaigns`), `/src/components/AlertsDrawer.tsx` (bell icon in top bar), `Group by stage` toggle on `/src/pages/OrderViewPage.tsx`, routes in `/src/App.tsx`, nav links & `G C` shortcut in `/src/components/AppShell.tsx`.
- **Tests & CI:** Added `/tests/stage5.control.test.ts` (R1a–R1f, single-client overlap guard, route coverage, Class E `T70`/`T72`/`T73`/`T81`, pure `R8`/`R7`/campaigns/constraint/buffers/alerts, and conditional DB suite); updated `/tests/helpers/cleanTestDb.ts`, `/tests/api.smoke.db.test.ts` (Stage 5 routes, RBAC, R1a successor move), and `/.github/workflows/stage1-ci.yml`.

### Real Bugs Caught & Fixed During Verification
- **`src/server/stage5/service.ts`:** Replaced non-existent `pl.effective_from` with `pl.valid_from DESC NULLS LAST` (matches `001_initial_schema.sql`).
- **`src/shared/stage5.ts`:** Fixed `validateNamedAssignmentR7` overlap guard (`!(params.ignoreOperationId && b.operation_id === params.ignoreOperationId)` — previously `undefined !== undefined` evaluated to `false` and skipped overlap checks when `ignoreOperationId` was omitted).
- **`src/pages/PeoplePage.tsx` & `src/pages/ConstraintPage.tsx`:** Fixed 6 dropdown fetches missing the `/masters` prefix (`/api/masters/divisions`, `/skills`, `/employees`, `/calendars`, `/machines`, `/machine-groups`), caught by the new route-coverage test.
- **`src/engine/scheduler.ts`:** Fixed `planWithDbr()` so when `cm.retreat(firstCOp.start, cbMin)` falls before horizon start (`-Infinity` or `< 0`), the job is marked `bufferPenetrated` instead of being skipped by `!Number.isFinite(tgtEnd)` (caught by `T81`).

### Exact Verification Results (Local)
- **Full test command (`npx tsx --test --test-concurrency=1` across all 7 test files):** **110 passed, 0 failed, 0 individual tests skipped** across 29 suites.
  - **Important:** The PostgreSQL integration suites (`stage1.db.test.ts`, `stage3.orders.test.ts` DB suite, `stage4.planning.test.ts` DB suite, `stage5.control.test.ts` DB suite, and `api.smoke.db.test.ts`) were **SKIPPED locally** because `TEST_DATABASE_URL` is not configured in this container. Full DB execution with zero skips is enforced in GitHub Actions (`REQUIRE_DB_TESTS: "1"`).
- **`compile_applet` (`vite build`) & `lint_applet` (`tsc --noEmit`):** Both succeeded with 0 errors after the final test cast fix.
- **Stage 6:** Accepted into implementation below; Stage 7 NOT started.

---

## Stage 6 — Shop Floor & Money

### Modules & Screens (Zero Seed Data)
- **Migration:** `/src/server/db/migrations/006_stage6_floor_money.sql` — adds `despatches.version`, `despatch_number_counters` (`DSP-YYYY-NNNN`), `progress_logs.pause_reason` / `batch_id`, `floor_problem_reports` (`A15` + breakdown link), and `capital_daily` daily snapshot table.
- **Single Source of Truth Math & i18n:**
  - `/src/shared/metrics.ts` — shared pure Section 13 (`computeOrderOtd` `T21`, `aggregateOtdMetrics` & `computeOpenOrderAgeing` `T22`, `computeOrderCapitalBlocked` `T23`, `computePortfolioCapitalBlocked` `T24`, `computeOnTimeDelivery` `T25`, `computeMachineOee` & `getOeeHintIfDiffers` `T26`), Section 26.9 (`computeConstraintBatchThroughput`), and Section 10.6 (`deriveDespatchStatuses` `T40`).
  - `/src/shared/floorI18n.ts` — `en`/`hi`/`bn` dictionaries (`T84`), key-level English fallback, API error code translation (`F.16`).
- **Backend & PDF/Routes:**
  - `/src/server/pdf.ts` — pure TypeScript PDF 1.4 generator for portrait Shift Plans, landscape Day Plans, and filtered Metrics reports.
  - `/src/server/stage6/service.ts` — operator execution (`start`, `pause`, `resume`, `progress`, partial vs full `complete` `T14`, `problem` raising `A15` + optional Breakdown downtime), despatch create/edit/delete w/ `If-Match` optimistic locking and mandatory Admin reason (`T15`), daily capital snapshot & `recompute-history` worker job, Dashboard (`13.1`) & Metrics (`13.2`–`13.6`, `26.9`).
  - `/src/server/routes/floor.ts`, `/src/server/routes/despatches.ts`, `/src/server/routes/metrics.ts` (mounted in `/src/server/app.ts`), plus `PATCH /api/materials/receipts/:id` (`T39`), `day-plan` & `shift-plan` CSV/PDF/Email endpoints (`27.4`, `27.5`), and `POST /api/settings/recompute-history`.
- **UI Screens:**
  - `/src/pages/FloorPage.tsx` (`/floor`, `360px` mobile width, `>= 48px` buttons, `en`/`hi`/`bn` header switcher, offline Retry banner).
  - `/src/components/DespatchModal.tsx`, `/src/pages/OrdersPage.tsx` (Due for despatch & Health query support), `/src/pages/OrderViewPage.tsx` (Despatches tab w/ Admin Edit/Delete & Close order + `Cost & Capital` tab w/ strict `T16` access check).
  - `/src/pages/DashboardPage.tsx` (`/`), `/src/pages/MetricsPage.tsx` (`/metrics` with 7 tabs, filters, Compare toggle, interactive SVG charts, Canvas PNG download, CSV & PDF exports).
  - `/src/pages/ScheduleBoardPage.tsx` (Day Drawer, Shift Plan `AUTO`/Prev/Next navigation, Portrait PDF, Email confirm, CSV exports), `/src/pages/MaterialsPage.tsx` (Edit expected receipt `T39`), `/src/pages/AdminPages.tsx` (Operator language selector & Recompute history job button).
- **Tests & CI:** Added `/tests/stage6.floor_money.test.ts` (14 unit/contract/overlap/RBAC tests + DB integration suite for `T13–T16`, `T39`, `T45`, daily capital); updated `/tests/api.smoke.db.test.ts`, `/tests/helpers/cleanTestDb.ts`, `/package.json`, and `/.github/workflows/stage1-ci.yml`.

### Exact Verification Results (Local)
- **Full test command (`npx tsx --test --test-concurrency=1` across all 8 test files):** **128 passed, 0 failed, 0 individual tests skipped** across 33 suites (DB suites in `stage1.db`, `stage3.orders`, `stage4.planning`, `stage5.control`, `stage6.floor_money`, and `api.smoke.db` skip locally when `TEST_DATABASE_URL` is unset and are mandatory in GitHub Actions via `REQUIRE_DB_TESTS: "1"`).
- **`npm run lint` (`tsc --noEmit`) & `npm run build` (`vite build`):** Both succeeded with 0 errors.
- **Stage 6 Reconciliation:** Completed below before starting Stage 7.

---

## Stage 6 Reconciliation (vs Sections 10.5, 10.6, 16.2, 18.1, 23.5)

### Alert IDs (Section 18.1)
- Verified code already emits `A09` (frozen-window override), `A10` (order line waiting for despatch), `A11` (idle issued material), `A12` (low cover), and `A15` (floor problem reported). The earlier Stage 6 chat summary had mislabelled `A9`–`A12`; no code used `A09`–`A12` for other meanings.
- Stage 6 alerts mentioned in the request that are **not** in Section 18.1 (`batch ready for despatch`, `order despatched`, `purchase request raised`) do **not** exist in the database insert code and were **not** added under `A09`–`A12`.
- Real Alert mismatches fixed in this turn:
  - `src/server/orders/service.ts`: `A21` message updated to exact Section 18.1 wording (`Hold on order <no> ended. Status is back to <status>.`).
  - `src/server/orders/service.ts`: `A22` severity updated from `'Warning'` to `'Info'` per Section 18.1.
  - `src/server/stage5/service.ts`: `A07` overrun threshold updated from `> 100%` to `> 130%` of `planned_minutes` per Section 18.1.
  - `src/server/stage5/service.ts`: `A10` waiting-for-despatch threshold fixed to `> 2` days per Section 18.1.
- Added automated guard test in `tests/stage7.intelligence.test.ts` verifying every Alert ID (`A01`–`A23`) matches Section 18.1 role routing and message templates.
- Full as-built screen text inventory written to `/docs/SCREEN_TEXT_REFERENCE.md`.

### Deviations awaiting owner approval

None of the items below have been removed yet; listed for owner sign-off:

| Screen / Component | Item | Current App Behaviour | Specification Reference |
| --- | --- | --- | --- |
| Operator screen (`FloorPage.tsx`, `floorI18n.ts`) | Header controls | Language selector (`EN` / `हिन्दी` / `বাংলা`) in header and `batch_code` shown on task card; `Loading...` placeholder; `qty_done / batch_qty uom` display | Sections 16.2 / 23.5 |
| Operator screen (`FloorPage.tsx`) | Update quantity dialog | Adds `Scrap quantity` and `Note (optional)` fields alongside `Quantity done so far`, `Cancel`, `Save` | Section 23.5 specifies only `Quantity done so far`, `Cancel`, `Save` |
| Operator screen (`FloorPage.tsx`) | Pause dialog | Adds `Note (optional)` field alongside mandatory `Reason` dropdown and `Pause` button | Section 16.2 specifies `Reason` dropdown + `Pause` |
| Floor problem API (`src/server/routes/floor.ts`) | Problem type aliases | Server enum accepts legacy aliases (`Material problem`, `Tool problem`, `Quality problem`, `Other`) mapped to canonical 16.2 values (`Machine breakdown`, `Material missing`, `Quality issue`, `Need help`); UI list already matches 16.2 exactly | Section 16.2 |
| Operator screen (`floorI18n.ts`) | Toast wording | `Problem reported to Supervisor and Planner.`, `Step completed. Final step ready for despatch.`, `Operation paused.`, `Operation started.`, `Operation resumed.`, `Quantity updated.` | Sections 16.2 / 23.5 |
| Despatch dialog (`DespatchModal.tsx`) | Column labels | Uses `Due`, `Batch qty`, `Already desp.`, `Ready` (abbreviated headers) alongside `Item`, `Batch`, `This despatch`, `Despatch date`, `Vehicle number`, `Note`, `Cancel`, `Save despatch` | Section 10.6 (`Due date`, `Batch quantity`, `Already despatched`, `Ready to despatch`) |
| Despatch dialog (`DespatchModal.tsx`) | Validation messages | `Quantities must be zero or positive.`, `Enter a quantity for at least one batch.`, `This despatch cannot be more than <maxAllowed>.`, `Despatch date cannot be in the future.` | Section 10.6 |
| Issue Queue (`MaterialsPage.tsx`) | `Store` column | `Store` is chosen inside the Issue dialog dropdown rather than shown as a table column; table columns are `Order / Job`, `Batch`, `Step`, `Item`, `Required`, `Issued`, `To issue`, `Needed by`, `On hand`, `Actions` | Section 11.4 |
| Purchase Requests (`MaterialsPage.tsx`) | Drawer & column labels | `Mark ordered` drawer submit button says `Save PO` (drawer title `Mark purchase request ordered`); columns use `PR no` and combined `PO / Supplier` | Section 11.6 |

---

## Stage 7 — Intelligence, Hardening & Go-live

### Modules & Deliverables (Zero Seed Data)
- **Migration:** `/src/server/db/migrations/007_stage7_intelligence.sql` — adds `duration_suggestions`, `ask_conversations`, `ask_messages`, and D11-scale performance indexes on `operations`, `operation_schedules`, `orders`, `order_lines`, `assignments`, and `alerts`.
- **Duration learning (Section 15.3):** `/src/server/stage7/durationLearning.ts` — last 90 days, `(machine, step_code)` pairs with >=5 completed ops, median of `actual_minutes / planned_minutes` before speed factor, suggested speed factor = `current / median` (2 dp), nightly `01:00 IST` job, `Apply` allowed **only** on the row with most completed operations (Planner/Admin only, never auto-applied, updates `machines.speed_factor` + writes Audit Log). UI table added to `/src/pages/MachineViewPage.tsx`.
- **Ask assistant panel (Section 15.5):** `/src/server/stage7/askService.ts` + `/src/components/AskPanel.tsx` (mounted in `/src/components/AppShell.tsx`) — bottom-right **Ask** button opening a `400 px` side panel with textbox, Send, Clear conversation, clickable entity links (`Order ORD-...`, `Machine ...`). Uses server-side `@google/genai` (`ai.interactions.create`, `model: 'gemini-helium'`, `store: false`) with `GEMINI_API_KEY` from Secrets; refuses cleanly with clear message when unset (no fake answers). Strictly read-only, scoped to role and `division_scope`, refuses capital figures for unauthorized roles, wraps DB text in `<UNTRUSTED_DATA>` blocks against prompt injection, retains messages 30 days, logs every question in `audit_logs`.
- **ERP adapter contract (Section 17.6):** `/src/server/stage7/erpAdapter.ts` — full `ErpAdapter` interface + `DisabledErpAdapter` stub (zero external calls) + `buildErpFailureAlert()` (`A14`).
- **Protected scheduled jobs & deployment:** `/src/server/stage7/schedulerJobs.ts` + `/src/server/routes/stage7.ts` (`POST /api/internal/jobs/:name`, timing-safe `SCHEDULER_SECRET` check, fails closed `503` if unset, idempotent), `/Dockerfile`, `/.dockerignore`, `/docs/DEPLOYMENT.md`, `/docs/SCREEN_TEXT_REFERENCE.md`, root `GET /health` + `GET /api/health`, and IST schedule hooks in `/server.ts`.
- **Tests & CI:** `/tests/stage7.intelligence.test.ts` (Alert 18.1 guard, duration learning math, Ask RBAC/capital/division/injection safety, ERP stub, scheduled-job auth protection, security headers, `.xlsm` macro refusal, plus DB integration & D11-scale perf benchmark suite in `TEST_DATABASE_URL`); extended `/tests/api.smoke.db.test.ts` and `/tests/helpers/cleanTestDb.ts`; updated `package.json` (`test:stage7`) and `.github/workflows/stage1-ci.yml`.

### Security Review Summary (Section 19)
- **Fixed verified issues:**
  1. `src/server/routes/materials.ts`: replaced local zip regex check with shared strict `scanWorkbookForMacros()` and explicit allowed-extension validation (`.xlsx` / `.csv`).
  2. `src/server/routes/admin.ts`: enforced `division_scope` filtering on `GET /api/search` for `orders` and `jobs`.
  3. `src/server/app.ts`: added `Permissions-Policy` and production `Strict-Transport-Security` headers (omitting `X-Frame-Options` for preview compatibility) and exposed root `GET /health`.
  4. `src/server/auth/middleware.ts`: added periodic pruning of expired entries in `rateLimitMiddleware`.
- **Verified existing safeguards:** `/docs` returns `404` in dev/prod and is excluded by `.dockerignore`/Dockerfile; Argon2id hashing, 10-char password floor, 5-attempt lockout, `HttpOnly; Secure; SameSite=None; Partitioned` cookies, timing-safe CSRF + `Origin` check, 120 req/min rate limit, parameterized SQL, append-only `audit_logs` trigger, `ex_op_sched_no_machine_overlap` exclusion constraint, and zero secret logging.
- **Transitive dependency notes (from `bun audit`):** `exceljs@4.4.0` pulls `unzipper@0.10.14` (high advisory on disk extraction; mitigated at runtime because workbooks are parsed strictly in memory via `workbook.xlsx.load(buffer)` and never extracted to disk) and `uuid@8.3.2` (moderate advisory). Recommend tracking upstream `exceljs` updates.

### D11 Scale Performance Benchmark (D11, Section 17.4, Section 31.8)
- Implemented in `tests/stage7.intelligence.test.ts` inside `TEST_DATABASE_URL` (**60 users, 40 machines, 300 employees, 5,000 items, 500 open jobs, 5,000 open operations**) using a fixed Monday clock (`2026-06-15T08:00:00+05:30`), real `shifts` rows (`weekday` `0..5`, Mon–Sat `08:00–16:00` per `src/engine/calendar.ts` & `CalendarsPage.tsx`), and a target move slot computed directly from the machine's active shift rows in Postgres.
- **Root cause of prior CI failure (`R3 "No working time at the chosen start"`):** the D11 fixture had inserted `shifts.weekday` using `generate_series(1, 6)` (Tue–Sun, leaving Monday `0` closed), while bumping Sunday to Monday. Fixed to `generate_series(0, 5)` (Mon–Sat) with explicit `now` passed to `validateAndMoveOperationTx` and `executeAutoPlanComputation`, and replaced all `CURRENT_DATE` / `new Date()` fixtures in Stage 7 DB tests with fixed dates.
- **Proactive D11 query/algorithm optimizations applied in `src/server/planning/service.ts`:** indexed `operation_links` by `(batch_id, succ_id)` inside `buildEngineInputForScenario` (replacing repeated `filter()` scans) and switched `scopeIds.includes(opId)` to `Set.has(opId)` in `executeAutoPlanComputation`.

| Action | Spec Reference | Target | Measured (ms) | Status |
| --- | --- | --- | --- | --- |
| Orders list load (`GET /api/orders`) | D11 | `< 2,000 ms` | *Pending CI (`TEST_DATABASE_URL` unset in sandbox)* | Pending CI |
| Dashboard load (`GET /api/dashboard?period=30d`) | D11 | `< 2,000 ms` | *Pending CI (`TEST_DATABASE_URL` unset in sandbox)* | Pending CI |
| Machine View (`GET /api/machines/D11-M01/view?from=...&days=14`) | 17.4 (p95) | `< 1,500 ms` | *Pending CI (`TEST_DATABASE_URL` unset in sandbox)* | Pending CI |
| Order View (`GET /api/orders/:orderNo/view`) | 17.4 (p95) | `< 1,500 ms` | *Pending CI (`TEST_DATABASE_URL` unset in sandbox)* | Pending CI |
| Schedule Board / Gantt 4w × 40m (`GET /api/schedule?from=...&days=28`) | 17.4 (p95) | `< 1,500 ms` | *Pending CI (`TEST_DATABASE_URL` unset in sandbox)* | Pending CI |
| Drag move validator (`validateAndMoveOperationTx`, `dryRun: true`) | 31.8 | `<= 200 ms` | *Pending CI (`TEST_DATABASE_URL` unset in sandbox)* | Pending CI |
| Drag move validate + save (`validateAndMoveOperationTx`) | 17.4 | `< 500 ms` | *Pending CI (`TEST_DATABASE_URL` unset in sandbox)* | Pending CI |
| R17 live schedule recalculation (`recalculateLiveSchedule`) | 17.4 / 31.8 | `< 5,000 ms` | *Pending CI (`TEST_DATABASE_URL` unset in sandbox)* | Pending CI |
| Auto-plan (`executeAutoPlanComputation`, heuristic + local search) | 31.8 | `<= 10,000 ms` | *Pending CI (`TEST_DATABASE_URL` unset in sandbox)* | Pending CI |

- **Note:** `tests/stage7.intelligence.test.ts` prints the JSON `results` array with exact measured millisecond timings against each target when executed in GitHub Actions (`REQUIRE_DB_TESTS: "1"`). Copy those real CI values into the `Measured (ms)` column after the run.

---

## Container Verification & Real SMTP Delivery Addendum

### 1. Container Verification (Separate CI Job)
- Added a **new separate job `container-and-smtp-verify`** to `.github/workflows/stage1-ci.yml` without modifying any existing job or step in `stage1-verify`.
- Builds `Dockerfile` (updated `CMD` to invoke `./node_modules/.bin/tsx server.ts` directly under non-root `USER node`; `server.ts` dynamically imports `vite` only when `!isProd`) against throwaway PostgreSQL 16 and verifies:
  - `GET /health` returns `200`, `ok: true`, and numeric `queue_counts`
  - `GET /` serves the HTML login page (`200`)
  - `GET /docs` and `GET /docs/01_Specification_v1_3_text.md` return `404`
  - `POST /api/internal/jobs/alert-digest` returns `401` without secret (when `SCHEDULER_SECRET` is set) and `503` when `SCHEDULER_SECRET` is unset
  - Container runs as a non-root user (`id -u != 0`)
- Also runs `tests/smtp.email.test.ts` with `REQUIRE_DB_TESTS: "1"` against an in-process fake TCP SMTP server.
- Updated `docs/DEPLOYMENT.md` and `.env.example` with `MAIL_ADDRESS`, `MAIL_APP_PASSWORD`, optional `SMTP_*` overrides (`SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, `SMTP_FROM`), optional `APP_URL`, `scheduled_job_runs` notes, and secret rotation steps.

### 2. Real SMTP Email Delivery (Sections 14.4 & 18.3)
- Implemented zero-dependency RFC 5321 SMTP client (`src/server/email/smtp.ts`) with simplified Gmail defaults:
  - **Primary two-secret setup:** `MAIL_ADDRESS` and `MAIL_APP_PASSWORD` automatically default to `smtp.gmail.com`, port `587`, `STARTTLS`, and sender `Production Planner <MAIL_ADDRESS>` (also normalizes Google's 16-char `xxxx xxxx xxxx xxxx` App Password spacing).
  - **Optional overrides:** `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD`, and `SMTP_FROM` remain optional overrides for non-Gmail providers or local/CI test relays.
- Implemented `src/server/email/service.ts` + migration `src/server/db/migrations/008_smtp_and_job_runs.sql`:
  - **User invitations & password resets:** 3-day links via `POST /api/users`, `POST /api/users/:id/resend-invite`, and `POST /api/users/:id/reset-password`; accepted via `GET /api/auth/invite-status`, `POST /api/auth/set-password`, and `/set-password` (`SetPasswordPage`).
  - **Critical alerts emailed once:** `alerts.critical_email_sent_at` ensures each open Critical alert is emailed once when first raised (only when `alert_email_enabled` is true), routed to active users matching Section 18.1 Notified roles and `division_scope`, with subject `[Planner] <severity>: <message>` and a link.
  - **08:00 IST warnings digest:** `alert-digest` emails each active user only open `Warning` alerts matching their role and `division_scope`.
  - **Graceful unconfigured behavior & test email:** when `MAIL_ADDRESS`/`MAIL_APP_PASSWORD` (and overrides) are unset, the app keeps working and shows in **Settings** that email is off along with the exact list of alerts that are in-app only. When configured, **Settings** provides a **Send test email** button (`POST /api/admin/smtp-test`) sending to the Admin's own email with plain-language failure diagnostics (wrong password, 2-Step Verification missing, connection/TLS errors). `MAIL_APP_PASSWORD` and `SMTP_PASSWORD` are never logged, audited, or returned.

### 3. Proposed Addition Awaiting Owner Approval
- **Scheduled-job run history in Settings (`scheduled_job_runs` table, `GET /api/admin/scheduled-jobs`, Settings → Scheduled jobs):** Section 14.5 does **not** specify a place to display scheduled-job last run times and results (it only lists configuration settings keys and **Recompute history**). Implemented per explicit instruction and recorded here as a proposed specification addition awaiting owner approval.

