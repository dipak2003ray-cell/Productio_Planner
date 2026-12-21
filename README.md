# Production Planner

Finite-capacity production planning for **CCS Spacemaker SI Private Limited** (divisions SMC, TR including TR – Roofing, and Silo).

It gives the planner one place to decide what each machine makes, who operates it and which material it uses, for every customer order, and to measure how long orders take and how much money they lock up.

> **Status:** specification version 1.3 is complete. The application is being built in stages in Google AI Studio. See `PROGRESS.md` (created by the build) for what works today.

## What the system will do

- Take in orders and turn them into jobs, batches and operations
- Schedule operations on finite-capacity machines, with drag and drop, auto-plan and what-if scenarios
- Book operators by skill and shift
- Check material against stock and incoming purchase orders
- Identify the constraint and manage buffers
- Record shop-floor progress (English, Hindi, Bengali) and despatches
- Report order-to-despatch period, capital blocked, on-time delivery and OEE
- Enforce role-based access for nine roles, with an audit trail

Not in version 1: accounting, payroll, GST, quality inspection plans, maintenance work orders, supplier portals, barcode scanning, native mobile apps and machine sensors.

## Technology

| Part | Choice |
|---|---|
| Front end | React, TypeScript |
| Back end | Node.js, TypeScript |
| Database | PostgreSQL |
| Scheduler | TypeScript module: heuristic and local search (decision D44) |
| Hosting | Cloud Run first, portable to the company server |

The specification names Python, CP-SAT, Redis and ERP-server hosting. Section 2 of `docs/MASTER_PROMPT.md` records the changes.

## Documents (`docs/`)

| File | Purpose |
|---|---|
| `MASTER_PROMPT.md` | Build instructions for the AI agent |
| `00_Document_Index.md` | Map of the document set |
| `01_Production_Planner_Specification_v1_3.docx` | Full specification, editable |
| `01_Specification_v1_3_text.md` | Text copy of the specification |
| `02_Production_Planner_Specification_v1_3.pdf` | Read-only specification |
| `03_Test_Findings_and_Prototype_Results.xlsx` | Findings and reference results |
| `04_Prototype_Plan_Gantt.png` | Reference base plan |
| `04b_Prototype_Plan_Gantt_Rope_D75.png` | Reference plan with backward placement |
| `05_Production_Planner_Test_Dataset.xlsx` | Test data only |
| `06_planner_prototype.py` | Reference scheduler |
| `07_Early_Interactive_UI_Prototype.html` | Screen prototype |
| `08_planner_tests.py` | Acceptance tests |
| `09_Wireframes.html` | Wireframes of the main screens |
| `10_make_gantt.py` | Draws the reference Gantt images |

If documents disagree, the order of authority is: the overrides in `MASTER_PROMPT.md`, the specification, the tests, the prototype, then wireframes and images.

## Configuration

Set these as secrets. Never commit their values.

| Name | Meaning |
|---|---|
| `DATABASE_URL` | Live PostgreSQL connection string |
| `TEST_DATABASE_URL` | Separate database for tests |
| `SESSION_SECRET` | Long random text for sessions |
| `ADMIN_EMAIL` | First Admin login |
| `ADMIN_PASSWORD` | First Admin password, at least 10 characters |

## Data

A fresh install holds **no business data**. Only the settings defaults, fixed lists (roles, statuses, alert types, hold reasons) and one Admin user exist.

Load your own data in this order:

1. Divisions, departments, calendars, shifts, holidays, skills, headcount
2. Machine groups, machines, planned downtime
3. Items, units, scrap and yield
4. Routings and BOMs
5. Customers and price lists
6. Stock and open purchase orders
7. Open orders
8. Work in progress
9. Committed load per machine group

The test dataset must never be loaded into the live database.

## Build stages

| Stage | Scope |
|---|---|
| 1 | Foundation: database, login, roles, masters, import |
| 2 | Scheduler engine and its tests |
| 3 | Orders, routing, BOM, batches |
| 4 | Planning screens |
| 5 | Materials, people, constraint control, alerts |
| 6 | Operator screen, despatch, metrics |
| 7 | AI features, hardening, go-live |

A stage is accepted only when its screens, API, permissions, audit entries, alerts and tests work.

## Open items

- Real open order lines and committed load per machine group (needed for test T88)
- Developer review of the specification
- Wireframe review and high-fidelity design
- Choice of ERP adapter (Odoo or ERPNext), after launch

## People

- **Product owner:** Dipak (Finance)
- **Developer review:** Dipak Ray

## Confidentiality

Internal project of CCS Spacemaker SI Private Limited. Keep the repository private.
