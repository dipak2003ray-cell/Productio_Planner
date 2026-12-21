# Production Planner — Implementation Progress

**Current Stage:** Stage 1 — Foundation (Code Complete; Live DB verification blocked until `DATABASE_URL` and `TEST_DATABASE_URL` are set in Secrets)

---

## Seven-Stage Plan (User-Mandated Order)

| Stage | Scope | Status |
| --- | --- | --- |
| 1. Foundation | Schema & migrations (4), login & first Admin, 9 roles + RBAC (16), audit log, page frame & visual rules (6, 19), all master screens & Settings (14), blank templates & Go-live import (17.6, 17.7) | **Built (DB execution blocked)** |
| 2. Engine | Scheduling engine, working calendar math, overlap/SS_FF links, crew/pool checks, constraint detection & buffers, reproducible Plan Runs | Not started |
| 3. Orders and planning documents | Sales Orders, Order Lines, Delivery Plans, Hold/Resume/Cancel, Batches, Snapshots at Release | Not started |
| 4. Planning screens | Machine View, Order View, Schedule Board, Planning Workspace, What-If Scenarios, Saved Views | Not started |
| 5. Materials, people and constraint control | Material Check, Store Issue Queue, Purchase Follow-up, Leave/Pool Adjustments, Constraint & Buffer dashboard, Alerts A01–A23 | Not started |
| 6. Shop floor and money | Operator My Tasks (EN/HI/BN), Supervisor board, Despatch, Costing & Cash Flow, Finance Close | Not started |
| 7. Intelligence, hardening and go-live | KPIs, OTIF, Schedule Adherence, Reports, Security & Performance hardening, Cut-over go-live | Not started |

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
| 23 | Splits | Not started | Planned Stage 2–4 |
| 24 | Stage-wise BOM (24.1 validator & editor) | Partial (schema + 24.1 editor done; requirement explosion in Stage 3/5) | `/src/shared/validators.ts`, `/src/pages/MastersPages.tsx` |
| 25–26 | Batches, rope, constraint & buffers | Partial (schema + settings + Calendar Exception table created; logic in Stage 2/5) | `/src/server/db/migrations/001_initial_schema.sql`, `/src/shared/constants.ts` |
| 27 | Departments & Saved Views | Partial (Departments done; Saved Views table created) | `/src/pages/MastersPages.tsx`, `/src/server/db/migrations/001_initial_schema.sql` |
| 28–30 | Shop floor, costing, extended order flows | Partial (schema tables created) | `/src/server/db/migrations/001_initial_schema.sql` |
| 31 | Scheduler engine | Not started (`solver_enabled = false` recorded override) | Planned Stage 2 |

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
- **Invite Email Delivery (Pending User Approval):** Deferred until user approves an email provider (SMTP/Resend/etc.) or confirms password-only onboarding for Stage 1.
- **`DATABASE_URL` & `TEST_DATABASE_URL` in command shell:** Live preview server IS connected (`hasActiveUsers: true`), but Secrets are not exported into the shell. Run the GitHub Actions workflow (`Stage 1 CI`) on GitHub to execute PostgreSQL 16 migrations + `tests/stage1.db.test.ts`.
- **Stage 2 NOT started** per user instruction.


