# Production Planner: Full Functional and Technical Specification

Version 1.3 · 20 December 2026 · Prepared for CCS Spacemaker SI Private Limited (divisions: SMC, TR including TR – Roofing, Silo) · Product owner: Dipak (Finance) · Developer review: Dipak Ray

**This is one merged specification.** Every rule, field, setting, endpoint, alert, permission, test and phase is defined once, in its base section (Sections 4 to 21). Sections 22 to 27 and 30 describe features in detail (order types and routing networks, overlap between steps, stage-wise BOM and material planning, batch planning, Theory of Constraints scheduling, schedule views, the Planning Workspace and order flags) and the base sections point to them. Section 31 describes the scheduler engine. Decisions D1 to D75 are in Sections 2.3 and 2.5. Appendix E is the only change log; Appendix F gives the exact request and response schema of every API call. If two statements ever differ, that is a defect to be reported to the product owner.

## 1. How to read this document

This document describes a complete production planning application built around three resources: **Machines, Manpower (operators) and Materials**. It is written so a development team can build it without asking questions.

- Every screen is specified with its layout, fields, every button, and what each button does.

- Every field has a type, whether it is mandatory, and its validation rule.

- Every calculation has an exact formula.

- Where a choice had to be made, it is recorded in Section 2.3 or 2.5 as a numbered decision (D1, D2 and so on). Developers must follow these decisions and must not reopen them.

- The words **must**, **must not** and **may** are used strictly. Must means mandatory. May means optional for the developer.

- Where this document says 'toast', it means a small message at the bottom centre of the screen that disappears after 4 seconds.

- Where this document says 'confirm dialog', it means a modal with a title, one line of text, a **Cancel** button on the left and a primary action button on the right.

The document is organised as follows: 1 Reading guide, 2 Product summary and decisions, 3 Glossary, 4 Data model, 5 Statuses and planning rules, 6 Global layout and navigation, 7 Machine View, 8 Order View, 9 Schedule Board, 10 Orders, 11 Materials, 12 People, 13 Dashboard and Metrics, 14 Masters and Settings, 15 AI features, 16 Roles and permissions, 17 API, 18 Alerts and notifications, 19 Non-functional requirements, 20 Acceptance tests, 21 Build phases, 22 Order types, routing network and dependencies, 23 Overlap between steps, 24 Stage-wise BOM and material planning, 25 Batch planning, 26 Theory of Constraints scheduling, 27 Schedule views, 28 Index of consolidated items, 29 Tests and phases (index), 30 Planning Workspace and order flags, 31 Scheduler engine, and Appendices A to F (Appendix E is the change log).

## 2. Product summary and decisions

### 2.1 Goal

Give the planner one place to decide what each machine will make, who will operate it, and which material it will consume, for every customer order, and to measure how long orders take and how much money they lock up. The two primary ways of looking at the plan are the **Machine View** (start from a machine) and the **Order View** (start from an order).

### 2.2 Scope

**In scope:** order intake, routing-based operation scheduling on finite-capacity machines, operator assignment by skill and shift, material availability checking against stock and incoming purchase orders, drag-and-drop planning, what-if scenarios, an automatic scheduler, progress capture from the shop floor, despatch recording, performance and capital metrics, alerts, role-based access, audit trail, import and export.

**Out of scope for version 1 (including 1.3):** accounting, payroll, GST, quality inspection plans, maintenance work orders, supplier portals, barcode and scanner use (D64), mobile native apps (the operator screen is a responsive web page), machine sensor integration (a manual downtime entry is provided instead).

### 2.3 Decisions (binding)

| ID | Decision |
| --- | --- |
| D1 | The product is built as a standalone web application first. It talks to the company ERP only through an Integration Adapter (Section 17.6). Until an adapter exists, data enters through Excel/CSV import and manual entry. The adapter interface is defined so that an Odoo adapter or an ERPNext adapter can be added later without changing the application. Data enters by Excel import first (D54, D55), including masters, open orders and stock at go-live; the choice of an Odoo or an ERPNext adapter is made after launch. |
| D2 | Stack: React 18 with TypeScript for the front end; Python 3.12 with FastAPI for the API; PostgreSQL 16 for data; Google OR-Tools CP-SAT for the optimiser; Redis for background job queue; all times stored in UTC and shown in IST (Asia/Kolkata). Hosting: the application runs on the company ERP server (D57). |
| D3 | Currency is INR (₹). Amounts are stored as integers in paise and shown with Indian digit grouping (for example ₹12,34,567.00). |
| D4 | The smallest scheduling unit is **1 minute**. The Gantt grid snaps to **15 minutes** by default and the planner may change the snap to 5, 15, 30 or 60 minutes in Settings. |
| D5 | The working week, shifts and holidays come from the **Shift Calendar** master (Section 14.3). Default calendar on first install: Monday to Saturday, shift A 08:00 to 16:00, shift B 16:00 to 00:00, with up to three breaks in each shift (default: one 30-minute unpaid break in the middle; Section 4.6). Sunday off. The company may change this in Settings. |
| D6 | Default planning horizon is **28 days** from today. The Gantt board may show 1, 7, 14 or 28 days. |
| D7 | A **Scenario** is a full copy of the schedule used for what-if work. There is always exactly one scenario named **Live** and it cannot be deleted. Any user with Planner role may create up to 5 other scenarios. |
| D8 | Planning screens are English only. The Operator screen is available in English, Hindi and Bengali, chosen per user (D63). Dates are shown as DD-MMM-YYYY (for example 10-Dec-2026). Times use the 24-hour clock. |
| D9 | Login uses email and password with optional Google sign-in. Passwords must have at least 10 characters. A session expires after 12 hours of inactivity. |
| D10 | Supported browsers: current and previous major versions of Chrome, Edge, Firefox and Safari. Minimum supported screen width is 360 px (the operator screen) and 1280 px for the planning screens. |
| D11 | Expected scale: 60 users, 40 machines, 300 employees, 5,000 items, 500 open jobs, 5,000 open operations. Every screen listed below must load in under 2 seconds at this scale. |
| D12 | Three divisions exist as a fixed master list at launch: **SMC**, **TR**, **Silo**. TR – Roofing is a product family inside TR (Section 4.2). Divisions can be added later by an Admin. |
| D13 | **Advance.** The advance received (advance_received_paise) is treated as received on the confirmation date; net capital blocked is shown beside the gross value (Section 13.3). |
| D14 | **Confirm creates the planning documents.** Confirming an order creates, for every line that has a routing, a Job, its Batches (Section 25), its Operations (unscheduled) and its Material Requirement rows (without needed_by). **Release** now means 'hand the plan to the shop floor'. |
| D15 | **Hold is an order-level state.** It is allowed from Draft, Confirmed, Released and In production, with an optional end date. |
| D16 | **Pending flags belong to order lines.** An order may be Confirmed while a line is Route pending or BOM pending. A Route pending line has no operations until its routing exists. A BOM pending line has operations but no material requirement rows. |
| D17 | A **suggested plan** is a **proposal**: it is shown on the screen as ghost blocks and changes nothing until the planner presses **Save plan**. Saved operations are **not locked** unless the planner ticks Lock. |
| D18 | A proposal expires after proposal_expiry_minutes (default 60). An expired proposal cannot be saved; the screen says 'This suggestion has expired. Suggest again.' |
| D19 | Planning works on the **Live** scenario by default. The scenario switcher (6.1) lets the planner plan in a copy. Saving into Live does not change what the shop floor sees until the batch is released (25.5), because the Operator screen shows only released batches. |
| D20 | In machine-wise planning, the default order of machines is **constraint group first, then machine groups from the start of the process to the end** (by the average depth of their steps in the routings). The planner can reorder the queue or jump to any machine. |

Decisions D1 to D20 are in the table above. Decisions D21 to D75 are in Section 2.5; open items are in Section 2.6.

### 2.4 Users

Nine roles: Admin, Planner, Production Supervisor, Operator, Store Keeper, Purchase Executive, Sales Coordinator, Finance, Management Viewer. The exact permission matrix is in Section 16.

### 2.5 Decisions D21 to D75

D21 to D69 answer the 49 questions of the decision sheet, in the same order (D21 is question 1, D69 is question 49). D70 to D73 confirm four assumptions and D74 and D75 decide findings 20 and 21 of the test run, all on 20 December 2026. They are binding in the same way as D1 to D20. The last column says where the decision is built into this document.

| ID | Decision | Where |
| --- | --- | --- |
| D21 | **OEE stretches setup and run.** Machine minutes = (setup + run) ÷ speed_factor ÷ OEE, rounded up. OEE is applied once: to the operation minutes, not again to the capacity used for the load ratio. | R6, 26.2, 31.3 |
| D22 | **OEE is one value per machine** (field oee_pct on the Machine), not per shift. | 4.5 |
| D23 | **The routing step's skill counts.** The skill on the machine sheet is information only (Machine field info_skill_id). | R7, 4.5, 22.9 |
| D24 | **Operator model: pools first, named staff later in the same design.** Setting operator_mode is Pool at launch; headcount per skill and shift replaces employee assignment. Named mode uses the same tables and rules. | 4.7, 4.10, R7, 12.5 |
| D25 | **Helpers are a general crew list per step** (skill, role Operator or Helper, count). There is no separate helpers field. Helpers are drawn from the HELPER pool. | 22.9, R7 |
| D26 | **Operators on an overlapped step that waits for parts are booked for the whole block, including the waiting minutes.** | R7, 23.7 |
| D27 | **A shift-crossing operation keeps the same operator when available** and changes only if that person is unavailable (Named mode). In Pool mode only the headcount per shift is checked. | R7 |
| D28 | **Overlap model: keep OVERLAP and add the combined link SS_FF** (start after a transfer quantity, finish after an explicit finish lag). The cable tray join needs it. | 22.2, 22.3, R1f, 23.6 |
| D29 | **A join step may be released in sets of finished parts, set per link** (field release_set_qty). Without it the join waits for all branches. | 22.2, 23.9 |
| D30 | **Chained overlaps use the 'output packed at the end of the block' curve.** An exact flow model is not built in version 1. | 23.8 |
| D31 | **Quantity rounding confirmed:** round up once per step from the full-precision chain. | 24.2, T33 |
| D32 | **Setup family.** Steps carry an optional setup_family; on groups that use families, setup is paid only when the family changes. | 22.2, 25.4, R22 |
| D33 | **Only powder coat has changeovers.** No other machine group has family rules at launch. Any other changeover time stays inside setup_min. | 4.5, 25.4 |
| D34 | **Splitting one operation across machines of the same group is suggested; the planner confirms.** Nothing is split automatically. Manual split is also available. | 25.8, R31 |
| D35 | **Minimum lot size per split is 25** for every product family (Setting min_split_lot_qty; a family may override it). | 25.8, 14.5 |
| D36 | **Add the suggestion 'Split by available material'** (start part of a lot with stock on hand, rest after the receipt). | 24.8, R32 |
| D37 | **A batch goes to the floor one working day before its planned start** (release_lead_working_days = 1). | R25, 26.5, 14.5 |
| D38 | **Campaign window is 3 days** (campaign_window_days). | 25.4 |
| D39 | **The working day for despatch prep and buffers is the calendar of the last operation's machine.** | 14.5, 26.3 |
| D40 | **Planning horizon 28 days, snap 15 minutes, solver tick 15 minutes.** | D4, D6, 31.3 |
| D41 | **Pass 2 of the bottleneck planning processes constraint operations in reverse drum order** (last drum position first). | 26.4 |
| D42 | **Waiting penalty on overlapped steps:** 10 per hour on the constraint, 2 per hour elsewhere (w_wait_constraint, w_wait). | R16, 14.5 |
| D43 | **The production server has the same CPU type as the test server, so plans repeat exactly.** Determinism rules are in 31.5. | 31.5 |
| D44 | **If the solver misses its gates, the fallback is accepted:** heuristic plus local search, with the solver only for the bottleneck and single-machine groups. | 31.6 |
| D45 | **Order lifecycle adopted:** Confirm creates jobs, batches and unscheduled operations; Release hands the plan to the shop floor. | 5.1, 30.3, D14 |
| D46 | **Hold applies to the whole order only,** with an optional end date. No hold on a single line. | 30.4.4, D15 |
| D47 | **An order whose line has no route or BOM may be Confirmed when the line is marked pending.** | 30.3, D16 |
| D48 | **Hold reasons are the fixed five:** Customer request, Payment pending, Drawing awaited, Material awaited, Other. | 30.4.4 |
| D49 | **Bottleneck thresholds:** 90 percent constraint, 80 percent near-constraint. | 26.2 |
| D50 | **Buffers in working hours:** constraint 16, shipping 16, assembly 8, material lead 4. | 26.3 |
| D51 | **Frozen window 24 hours; at-risk buffer 8 hours.** | R9, R13 |
| D52 | **Capital blocked = material issued + machine and labour cost, no overheads.** | 13.3, D13 |
| D53 | **Cost of capital 12 percent a year.** | 14.5 |
| D54 | **ERP link: standalone with Excel import first; the adapter (Odoo or ERPNext) is chosen later.** The adapter interface does not change. | D1, 17.6 |
| D55 | **Data loaded at go-live: masters, open orders and stock** (by Excel import). | 17.6, 17.2 |
| D56 | **Once linked, the ERP owns orders, stock and purchase orders;** the planner reads them and owns the plan. | 17.6 |
| D57 | **Hosting: on the ERP server.** | D2, 19 |
| D58 | **One company** (CCS Spacemaker SI Private Limited). No entity column in version 1. | D12 |
| D59 | **Sign-in as specified:** email and password plus optional Google. | D9 |
| D60 | **Clickable wireframes** for the Planning Workspace, Schedule Board, Machine View, Order View and Operator screen are drafted in the file 09_Wireframes.html (low fidelity). Visual rules are in Section 6.4. | 6.4, 09_Wireframes.html |
| D61 | **Gantt component: a commercial library** (faster build; needs a licence budget). Selected in the first 2 weeks of Phase 1 against the criteria of 2.6. | 2.6, 21 |
| D62 | **Look: dense, like Excel.** Rules in Section 19. | 19 |
| D63 | **Operator screen language: English, Hindi and Bengali, all three,** chosen per user. Planning screens stay English. | D8, 16.2, 19 |
| D64 | **No barcodes or scanners in version 1.** | 2.2 |
| D65 | **Real data: 25 to 30 open order lines and the real committed load per machine group will be sent later** (date not yet given). Until then the bottleneck test T88 cannot run. | 2.6, T88 |
| D66 | **Developer review: Dipak Ray reads the finished specification.** The week is not yet set. | 2.6 |
| D67 | **Hardest products for planning: batch-delivered products and products with parallel or overlapping steps.** Test effort and the first engine tests concentrate on them. | 31.9, 20.1 |
| D68 | **One merged specification:** this document. Every rule, field, setting, endpoint, alert, permission, test and phase is defined once, in its base section (Sections 4 to 21); Sections 22 to 27 and 30 describe features in detail and the base sections point to them. If two statements differ, that is a defect to be reported, not a priority rule. | 1, 31 |
| D69 | **One change log:** Appendix E is the only history of changes; Appendix G no longer exists. | Appendix E |
| D70 | **The release lead is counted on the calendar of the machine of the batch's first operation.** | R25, 26.5 |
| D71 | **A split is suggested only when it ends at least 15 minutes earlier** (split_min_gain_min). | 25.8, R31 |
| D72 | **Committed Load rows are how the real committed load per machine group enters the planner** (hours per date range). | 4.5, 26.2 |
| D73 | **The minimum split lot of 25 applies to every product family,** including items counted in kg or metres. | 25.8, D35 |
| D74 | **Split suggestions are shown in the Planning Workspace only for late or at-risk batches, or when the split ends at least 60 minutes earlier** (split_show_gain_min). Every valid split stays available in the Operation drawer. | 25.8, R31, 14.5 |
| D75 | **Batches off the constraint path are placed backward from the due date minus the shipping buffer,** never before the planned release date, so that the rope has something to hold back. | 26.5, R25 |

### 2.6 Open items and assumptions

These items do not block the build of Phases 1 and 2. Items 1 and 2 are the ones the product owner still has to supply.

| # | Item | Owner or timing |
| --- | --- | --- |
| 1 | Date on which the 25 to 30 real open order lines and the committed load per machine group (Excel, same layout as the test dataset) will be sent (D65). | Dipak. Needed before test T88 and before the constraint thresholds are tuned. |
| 2 | Week in which Dipak Ray reads the specification as developer review (D66). | Dipak Ray. |
| 3 | The separate scheduler design note was not available when this specification was written. Section 31 follows from decisions D21 to D44, Section 26 and the prototype. Merge the note's own validation cases into 20.1 when it is added. | Product owner. |
| 4 | Review of the wireframes (09_Wireframes.html) by the product owner and the designer, then high-fidelity design. | To be produced as a separate pack before Phase 1 screens start. |
| 5 | Gantt library (D61): choose a commercial component and set the licence budget. Criteria: drag and drop with snap, hatched non-working gaps, dependency arrows, rows grouped by resource, 5,000 operations drawn without lag, 15-minute grid, licence cost per developer and per deployment. | Lead developer and product owner, first 2 weeks of Phase 1. |
| 6 | ERP adapter (D54): Odoo or ERPNext, chosen after launch. | Product owner. |

## 3. Glossary

| Term | Meaning |
| --- | --- |
| Order | A customer order. It has one or more Order Lines. Also called a sales order. |
| Order Line | One product and quantity on an order, with its own due date. |
| Job | The production work for one Order Line. One Order Line creates exactly one Job (a Job may be split into batches, see Batch). |
| Operation | One step of a Job on one machine type, such as Laser cut or Weld. Operations come from the product's Routing. |
| Batch | A part of a Job's quantity that is scheduled and tracked separately. A Job has at least one Batch. |
| Routing | The ordered list of operations needed to make an item. |
| BOM | Bill of materials: the raw materials and quantities needed per unit of an item. |
| Machine | A single schedulable resource, such as Laser 1. Each machine belongs to a Machine Group. |
| Machine Group | A set of interchangeable machines (for example Press Brake). A routing step names a group, and the scheduler picks a machine within it. |
| Operator | An employee who runs machines. Has skills and a shift. |
| Skill | A capability such as Laser, Bending, Roll forming, Welding, Powder coating. Each has levels 1 to 3. |
| Finite capacity | A machine can run only one operation at a time, and only during its working time. |
| Lead time | Elapsed time from one event to another, in calendar days unless stated. |
| Order-to-despatch period | Days from order confirmation to the last despatch of that order (Section 13.2). |
| Capital blocked | The money tied up in an order (material issued, work done, finished stock not yet despatched) on a given day (Section 13.3). |
| Scenario | A copy of the schedule for what-if work. |
| Frozen window | The first N hours from now during which the automatic scheduler must not move operations (default 24 hours). |
| Late | An operation chain whose predicted finish is after the Order Line due date. |
| OEE (planning) | The share of net working time a machine really produces, held per machine as oee_pct. The scheduler divides planned machine time by it (R6). Measured OEE (13.5) is shown beside it. |
| Pool | The headcount of people holding a skill in one shift (4.7). In Pool mode the planner books headcount, not named employees. |
| Crew | The list of skills and counts a routing step needs, each row an Operator or a Helper (22.9). |
| Setup family | A label on a step, for example a powder coat colour. Setup is paid only when the family changes (25.4). |
| SS+FF link (SS_FF) | A link where the successor starts after a quantity of the predecessor is made and finishes after an explicit finish lag (23.6). |
| Release lead | How long before its planned start a batch goes to the floor: one working day (26.5). |
| Split | Running one operation on several machines of one group, each part making a share of the quantity (25.8). |

Terms added later in this specification: constraint, drum, buffer and rope (Section 26); transfer lot and tail (Section 23); campaign setup (Section 25.4); plan state, proposal and flags (Section 30).

## 4. Data model

All tables have these standard columns, which are not repeated below: id (UUID, primary key), created_at, created_by, updated_at, updated_by, is_active (boolean, default true). Rows are never physically deleted; deleting sets is_active to false. Codes are unique among active rows and cannot be edited after the first save.

### 4.1 Customer

| Field | Type | Mandatory | Rule |
| --- | --- | --- | --- |
| code | text(20) | Yes | Upper case letters, digits, hyphen. Unique. |
| name | text(120) | Yes |  |
| city | text(60) | No |  |
| priority_class | enum A, B, C | Yes | Default B. A is highest. Used as a tie-breaker by the scheduler. |
| payment_terms_days | integer 0 to 365 | Yes | Default 30. Stored for later receivable metrics; not used by any calculation. |

### 4.2 Item (product or raw material)

| Field | Type | Mandatory | Rule |
| --- | --- | --- | --- |
| code | text(30) | Yes | Unique. |
| name | text(150) | Yes |  |
| item_type | enum FG, SFG, RM | Yes | Finished good, semi-finished good, raw material. |
| division_id | FK Division | Required if FG or SFG |  |
| product_family | text(60) | No | For example Roofing sheet, Silo ring, Cabinet. |
| uom | enum kg, nos, m, sqm, set, ltr | Yes |  |
| std_cost_paise | integer | Yes | Standard cost per uom. Used for capital blocked when actual cost is missing. |
| lead_time_buffer_min | integer | No | Default 0. Added after the last operation as a safety gap. |
| min_batch_qty | decimal | No | The smallest quantity a Batch may have. |

### 4.3 BOM line

The BOM is stage-wise: every BOM line is tied to the routing step that consumes it, and a BOM belongs to an Item (standard) or an Order Line (custom). Its fields, rules and messages are defined once, in Section 24.1.

### 4.4 Routing

The routing is a network of steps joined by links and belongs to an Item (standard), an Order Line (custom) or a Template. Its fields, rules and the migration of old routings are defined once, in Section 22.2; the planned minutes formula is in Section 22.6.

### 4.5 Machine Group and Machine

Machine Group: code, name, division_id (nullable, meaning shared across divisions); setup_by_family (boolean, default false; true for the powder coat group only at launch, D32, D33). Background load is entered as Committed Load rows (below).

Machine:

| Field | Type | Mandatory | Rule |
| --- | --- | --- | --- |
| code | text(20) | Yes | For example LC-1. |
| name | text(80) | Yes |  |
| machine_group_id | FK | Yes |  |
| department_id | FK Department | Yes | The department that runs the machine (27.1). |
| calendar_id | FK Shift Calendar | Yes |  |
| speed_factor | decimal(4,2) | Yes | Default 1.00. Planned minutes are divided by this number for this machine. A factor of 1.25 means 25 percent faster. |
| oee_pct | decimal(5,2) | Yes | Default 100. Above 0, at most 100. Planning OEE: the share of net working time the machine really produces (D21, D22). One value per machine. Used by R6. Measured OEE (13.5) is shown beside it. |
| info_skill_id | FK Skill | No | The skill the machine sheet lists for running this machine. Information only; scheduling uses the routing step's skill (D23, R7). |
| hourly_cost_paise | integer | Yes | Machine cost per run hour, used in capital blocked. |
| status | enum Available, Under maintenance, Retired | Yes | Only Available machines are scheduled. |
| location | text(60) | No |  |

Machine Downtime: machine_id, start_at, end_at, reason (enum Breakdown, Planned maintenance, Power cut, No operator, Other), note (text 200). The scheduler treats downtime as non-working time.

Committed Load: machine_group_id, from_date, to_date, hours (decimal 10,2, above 0), note (text 200). Hours already promised to work that is not in the planner, so that the bottleneck test can use the real committed load per group (D65). Each row counts as required minutes in 26.2 and as booked time, spread evenly over the working minutes of its period, in capacity checks; no operation is created for it. Entered or imported by Planner and Admin with the usual import pattern (14.1).

### 4.6 Shift Calendar

Shift Calendar: code, name. Child **Shift** rows: shift_code (A, B and so on), weekday (0 to 6, 0 is Monday), start_time, end_time. Child **Shift Break** rows (0 to 3 per shift): shift_id, break_start, break_end, paid (boolean, default false). Child **Holiday** rows: date, name. A shift whose end_time is equal to or earlier than its start_time ends on the next calendar day (for example shift B from 16:00 to 00:00 or to 00:30), and belongs to the weekday on which it starts. Working minutes of a day equal the sum of shift minutes minus unpaid break minutes, and zero on holidays. A break must lie inside its shift and breaks must not overlap; messages: 'A break must be inside the shift.' and 'Breaks must not overlap.' Machines may use different calendars (for example one machine on shifts A and B, another on shift A only, shift B on Monday to Friday only).

Shift (4.6): also has the mandatory field shift_code (text 5, unique within the calendar; seed values A and B). Shift views name shifts by this code.

### 4.7 Employee, Skill, Leave

Employee: code, name, division_id (nullable), calendar_id, hourly_cost_paise, phone (text 15, optional), status enum Active, Inactive.

Employee (4.7): also has the fields department_id (mandatory for any employee who holds a skill), is_supervisor (boolean, default false) and supervisor_id (FK Employee, nullable; must be an employee with is_supervisor true; when blank, the department's supervisor is used).

Skill: code, name.

Employee Skill: employee_id, skill_id, level (1 to 3). One row per employee and skill.

Leave: employee_id, from_date, to_date, type enum Planned leave, Sick, Absent, note. An employee is unavailable for every shift on every date from from_date to to_date inclusive.

**Operator model (D24).** The Setting operator_mode is **Pool** at launch and may later be switched to **Named** without changing the schedule design. In **Pool mode** no individual employee is assigned. The table **Skill Pool Headcount** holds calendar_id, shift_code, weekday (0 to 6, or empty for every weekday), skill_id and headcount (integer, 0 or more): the number of people holding that skill who work in that shift. The table **Pool Adjustment** holds date, shift_code, skill_id, reduce_by (integer) and reason (text 100) for known absence. Capacity of a skill in a shift = headcount minus reduce_by. In **Named mode** Employee, Employee Skill and Leave above are used and the pool tables are ignored. Both modes use the same Assignment table (4.10) and the same rule R7. The skill HELPER is an ordinary skill with its own pool (the test data has 8 in shift A and 2 in shift B).

### 4.8 Stock and Purchase

Stock Balance: item_id (RM or SFG), store (text 40), on_hand_qty decimal(14,3), as_of timestamp, avg_cost_paise integer. One row per item and store. Updated by import, by ERP adapter, or by Store Keeper entries (Section 11.5).

Purchase Receipt Expected (expected receipts): item_id, po_no text(30), supplier text(100), qty decimal, expected_date date, status enum Open, Received, Cancelled. Only Open rows count towards future availability.

### 4.9 Order, Order Line, Job, Batch, Operation

**Order**

| Field | Type | Mandatory | Rule |
| --- | --- | --- | --- |
| order_no | text(30) | Yes | Auto-generated as ORD-YYYY-NNNN (running number per year) unless imported from ERP. |
| customer_id | FK | Yes |  |
| customer_po_no | text(40) | No |  |
| order_date | date | Yes | Date the order was received. |
| confirmed_at | timestamp | Yes | When the order was confirmed. Defaults to now when the user presses Confirm. This is the start of the order-to-despatch period. |
| division_id | FK | Yes |  |
| priority | enum Urgent, High, Normal, Low | Yes | Default Normal. |
| status | enum (Section 5.1) | Yes |  |
| advance_received_paise | integer | No | Default 0. Subtracted in the net capital blocked view. |
| remarks | text(500) | No |  |
| order_type | enum Regular, Custom | Yes | Default Regular (Section 22.1). |
| hold_reason, hold_note, hold_until | enum, text(200), timestamp | No | Set while the order is On hold: reason (customer_request, payment_pending, drawing_awaited, material_awaited, other), note, optional end date (Section 30.4.4). |

Order Line: order_id, line_no (integer, from 1), item_id (FG or SFG), qty decimal(12,3) greater than 0, uom (copied from item), due_date (date, must not be before order_date), unit_price_paise (integer, optional, for display only), status. It also has delivery_mode (enum Single, Fixed batch size, Number of batches, Custom schedule; default Single), batch_size (decimal, optional), batch_count (integer, optional) (Section 25.2) and the flag fields bom_pending, bom_pending_source (enum auto, manual), bom_pending_note (text 200), bom_expected_date (date) and the same four fields for route_pending (Section 30.4).

**Job**: created automatically from each Order Line when the order is released. job_no (JOB-YYYY-NNNN), order_line_id, qty, status (Section 5.2), released_at, completed_at, due_date (copied from the line).

Batch: job_id, batch_no (1, 2, 3 per job), batch_code (generated, Section 25.2), qty, due_date (date, mandatory), status (enum Planned, Released, In progress, Completed, Partly despatched, Despatched, Cancelled) and planned_release_date (timestamp, set by the rope, Section 26.5). The sum of batch quantities must equal the job quantity. Every job starts with one batch holding the whole quantity. The planner may split it (Section 8.7) or plan batches (Section 25.3).

Operation: one row per Batch and routing step. Fields: batch_id, step_code, routing_seq, name, machine_group_id, department_id (taken from the scheduled machine), machine_id (nullable until scheduled), scenario_id, planned_start, planned_end, planned_minutes, input_qty, output_qty (Section 24.2), setup_family (copied from the step), setup_applied_min (Section 25.4), waiting_min (Section 23.3), actual_start, actual_end, actual_minutes, qty_done, qty_scrap, status (Section 5.3), locked (boolean, default false; a locked operation is never moved by the automatic scheduler), split_group_id and part_no (Section 25.8), plan_source (enum suggested, manual, auto_plan, release), planned_by and planned_at (Section 30.11). The crew of the operation (skills, roles and counts) is copied from the routing step (Section 22.9); operators_needed is the sum of its Operator rows.

The schedule (machine, planned start, planned end, operator assignments) is stored **per scenario**. The same operation therefore has one schedule row per scenario. Define a table **Operation Schedule** with operation_id, scenario_id, machine_id, planned_start, planned_end, locked. The Live scenario row is the one shop-floor users see.

### 4.10 Assignment and Material Requirement

Assignment: operation_id, scenario_id, skill_id, role (enum Operator, Helper), headcount (integer, 1 in Named mode), shift_code, employee_id (required in Named mode, empty in Pool mode). An operation needs, for every row of its crew (22.9), assignments that add up to the crew count. In Named mode an employee may not have two assignments whose time ranges overlap. In Pool mode the sum of headcount of overlapping assignments of one skill in one shift may not exceed the pool capacity of 4.7.

Material Requirement: one row per Batch and BOM line. Fields: job_id, batch_id, step_code, rm_item_id, required_qty (decimal 14,3), needed_by (timestamp, calculated as in Section 24.3), issue_timing, allocated_qty (decimal), issued_qty (decimal), status enum Covered, Covered by incoming, Short, Issued.

Material Issue: job_id, batch_id, rm_item_id, qty, issued_at, issued_by, cost_paise. Created when the Store Keeper issues material (Section 11.4). Issue cost uses the average cost of the stock balance on the issue date.

### 4.11 Progress, Despatch

Progress Log: operation_id, event enum Started, Paused, Resumed, Completed, Quantity update, at timestamp, employee_id, qty_done decimal, qty_scrap decimal, note.

Despatch: order_id, despatch_no (DSP-YYYY-NNNN), despatch_date (date), vehicle_no (text 20, optional), note. Child Despatch Line: order_line_id, batch_id, qty. The sum of despatched quantities on a batch must not exceed the batch quantity.

### 4.12 Scenario, Alert, Audit Log, Setting

Scenario: name (text 40, unique), is_live (boolean), based_on_scenario_id, note.

Alert: type, severity enum Info, Warning, Critical, order_id, job_id, machine_id, message, raised_at, acknowledged_by, acknowledged_at, resolved_at. Types are in Section 18.

Audit Log: user_id, at, entity, entity_id, action enum Create, Update, Delete, Schedule, Login, Export, before (JSON), after (JSON). Written by the API for every change. Not editable by anyone.

Setting: key, value (JSON). The full list of keys is in Section 14.5.

### 4.13 Further tables

These tables belong to the features of Sections 22 to 31. Each is defined in full in the section named in the last column.

| Table | Fields | Defined in |
| --- | --- | --- |
| Department | code, name, division_id (nullable), supervisor_employee_id | 27.1 |
| Routing step, Routing link, Routing template | Network of steps and links; owner Item, Order Line or Template; setup_family, ff_lag_min, release_set_qty | 22.2, 22.5 |
| Step crew | owner, step_code, skill_id, role, count, min_skill_level | 22.9 |
| Job routing snapshot, Job BOM snapshot, Operation Link | Copies made at Release; one link row per batch and routing link | 22.6 |
| BOM line | owner Item or Order Line; step_code, supply, from_step_code, issue_timing | 24.1 |
| Calendar Exception | machine_id or machine_group_id, date, start_time, end_time, type, reason | 26.7 |
| Skill Pool Headcount, Pool Adjustment | Headcount per skill, calendar and shift; reductions for absence | 4.7 |
| Committed Load | machine_group_id, from_date, to_date, hours, note | 4.5 |
| Saved View | user_id, name, definition (JSON), kind (schedule, planning_filter); at most 10 per user | 27.2, 30.7 |
| Plan Run | engine_version, input_hash, seed, parameters, gates, fallback | 31.5 |
| Batch | batch_code, due_date, status, planned_release_date | 30.11, 4.13 |
| Routing step, Routing link | New tables of 22.2 replacing Routing operation (4.4); owner Item, OrderLine or Template | 30.11, 4.13 |
| Job routing snapshot (steps, links), Job BOM snapshot | Copies made at Release (22.6) | 30.11, 4.13 |
| Operation Link | New table (22.6) | 30.11, 4.13 |
| BOM line | step_code, supply, from_step_code, issue_timing, owner Item or OrderLine (24.1) | 30.11, 4.13 |
| Material Requirement | batch_id, step_code, issue_timing; needed_by per 24.3 | 30.11, 4.13 |
| Material Issue | batch_id | 30.11, 4.13 |
| Despatch Line | batch_id | 30.11, 4.13 |
| Calendar Exception | New table (26.7) | 30.11, 4.13 |
| Department | New table (27.1) | 30.11, 4.13 |
| Machine, Employee, Shift, User | New fields (27.1) | 30.11, 4.13 |
| Routing Template | Routing with owner_type Template (22.5) | 30.11, 4.13 |

## 5. Statuses and planning rules

### 5.1 Order status

| Status | Meaning | Entered by |
| --- | --- | --- |
| Draft | Being typed. Not visible to production. | Create Order |
| Confirmed | Accepted from the customer. The order-to-despatch clock starts (confirmed_at), and the Jobs, Batches, unscheduled Operations and Material Requirement rows are created (Section 30.3). | Confirm button |
| Released | The plan has been handed to the shop floor; batches go to the floor by the rope (Sections 25.5 and 26.5). | Release button |
| In production | At least one operation has started. | Automatic on first Started event |
| Ready to despatch | At least one batch is completed and nothing is despatched yet. | Automatic |
| Partly despatched | Some quantity despatched. | Automatic on first Despatch |
| Despatched | Every batch is despatched. The clock stops at the last despatch_date. | Automatic |
| Closed | Finance has checked the order. | Close button |
| On hold | Paused, optionally until a date (Section 30.4.4). Operations not started are not planned or started. | Put on hold button; ends by Resume or automatically at the hold end date |
| Cancelled | Dead. Reserved material is released. | Cancel button |

Allowed moves: Draft to Confirmed; Confirmed to Released; Released to In production; In production to Ready to despatch; Ready to despatch or Partly despatched to Despatched; Despatched to Closed; any status before Despatched to On hold and back to its previous status; Draft, Confirmed, Released or On hold to Cancelled. Every other move must be refused with the message 'This order cannot move from <current> to <requested>.'

### 5.2 Job status

Planned (created, order not yet released), Released, In progress (first operation started), Completed (all operations completed), On hold, Cancelled. A Job follows its Order for On hold and Cancelled.

### 5.3 Operation status

| Status | Meaning |
| --- | --- |
| Unscheduled | No machine or time yet. |
| Scheduled | Has machine, time and operators. |
| Ready | The previous operation (with its overlap) is done and the required material has been issued. The operator may start it. |
| Running | Started and not paused. |
| Paused | Started, then paused with a reason. |
| Completed | Finished. actual_end is set. |
| Cancelled | Order or job cancelled. |

### 5.4 Planning rules

The scheduling engine and the drag-and-drop validator must both apply the same rules. Put them in one shared module. Rules are numbered so that error messages can cite them.

| Rule | Statement |
| --- | --- |
| R1a Finish to start | S.start ≥ P.end + lag for a link of type FS (P is the predecessor operation and S the successor operation of the same batch; Section 22.3). |
| R1b Start to start | S.start ≥ P.start + lag for type SS. |
| R1c Finish to finish | S.end ≥ P.end + lag for type FF. |
| R1d Overlap | For type OVERLAP: S.start ≥ T + lag and S.end ≥ P.end + tail + lag, where T and tail come from the transfer rules of Section 23. |
| R1e Join and parallel | An operation with several incoming links starts only when every link is satisfied. Steps with no link between them may run at the same time. A batch is finished when every end step is completed. |
| R1f SS+FF combined | S.start ≥ T + lag_min and S.end ≥ P.end + ff_lag_min for link type SS_FF, where T is the first time the predecessor has produced transfer_qty units (Section 23.6). |
| R2 Finite capacity | One machine runs one operation at a time. Two operations on the same machine in the same scenario must not overlap in time. |
| R3 Working time | An operation runs only inside machine working time (shift minutes minus breaks, minus holidays, minus downtime, plus extra time of Section 26.7). If it cannot finish in one shift, it continues in the next working period; the block is drawn as one bar with hatched gaps. Planned end is the end of the last working minute used. |
| R4 Machine status | Only machines with status Available are used. A machine set to Under maintenance or Retired keeps its existing operations flagged as Unscheduled the moment the status is saved. |
| R5 Group | An operation may run only on a machine in its routing step's Machine Group. |
| R6 Speed | Machine minutes = planned minutes divided by the machine's speed_factor and by its OEE (oee_pct ÷ 100), rounded up to the next whole minute. Planned minutes are setup_applied_min plus run minutes (22.6), so OEE stretches setup as well as run (D21). Waiting minutes (23.3) are not stretched. |
| R7 Operators | Each operation needs its crew (22.9). For every crew row the required number of people must be available for the whole block of the operation, including the waiting minutes of an overlapped step (D26). Only the routing step's skill counts; the machine's own skill is information (D23). **Pool mode:** the people booked at the same time for one skill in one shift must not exceed the pool capacity (4.7). **Named mode:** each person must not be on leave, must be inside their own shift calendar for the whole block, must hold the skill at or above min_skill_level (Operator rows) and must have no overlapping assignment. When an operation continues across shifts, in Named mode the same person continues when available, otherwise another person may take over at the shift boundary (D27; one Assignment row per person per shift); in Pool mode the headcount is checked per shift. |
| R8 Material | Material is time-phased by stage (Section 24.4). The requirement rows of all batches are sorted by needed_by. A row is Covered if stock on hand plus open receipts dated on or before needed_by, minus the rows already covered before it, is at least its quantity; Covered by incoming if it needed a receipt to reach that; otherwise Short. A Short row reserves nothing. |
| R9 Frozen window | The automatic scheduler must not change an operation whose planned start is within the frozen window (Setting frozen_window_hours, default 24) or that is Running, Paused or Completed. |
| R10 Lock | A locked operation is never moved by the automatic scheduler. A planner may still move it by hand. |
| R11 Forward scheduling | The automatic scheduler plans forward from the later of now and the earliest allowed start. The earliest allowed start of the first operations of a batch is the order confirmation time. |
| R12 Late | A batch is late if the planned end of its last operation (every end step) plus the item's lead_time_buffer_min is after the batch due date at 23:59 IST. The job is late if any batch is late. |
| R13 At risk | A batch is At risk if it is not late and any of these is true: planned finish is within at_risk_buffer_hours (default 8 working hours) before the due date; any material is Short; any operation has fewer operators than needed; the batch is in the Red buffer zone (R26). A line or order is At risk if any of its batches is. |
| R14 Priority order | When two operations compete for a machine, the scheduler orders them by: (1) order priority Urgent, High, Normal, Low; (2) earlier batch due date; (3) customer priority class A, B, C; (4) earlier confirmation time; (5) lower order number. R24 applies first when the constraint is overloaded. |
| R15 Batch size | Each batch must be at least the item's min_batch_qty, unless it is the only batch. |
| R16 Objective | The optimiser minimises, in this order of weight: total lateness in hours (1000 per hour), operations with Short material (500 each), operations without enough operators (500 each), machine changes of one batch between consecutive operations of one machine group (20 each), setup time (w_setup, 10 per setup hour, five times as much on the constraint), idle gaps (w_idle, 5 per hour on ordinary machines; w_constraint_idle, 200 per hour on the constraint), and total completion time of all jobs (1 per hour). The weights are Settings keys so Admin can change them. Waiting minutes of overlapped steps cost w_wait_constraint (default 10 per hour) on the constraint and w_wait (default 2 per hour) on other machines (D42). |
| R17 Recalculation triggers | The Live schedule's predicted dates, statuses, flags and alerts must be recomputed within 5 seconds after any of: an operation is moved, locked or unlocked; an operator assignment changes; downtime or extra time is added or removed; a leave is entered; stock or expected receipts change; progress is recorded; an order is confirmed, released, held, resumed, cancelled or its due date changes; a batch plan, custom routing or BOM changes; a flag is set or cleared; a planning proposal is saved. |
| R18 Past | An operation cannot be scheduled to start before now (rounded down to the snap size) unless it already has actual_start. |
| R19 Constraint first | The constraint is planned before every other resource (Section 26.4). |
| R20 Subordination | Upstream operations are planned backward from the constraint, downstream and unconstrained operations forward (Section 26.4). |
| R21 Constraint protection | Idle time, setups and the operators of the constraint are protected (Section 26.4). |
| R22 Campaign setup | Back-to-back operations of the same step and item on one machine pay the repeat setup (Section 25.4). On a machine group with setup_by_family, setup is paid only when the setup family changes (25.4, D32). |
| R23 Batch independence | Each batch is scheduled as its own set of operations; R14 uses the batch due date (Section 25.4). |
| R24 Throughput priority | On an overloaded constraint the Setting constraint_priority_rule orders the work (Section 26.4). |
| R25 Rope | A batch goes to the floor at its planned release date (Section 26.5). One working day before the first operation starts (D37). |
| R26 Buffer zones | Green, Yellow and Red zones from buffer penetration (Section 26.6). |
| R27 Available to plan | Which operations can be planned on a machine in the Planning Workspace (Section 30.8). |
| R28 Suggested plan | How the suggestion for one machine is made (Section 30.8). |
| R29 Save validation | What is re-checked when a proposal is saved (Section 30.11). |
| R30 What saving writes | Operation Schedule rows, assignments, status Scheduled, not locked, plan_source, audit (Section 30.11). |
| R31 Split suggestion | When an operation is suggested for running on several machines of one group, and how the planner confirms it (Section 25.8). |
| R32 Split by material | Starting part of a lot with the material on hand and the rest after the receipt (Section 24.8). |

## 6. Global layout and navigation

### 6.1 Page frame

Every screen after login has a **top bar** (56 px high), a **left menu** (240 px wide, collapsible to 64 px icons), and a **content area**.

**Top bar, left to right:**

| Element | Behaviour |
| --- | --- |
| Menu toggle button (three lines) | Collapses or expands the left menu. State is remembered per user. |
| Product name 'Production Planner' | Click goes to Dashboard. |
| Global search box | Placeholder 'Search orders, jobs, machines, items'. Press / anywhere to focus. Typing 2 or more characters shows up to 10 matches grouped by Orders, Jobs, Machines, Items. Enter or click opens the match (an order opens the Order View, a machine opens the Machine View, a job opens its order, an item opens the item master). Escape closes. |
| Scenario switcher | A dropdown showing the current scenario name with a coloured dot (green for Live, purple for any other). Options: every scenario, then a divider, then **New scenario...**. Choosing a scenario reloads the schedule data on the current screen. When a non-Live scenario is selected, a purple banner under the top bar reads 'You are working on a copy called <name>. Changes here do not affect the shop floor.' with buttons **Compare with Live**, **Publish to Live** and **Discard scenario**. |
| Alerts bell | Shows a red count of unacknowledged Critical alerts and a grey count of Warnings. Click opens the Alerts drawer (Section 18). |
| Help button (question mark) | Opens the shortcuts list. |
| User menu (initials in a circle) | Items: My profile, Change password, Sign out. |

**Left menu items, in order:** Dashboard, Planning, Machine View, Order View, Schedule Board, Constraint and Buffers, Orders, Materials, People, Metrics, Alerts, Masters (sub-items: Customers, Items and BOMs, Routings, Routing templates, Machines, Departments, Calendars, Employees and Skills, Stock and Purchases), Settings, Audit Log. Items the user's role cannot open are not shown.

### 6.2 Common components

| Component | Specification |
| --- | --- |
| Status chip | A rounded label with 12 px text. Colours: Green 'On track', Amber 'At risk', Red 'Late', Purple 'No operator', Blue 'Running', Grey 'Unscheduled' or 'On hold', Black 'Completed'. The same chip colours are used for operations, jobs, lines and orders. |
| Data table | Sticky header, column sorting by clicking a header (first click ascending, second descending, third clears), a column chooser button at the top right of the table, a **Export CSV** button, row count at bottom left, pagination at bottom right with page sizes 25, 50, 100. Tables with more than 100 rows must use server-side paging. |
| Filter bar | Above tables. Each filter is a dropdown with search. A **Clear filters** link appears when any filter is set. Filters are remembered per user per screen. |
| Empty state | A centred line of plain text that says what is missing and one button that fixes it, for example 'No operations are planned on this machine in these dates.' with the button **Plan an operation here**. |
| Loading | Skeleton rows or blocks, never a blank screen. If a request takes more than 10 seconds, show 'This is taking longer than usual' with a **Retry** button. |
| Error | A red banner at the top of the content area with what failed, the reason, and a **Retry** button. Validation errors are shown next to the field in red text. |
| Unsaved changes | Forms that have been edited show a confirm dialog 'Discard your changes?' with **Keep editing** and **Discard** if the user leaves. |

### 6.3 Keyboard shortcuts

/ focus search. G then M Machine View. G then O Order View. G then S Schedule Board. G then P Planning Workspace. G then C Constraint and Buffers. T jump to Today on any timeline. [ and ] move the timeline back or forward by its visible range. Ctrl+Z undo the last schedule move (up to 20 moves in this session). Ctrl+Shift+Z redo. Esc close the open drawer or dialog.

### 6.4 Visual design rules

These rules apply to every screen. The wireframes in 09_Wireframes.html show the layout; this section fixes the look. The density rule is D62; the languages are D63.

| Element | Rule |
| --- | --- |
| Type | System UI font stack for English; the Operator screen adds a font with Devanagari and Bengali glyphs. Base size 13 px on planning screens (14 px on the Operator screen, 16 px for its buttons). Numbers in tables use tabular figures and are right-aligned. |
| Density (D62) | Table rows 28 px, Gantt rows 32 px, cell padding 4 px by 8 px, no decorative white space. The Operator screen keeps targets of at least 48 px. |
| Status colours | One meaning per colour on every screen: green = on track or ready; amber = at risk, material short or near-constraint; red = late, short or violated; purple = needs a crew or operator; grey = completed or not working. Never colour alone: every colour comes with a word or icon (for example Late, At risk, Short). |
| Buffer zones | Green, Yellow and Red chips as in 26.6, with the percentage in the tooltip. |
| Gantt blocks | Neutral fill by default; a coloured left edge shows the product division. A red border means late or violated; a dashed hatched block is a proposal, downtime or a non-working gap. Parts of a split carry the label Part n of m. Links are thin lines with the type written at the arrow (FS, SS, FF, OVERLAP, SS+FF). |
| Contrast and focus | Text contrast at least 4.5 to 1 in light and dark mode. Every control is reachable by keyboard with a visible focus ring (Appendix D). |
| Theme | Light and dark follow the operating system. The Operator screen is high contrast in both. |
| Messages | Exact texts are those of this document. Errors say what is wrong and what to do. Toasts last 4 seconds; errors stay until closed. |
| Icons | Outline icons only, always with a text label on buttons; icon-only buttons have a tooltip and an aria-label. |

## 7. Machine View

Route /machines (opens the last machine used, or the first machine in the list) and /machines/<machine_code>.

Purpose: choose one machine and see everything planned on it, with the orders, operators and materials behind each block.

### 7.1 Header controls

| Control | Behaviour |
| --- | --- |
| Machine selector | A searchable dropdown listing all active machines grouped by Machine Group. Each row shows a status dot (green Available, amber Under maintenance, grey Retired), the machine code and name, and the load percentage of the next 7 days. Choosing a machine changes the URL and reloads the screen. |
| Previous machine and Next machine arrow buttons | Move to the previous or next machine in the selector's order. Disabled at the ends. |
| Range buttons | A button group: **Day**, **Week**, **2 Weeks**, **4 Weeks**. Default Week. Changes the visible time range of the timeline. |
| Date box and **Today** button | The date box opens a calendar. Choosing a date makes it the first day shown. **Today** sets the first day to today. |
| **Add downtime** button | Opens the Add Downtime dialog (7.6). Visible to Planner, Production Supervisor. |
| **Auto-plan this machine** button | Runs the optimiser for operations on this machine only (7.7). Visible to Planner. |
| **Print day plan** button | Opens a printable page for the chosen date: machine name, a table of operations with times, operator names, material status, and a blank column for the supervisor's signature. A **Print** button on that page calls the browser print dialog. |
| **Export CSV** button | Downloads the queue table (7.3) for the visible range. |

### 7.2 Machine summary strip

A row of 8 cards under the header. Each card has a label, a value and, where stated, a small note.

| Card | Value | Formula or source |
| --- | --- | --- |
| Status | Chip with machine status and, if downtime is active now, 'Down since 14:20' | Machine status and downtime |
| Load | Percentage | Booked machine minutes in the visible range divided by available working minutes in the visible range. Above 100 percent is impossible by rule R2 and so is shown as 100 percent with the note 'Overloaded'. Load for operations that could not be scheduled in the horizon is shown in the next card. |
| Booked / Available | 'Hh Mm / Hh Mm' | The two quantities in the Load formula. |
| Next free slot | Date and time | The earliest time at or after now that is not covered by an operation, within working time, with at least 30 minutes free. |
| In queue | Number | Operations with status Scheduled or Ready on this machine, not yet completed. |
| Late | Number, red if above 0 | Operations here whose batch is late by rule R12. |
| Downtime | 'Hh Mm' | Downtime minutes in the visible range that fall inside working time. |
| OEE (last 7 days) | Percentage | Availability × Performance × Quality as defined in Section 13.5. Shows a dash when there is no completed operation in the period. |

### 7.3 Timeline and queue

The content area has two parts: the **Timeline** on top (about 60 percent of the height) and the **Queue table** below it. A draggable divider between them lets the user change their heights.

**Timeline layout.** The horizontal axis is time. The header shows day names and dates, and hours when the range is Day or Week. Three horizontal lanes share the axis:

| Lane | Content |
| --- | --- |
| Machine lane | One block per operation on this machine. Block colour is the status colour from 6.2. Text inside the block: order number, item name, quantity. Locked operations show a padlock icon. Non-working time (nights, Sunday, holidays) is a grey hatched background. Downtime is a red hatched block with its reason. A thin red vertical line marks the due date of any selected order. A blue vertical line marks now. |
| Operator lane | Directly below, aligned to the same axis. Under each machine block, show the initials and name of each assigned operator as small tags. If fewer operators are assigned than needed, show a purple tag 'Needs 1 more'. Clicking a tag opens the People tab of the drawer for that operation. |
| Material lane | Directly below. Under each machine block show a small dot: green 'Covered', amber 'Covered by incoming (expected <date>)', red 'Short by <qty> <uom>', blue 'Issued'. Hovering shows the list of materials with required, available and short quantities. |

**Block interactions.**

| Action | Result |
| --- | --- |
| Hover a block | Tooltip with order number, customer, item, quantity, planned start and end, operators, material status, due date, slack in hours (due date minus planned end). |
| Click a block | Selects it (blue outline) and opens the **Operation drawer** (7.4). Also highlights the matching row in the queue table. |
| Double-click a block | Opens the Order View for that order, on the Plan tab. |
| Drag a block left or right | Moves its start time. While dragging, the block shows a ghost position; the start and end time are shown in a floating label; the position snaps to the snap size. On drop the validator runs rules R1a to R1e, R2, R3, R7 and R8. If every rule passes, the move is saved immediately and a toast says 'Moved to <date time>' with an **Undo** link. If a rule fails, the block returns to its place and an error toast shows the first failing rule in words (see 7.5). A drag that would push the block into the frozen window or the past is refused with rule R9 or R18. |
| Drag a block onto the 'Move to another machine' panel | See 7.5. |
| Drag the right edge of a block | Not allowed. Duration comes from the routing. The cursor must not change to a resize cursor. |
| Right-click a block | A menu: **Open order**, **Lock** or **Unlock**, **Change operators**, **Move to another machine**, **Start now** (Supervisor only), **Unschedule**. |
| Scroll wheel with Ctrl held | Zooms between Day, Week, 2 Weeks and 4 Weeks. |
| Scroll wheel or trackpad | Scrolls the timeline horizontally. |

**Queue table columns, in order:** Seq (order of planned start on this machine, 1 upwards), Order no (link), Customer, Job no, Batch, Item, Operation (step code and name), Quantity and unit, Planned start, Planned end, Planned minutes, Operators (names, comma separated), Material (dot and text), Due date, Slack (hours, red if negative), Buffer % (with zone chip, Section 26.6), Status (chip), and an **Actions** column with a three-dot menu holding the same entries as the right-click menu. The default sort is Seq ascending. The filter bar has: Status, Division, Customer, Late only (toggle), Material short only (toggle).

Above the table, a toggle **Show completed** (off by default) includes operations completed in the visible range.

### 7.4 Operation drawer

Opens from the right, 480 px wide, over the content area. Header: operation name, order number, status chip, a close button (X). Four tabs:

**Overview tab.** Fields (read only unless stated): Order, Customer, Job, Item, Batch, Quantity, Operation and sequence, Machine, Planned start, Planned end, Planned minutes, Actual start, Actual end, Quantity done, Scrap, Due date, Slack. Buttons: **Lock** or **Unlock** (toggles locked; toast 'Locked' or 'Unlocked'), **Open order** (goes to Order View), **Unschedule** (confirm dialog 'Unschedule this operation? It will return to the unscheduled list.'; on Confirm the operation's machine and times are cleared and it appears in the Unscheduled panel of the Schedule Board).

**Material tab.** A table: Material, Required, In stock, Reserved for this job, Incoming (with expected date), Short, Status. A line below the table: 'Needed by <planned start>'. Buttons: **Request purchase** (visible to Planner and Purchase Executive; opens the Purchase Request dialog, see 11.6), **Request issue** (visible to Planner; sends an issue request to the Store Keeper's task list and shows a toast 'Issue request sent to Store').

**People tab.** Lists assigned operators with name, skill level, shift. Below, a section **Change operators** with a list of eligible operators (skill, no overlapping assignment, not on leave) sorted by fewest assigned hours in the visible range, each with an **Assign** button; each assigned operator has a **Remove** button. Buttons never allow an assignment that breaks rule R7; ineligible operators appear in a collapsed section 'Not available' with the reason beside each (for example 'On leave 12-Dec to 14-Dec', 'Already on OP-0042 at that time', 'Skill level 1, needs 2').

**History tab.** A reverse-chronological list from the Audit Log and Progress Log for this operation: who moved it, from where to where, when; started, paused, completed events; quantity updates.

### 7.5 Move to another machine

A collapsible panel on the left edge of the timeline titled **Move to another machine** lists every other Available machine in the same Machine Group, each with its load percentage and next free slot. The user can either drag a block onto a machine row in this panel, or choose **Move to another machine** from the block menu, which opens a dialog with the same list, a radio button for each machine, a date and time box ('Start at', default: the earliest time that passes all rules on that machine), and the buttons **Cancel** and **Move**. On Move the validator runs; on success the block leaves this machine's timeline and a toast says 'Moved to <machine> at <date time>' with an **Undo** link.

**Validation messages, exact text:**

| Rule broken | Message |
| --- | --- |
| R1a | 'This operation cannot start before <previous operation name> finishes at <date time>.' |
| R1b | 'This operation cannot start before <previous operation name> starts at <date time>.' |
| R1c | 'This operation cannot finish before <previous operation name> finishes at <date time>.' |
| R1d | 'Only <n> units of <previous step name> will have arrived by <date time>. This operation cannot start before <date time>.' |
| R2 | 'Overlaps <order no> on <machine>. Move that one first or choose another time.' |
| R3 | 'No working time at the chosen start. The next working time starts at <date time>.' |
| R5 | 'This operation needs a <machine group name>. <machine name> is a <its group>.' |
| R7 | 'Not enough operators with <skill name> level <n> at this time. Short by <k>.' (A planner can still force the move; see below.) |
| R8 | 'Material short: <item name> needs <qty> <uom>, <qty> available.' (A planner can still force the move; see below.) |
| R9 | 'This starts inside the frozen window (next <h> hours). Ask a Production Supervisor to approve.' |
| R18 | 'Start time is in the past.' |

Rules R1a to R1e, R2, R3, R5, R18 are **hard**: the move is refused. Rules R7 and R8 are **soft**: the dialog shows the message with the buttons **Cancel** and **Move anyway**; choosing Move anyway saves the move and raises the matching alert (Section 18). Rule R9 is hard for Planner and may be overridden by Production Supervisor with a confirm dialog 'Move inside the frozen window?' and a mandatory Reason text box (at least 5 characters).

### 7.6 Add downtime dialog

Fields: Reason (dropdown: Breakdown, Planned maintenance, Power cut, No operator, Other; mandatory), Start (date and time; mandatory; defaults to now), End (date and time; mandatory; must be after Start), Note (text 200; optional). Buttons: **Cancel**, **Save**. On Save the machine's timeline shows the downtime, and every operation overlapping the downtime is flagged with a banner in the drawer 'Overlaps downtime'. The dialog then shows a second step: 'N operations are affected. Re-plan them now?' with buttons **Leave as is** and **Re-plan affected operations**. Re-plan runs the optimiser limited to the affected operations (respecting the frozen window and locks) and shows a summary 'Moved N operations. Late jobs before: A, after: B.' A downtime can be edited or deleted by clicking its red block, which opens the same dialog with an extra **Delete** button (confirm dialog 'Delete this downtime?').

### 7.7 Auto-plan this machine

Clicking **Auto-plan this machine** opens a dialog with a short summary ('N operations will be re-sequenced. Locked operations and operations inside the frozen window stay where they are.'), a checkbox **Allow moving to other machines in the same group** (default off), and the buttons **Cancel** and **Run**. Run calls the optimiser (Section 15.1) restricted to this machine's unlocked operations. When it finishes, a result dialog shows a before and after table (Late operations, Material short, Operators short, Machine load percent) and the buttons **Discard** and **Apply**. Apply saves the new times. Discard throws the result away. If the user is in the Live scenario, the result dialog also has a link **Try this in a scenario** that creates a new scenario with the result applied.

## 8. Order View

Route /orders (opens the order last viewed, or the most urgent open order) and /orders/<order_no>.

Purpose: choose one order and see its complete plan and every detail about it.

### 8.1 Header

| Control | Behaviour |
| --- | --- |
| Order selector | A searchable dropdown that searches by order number, customer name, customer PO number and item name. Each result row shows order number, customer, due date, status chip. A toggle inside the dropdown, **Open orders only** (on by default), hides Despatched, Closed and Cancelled orders. |
| Previous order and Next order arrows | Move through the list currently shown in the Orders screen with its filters, so the planner can walk through the late orders one by one. Disabled at the ends. |
| Status chip | The order status from 5.1. |
| Priority dropdown | Urgent, High, Normal, Low. Changing it asks nothing and saves, then runs the R17 recalculation. Visible as editable to Planner and Sales Coordinator. |
| Action buttons | Described in 8.6. |

### 8.2 Order summary strip

| Card | Value | Formula |
| --- | --- | --- |
| Customer | Name and priority class |  |
| Dates | Order date, Confirmed date, Due date (the earliest line due date), Predicted finish (the latest planned end of any operation, plus buffer) |  |
| Days to due | Number; negative in red | Due date minus today, in calendar days. |
| Order-to-despatch so far | 'N days' | If not despatched: today minus confirmed_at, in calendar days (day count, rounded down). If despatched: last despatch date minus confirmed_at. |
| Progress | Percentage and bar | Completed planned minutes of all operations divided by total planned minutes of all operations. |
| Capital blocked today | ₹ amount | Section 13.3. |
| Health | Status chip | Late if any line is late; At risk if any line is At risk; otherwise On track. |

### 8.3 Tabs

The tab bar has: Plan, Lines and Jobs, Batches (Section 25.6), Materials, People, Progress, Cost and Capital, Despatches, History and, for Custom orders, Routing (after Plan). The Routing tab shows the graph preview of each line's routing (Section 22.4) and a button Edit routing (Planner and Admin; allowed until the first operation of the line starts). The selected tab is part of the URL (for example /orders/ORD-2026-0042?tab=materials).

#### 8.3.1 Plan tab

A Gantt chart. One **swimlane group** per Order Line (collapsible with a chevron), containing one **row per operation** in routing order. Each row has a left label (operation name, machine name) and a bar on the time axis. The bar shows the planned start to planned end, filled in proportion to the completed share, and coloured by status. Thin arrows connect an operation's end to the next operation's start. A red vertical line shows the line's due date. A blue line shows now. A small truck icon at the right end of each line shows the planned despatch date, which is the planned end of the last operation plus buffer plus the Setting despatch_prep_days (default 1 working day). Above the chart: the same range buttons and Today button as 7.1, and a toggle **Show other orders on the same machines** (off by default) which draws other orders' operations as faint grey bars on the same machine rows, so the planner can see what the order is competing with.

| Interaction | Result |
| --- | --- |
| Hover an operation bar | Tooltip: operation, machine, start, end, operators, material status, slack. |
| Click an operation bar | Opens the Operation drawer (7.4). |
| Drag an operation bar horizontally | Same validation and messages as 7.3. Moving an operation earlier than its predecessor allows is refused by R1a to R1e. Moving it later does not move its successors; successors that now violate R1 are marked with a red outline and the toast says 'N later steps now start too early. Re-plan this order to fix them.' with a button **Re-plan order**. |
| Click the machine name in a row label | Opens the Machine View for that machine, with the timeline scrolled to this operation. |
| Click a line's chevron | Collapses or expands the line. |

#### 8.3.2 Lines and Jobs tab

Table, one row per Order Line, columns: Line no, Item code, Item name, Quantity, Unit, Due date, Job no, Job status, Batches (count), Planned finish, Slack (days), Despatched quantity, Health (chip). Clicking a row expands it to show its operations in a nested table (Seq, Operation, Machine, Planned start, End, Operators, Material, Status). Row buttons: **Split batch** (8.7), **Edit due date** (opens a dialog with a date box and a Reason text box; the new date must not be before the order date; on Save the R17 recalculation runs), **Open BOM** (opens the item's BOM in a drawer, read only).

#### 8.3.3 Materials tab

One table for the whole order: Material code, Name, For line, Required, Allocated, Issued, Short, Needed by, Status (Covered, Covered by incoming, Short, Issued), Expected receipt date (if incoming). Totals row at the bottom shows total required value in ₹ (required quantity times standard cost) and total issued value. Buttons: **Request purchase for shortages** (creates one purchase request per short material, see 11.6; disabled when nothing is short), **Request issue for ready jobs** (sends an issue request for all materials of all operations whose predecessor operations will be complete within the next 24 hours), **Export CSV**.

#### 8.3.4 People tab

Table: Operation, Machine, Planned start, Planned end, Operators needed, Assigned (names), Skill needed (name and level), Status (Complete, Short by N). A summary line: 'Total planned labour: N hours; estimated labour cost ₹X' where cost is the sum over operations of planned hours × operators needed × the assigned employee's hourly_cost_paise. A button **Auto-assign missing operators** fills only the missing assignments using the rules of R7 and the lowest booked hours first, then shows a toast 'Assigned N operators. M still short.'

#### 8.3.5 Progress tab

Table of Progress Log rows for the order, newest first: Time, Operation, Event, Operator, Quantity done, Scrap, Note. Above it, per-line progress bars: quantity completed at the last operation divided by line quantity. A button **Add progress entry** (Production Supervisor and Planner) opens a dialog: Operation (dropdown of the order's operations), Event (Started, Paused, Resumed, Completed, Quantity update), Time (defaults to now), Quantity done, Scrap, Note; Save validates that the event is allowed from the operation's current status (Scheduled or Ready to Started; Running to Paused or Completed or Quantity update; Paused to Resumed).

#### 8.3.6 Cost and Capital tab

Section 13.3 defines every number. The tab shows: a table by day of Capital blocked (columns as in the binding column list of Section 13.3); the headline figures **Average capital blocked**, **Peak capital blocked** and its date, **Capital-days**, and **Cost of capital** (all for this order from first issue to today or to the last despatch); and a stacked bar chart of the three components by day.

#### 8.3.7 Despatches tab

Table: Despatch no, Date, Vehicle, Lines and quantities, Note. Button **Record despatch** (Section 10.6).

#### 8.3.8 History tab

All audit log entries for this order, its lines, jobs, operations and despatches in reverse order, with filters for User and Type.

### 8.4 Stage timeline strip

Above the tabs, a horizontal strip shows the order's stages and the elapsed calendar days between them: **Confirmed** to **Released** to **First operation started** to **Last operation completed** to **Despatched**. Each stage shows its date or 'Pending', and the gaps are labelled 'N days'. These are the four components of the order-to-despatch period (Section 13.2).

### 8.5 Order health panel

A panel on the right of the Plan tab, 320 px wide, collapsible, lists reasons the order is Late or At risk, one per line, each with a button that does something about it: 'Material short: Coil 0.5 mm by 300 kg' with **Request purchase**; 'Operation Press brake has 0 of 1 operators' with **Assign operator**; 'Finish predicted 3 days after due date' with **Re-plan order**; 'Machine Roll former has downtime on 12-Dec' with **Open machine**.

### 8.6 Order action buttons

| Button | Visible and enabled when | What it does | Success message and errors |
| --- | --- | --- | --- |
| **Confirm** | Status Draft; Planner, Sales Coordinator, Admin | Validates that the order has at least one line, every line has an item and a valid due date, and every line has a routing and BOM or is flagged Route pending or BOM pending (Sections 30.3 and 30.4). Sets confirmed_at to now and the status to Confirmed, then creates a Job per line, the Batches (Section 25), unscheduled Operations from the routing and Material Requirement rows from the BOM. A Route pending line gets no operations; a BOM pending line gets no requirement rows. | 'Order confirmed.' Error lists each failing line, for example 'Line 2: routing is not defined. Define it or mark it Route pending.' |
| **Release** | Status Confirmed; Planner, Admin | Opens the Release dialog (Section 30.3): each line with its plan state and flags, the checkbox **Release ready lines only** (default off) and the checkbox **Plan unplanned operations first** (default off). Without the first checkbox, release is refused for any line that is Route pending, BOM pending or not fully planned. If a released line has short material, a confirm dialog asks 'N operations have short material. Release anyway?'. Releasing hands the plan to the shop floor; batches go to the floor by the rope (Sections 25.5 and 26.5). Status becomes Released. | 'Order released.' Errors: 'Line <n> is not planned.', 'Line <n> is waiting for its route.', 'Line <n> is waiting for its BOM.', 'Order is on hold.' |
| **Put on hold...** | Status Draft, Confirmed, Released, In production; Planner, Sales Coordinator, Admin | Opens the dialog of Section 30.4.4: Reason, Note, Until I resume or Until a date, Keep planned slots. Sets On hold and records the earlier status. Running operations may finish; operations not started are unscheduled unless Keep planned slots is ticked; the order is excluded from planning and release. | 'Order put on hold till <date>.' or 'Order put on hold.' |
| **Change hold date** | Status On hold; same roles | Opens the same dialog with the current values. | 'Hold date changed.' |
| **Resume** | Status On hold; same roles | Confirm dialog 'Resume order <no>?'. Restores the earlier status; operations that were unscheduled appear in Yet to plan with the chip 'Needs re-plan' (Section 30.4.4). | 'Order resumed.' |
| **Flags** | Always | Opens the flags popover of Section 30.4.3. |  |
| **Expedite** | Released or In production; Planner | Opens a dialog: New priority (fixed as Urgent), Reason (mandatory). On Save the priority is set to Urgent and the order is re-planned with rule R14 giving it first place, never moving frozen or running operations. The result dialog lists which other orders moved and by how many hours (the Impact list). | 'Order expedited. N other operations moved.' |
| **Re-plan order** | Released or In production; Planner | Runs the scheduling procedure (Section 26.4, or 15.1 when there is no constraint) for this order's unlocked, not-frozen operations only, showing the before and after dialog of 7.7. | 'Order re-planned.' |
| **Record despatch** | Status Ready to despatch or Partly despatched; Store Keeper, Planner | Opens the dialog in 10.6 (one row per batch). |  |
| **Close** | Status Despatched; Finance | Confirm dialog. Sets Closed. | 'Order closed.' |
| **Cancel** | Status Draft, Confirmed, Released, On hold; Planner | Confirm dialog with mandatory Reason. Cancels jobs and operations, releases reserved material, and keeps material issued as a quantity visible in the Materials tab with the tag 'Issued, order cancelled'. Cannot cancel when any operation has started; the message is 'Production has started. Put the order on hold instead, or ask an Admin.' | 'Order cancelled.' |
| **Print job card** | Always | Opens a printable page per Job and batch: order, customer, item, quantity, due date, the operation list with machine, planned time, operators, material list with quantities, and a barcode of the batch code. |  |
| **Export** (menu) | Always | Items: Order summary PDF, Plan CSV, Materials CSV. |  |

### 8.7 Split batch dialog

Opened from the Lines and Jobs tab. Shows the job's batches with their quantities. Fields: Split off quantity (number greater than 0 and less than the quantity of the selected batch; and each resulting batch must satisfy R15). Buttons: Cancel, Split. On Split a new Batch with the entered quantity is created with copies of the operations that are not yet started; the original batch's quantity is reduced; both are scheduled by the auto-scheduler. A Merge batches link is available when two batches have no started operations. Merging adds quantities and removes the second batch's operations. Before Release, batches are created with Plan batches (Section 25.3); after Release this dialog is the only way to split a batch, and a split copies the due date of the source batch.

## 9. Schedule Board

Route /schedule. Purpose: see and change the plan of every machine at once, handle unscheduled operations, and work with scenarios. The Machine View and Order View read the same data; a change made in one appears in the others within 2 seconds.

### 9.1 Layout

| Area | Content |
| --- | --- |
| Filter bar (top) | Division, Machine Group, Customer, Order (search), Status, **Late only** toggle, **Material short only** toggle, **Colour by** dropdown (Status, Division, Customer, Material). Range buttons Day, Week, 2 Weeks, 4 Weeks, date box and Today as in 7.1. |
| Timeline (centre) | One row per machine, grouped under a collapsible heading per Machine Group. The row label shows the machine code, name and load percentage for the visible range. Blocks look and behave exactly as in 7.3 except that the operator lane and the material lane are replaced by two small marks on each block: a coloured dot for material (same colours as 7.3) and a person icon with the number of assigned operators over the number needed, in purple when short. |
| Unscheduled panel (bottom, collapsible) | A table of all operations without a machine in the current scenario: Order no, Customer, Item, Operation, Machine group, Planned minutes, Due date, Earliest start. Rows can be dragged onto a machine row on the timeline. |
| Toolbar (above timeline, right side) | Buttons described in 9.2. |

### 9.2 Toolbar buttons

| Button | Enabled when | Behaviour |
| --- | --- | --- |
| **Undo** and **Redo** (arrows) | There is something to undo or redo in this session | Same as Ctrl+Z and Ctrl+Shift+Z. Each undo restores one schedule move or one assignment change. Undo is limited to 20 steps and is cleared on page reload. |
| **Auto-plan all** | Planner | Opens the dialog of 7.7 with the wording 'N operations will be re-planned across all machines.' and an extra field **Plan only operations of** (dropdown: All orders, Late orders only, Selected group). Results dialog identical to 7.7. |
| **Lock selected** and **Unlock selected** | One or more blocks selected | Sets locked on all selected operations. Selection is made by clicking a block, then Shift-click to add, or by dragging a rectangle on an empty area of the timeline. |
| **New scenario** | Planner | Opens the New Scenario dialog (9.3). |
| **Compare** | A non-Live scenario is selected | Opens the Compare dialog (9.4). |
| **Publish to Live** | A non-Live scenario is selected; Planner | Opens the Publish dialog (9.5). |
| **Discard scenario** | A non-Live scenario is selected; Planner | Confirm dialog 'Discard scenario <name>? This cannot be undone.' On Confirm the scenario and its schedule rows are deleted and the Live scenario is selected. |
| **Export** | Always | Menu: Schedule CSV (one row per operation with machine, start, end, operators), Gantt PDF (the visible range, landscape A3). |

### 9.3 New scenario dialog

Fields: Name (mandatory, 2 to 40 characters, unique among scenarios), Based on (dropdown, default Live; may be any existing scenario), Note (optional, 200 characters). Buttons **Cancel** and **Create**. Create copies every Operation Schedule row and Assignment row of the source into the new scenario and selects it. Refuse with 'You already have 5 scenarios. Discard one first.' if five non-Live scenarios exist.

### 9.4 Compare dialog

A two-column table, Live on the left and the selected scenario on the right, with a third column 'Change': Late jobs, At-risk jobs, Operations with Short material, Operations short of operators, Average machine load, Predicted finish of the last job, Average predicted order-to-despatch days of open orders (predicted despatch date minus confirmed date), Total predicted capital-days of open orders (formula 13.3 using planned dates). Below the table, a list **Operations that differ** (Order no, Operation, Live machine and start, Scenario machine and start). Button **Close**.

### 9.5 Publish dialog

Shows the same summary as 9.4. If any Live operation has changed since the scenario was created, a yellow notice reads 'Live has changed since this scenario was created. N operations differ.' with a radio choice: **Keep Live's changes for operations that changed in Live** (default) or **Overwrite Live with this scenario**. Operations that are Running, Paused or Completed are never overwritten. Buttons **Cancel** and **Publish**. On Publish the Live rows are replaced as chosen, one Audit Log entry per changed operation is written with action Schedule, the scenario stays open and is marked 'Published <date time>', and a toast says 'Published N operation changes to Live.'

## 10. Orders

Route /orders/list (menu item **Orders**). Purpose: create, import, find and bulk-manage orders.

### 10.1 List

A data table with one row per order. Columns: Order no (link to the Order View), Customer, Customer PO, Order type, Division, Order date, Confirmed date, Due date (earliest line), Predicted finish, Buffer (the worst batch zone, Section 26.6), Days to due, Lines (count), Value (₹, sum of quantity × unit price for lines that have a price), Priority, Status, Health (chip). Default sort: Health (Late, At risk, On track), then Due date ascending. Filter bar: Status (multi-select), Health, Division, Customer, Priority, Order type, Buffer zone, Order date range, Due date range, search box (order no, PO no). Row checkbox on the left and a header checkbox that selects the rows on the current page. Header buttons: **New order**, **Import orders**, and, when rows are selected, a **Bulk actions** menu with **Release selected**, **Hold selected**, **Export selected**. Bulk actions run the same validation as the single-order buttons and then show a result dialog listing for each order 'Done' or the error text.

### 10.2 New and edit order form

Route /orders/new and /orders/<order_no>/edit. Editing is allowed in status Draft for all fields; in Confirmed and Released only Priority, Remarks, Customer PO, Advance received, and line Due date are editable; in later statuses the form is read only.

**Header fields:** Customer (searchable dropdown, mandatory), Customer PO number, Order date (default today, mandatory), Division (default from the first line's item, mandatory), Priority (default Normal), Advance received (₹, optional), Remarks.

**Lines grid:** one row per line with columns Line no (automatic), Item (searchable dropdown of FG and SFG items, mandatory), Quantity (mandatory, greater than 0, up to 3 decimals), Unit (read only), Due date (mandatory, date box), Unit price (₹, optional), and a delete icon (trash) at the row end. Below the grid: **Add line** button (adds an empty row and puts the cursor in its Item box) and, when more than one line exists, a **Copy due date to all lines** link that takes the first line's due date.

When the user picks an item, the row shows under it, in grey, 'Routing: 4 steps, about N h machine time; BOM: M materials'. If the item has no routing or no BOM the grey text is red 'No routing' or 'No BOM' and the line is flagged Route pending or BOM pending when the order is confirmed (Section 30.3).

**Promise date helper.** Next to each line's due date there is a link **Check earliest date**. Clicking it calls the engine (Section 15.2), which plans the line on a temporary copy of the Live schedule without saving anything, and shows a small dialog: 'Earliest finish: <date>. Earliest despatch: <date>. Limiting factor: <machine group name | material <item> | operators>.' Buttons: **Use this date** (copies the earliest despatch date into the Due date) and **Close**.

**Buttons at the bottom:** **Cancel** (confirm dialog if edited), **Save draft** (saves and stays; toast 'Draft saved.'), **Save and confirm** (saves, then performs Confirm as in 8.6).

### 10.3 Import orders

The **Import orders** button opens a dialog with a link **Download template** (an .xlsx file with a sheet named Orders and these columns: customer_code, customer_po_no, order_date, priority, item_code, qty, due_date, unit_price, advance_received; rows with the same customer_code, customer_po_no and order_date become one order with several lines), a file chooser (.xlsx or .csv, maximum 5 MB), and the buttons **Cancel** and **Check file**. Check file shows a preview table of the rows with a status per row (OK or the error: 'Unknown customer code', 'Unknown item code', 'Quantity must be greater than 0', 'Due date before order date') and a count line 'N rows OK, M rows with errors'. Buttons: **Back**, **Import valid rows** (creates Draft orders for the valid rows only and shows 'Created N orders.'), **Download error rows** (an .xlsx with the failed rows and their error text).

### 10.4 Order numbering

Order numbers are generated as ORD-<year>-<4-digit running number> with the running number reset on 1 January. The number is allocated when the Draft is first saved. A number is never reused even if the draft is deleted.

### 10.5 Despatch planning list

A tab on the Orders list called **Due for despatch**, listing order lines that are completed and not fully despatched, or whose planned despatch date is within the next 7 days. Columns: Order no, Customer, Item, Quantity ready, Quantity despatched, Planned despatch date, Due date, Days waiting (today minus the date the last operation completed). Row button **Record despatch**.

### 10.6 Record despatch dialog

Opened from the Order View, the Orders list, or the Due for despatch tab. Fields: Despatch date (default today, mandatory, not in the future), Vehicle number, Note, and a lines table with one row per batch: Item, Batch, Due date, Batch quantity, Already despatched, Ready to despatch (good output of the batch's end steps, the smallest of them when there are several, minus already despatched), **This despatch** (number box, default equal to Ready to despatch, may be 0, must not exceed Ready to despatch). At least one line must have a quantity above 0. Buttons **Cancel** and **Save despatch**. On Save a Despatch with a number DSP-<year>-<4 digits> is created, the order status is updated by the rules of 5.1, and a toast says 'Despatch <no> saved.' Only the Store Keeper and Planner roles can open this dialog. A saved despatch can be edited or deleted only by an Admin; the Despatches tab shows an **Edit** and a **Delete** button to Admins only, and each change is written to the Audit Log with a mandatory Reason.

## 11. Materials

Route /materials. Purpose: show whether material will be there when the plan needs it, and let Store and Purchase act.

### 11.1 Materials overview

A data table with one row per raw material (and semi-finished item that is purchased or stocked). Columns: Item code, Name, Unit, On hand, Reserved (allocated to jobs but not yet issued), Available (On hand minus Reserved), Incoming (open expected receipts, all dates), Required next 7 days, Required next 28 days, Projected balance in 28 days (On hand plus Incoming expected within 28 days minus all requirements within 28 days), First shortage date (the first date on which the running balance goes below zero, or a dash), Days of cover (On hand divided by average daily requirement of the next 28 days, one decimal), Status chip (Short if a first shortage date exists in 28 days; At risk if days of cover is below 7; OK otherwise). Filters: Status, Division (items used by jobs of that division), Search. Header buttons: **Import stock**, **Add stock adjustment**, **Export CSV**. Clicking a row opens the Item drawer (11.2).

### 11.2 Item drawer

Opens from the right, 520 px wide. Tabs: **Projection**, **Demand**, **Supply**.

- **Projection:** a table of dates from today to 28 days with columns Date, Opening balance, Receipts, Requirements, Closing balance; days with a negative closing balance are red. A line chart of the closing balance above the table.

- **Demand:** every requirement, with Order no, Job, Operation needing it, Needed by, Quantity, Status; each Order no is a link.

- **Supply:** On hand by store, and every open expected receipt with PO number, supplier, quantity, expected date, and an **Edit** button (Purchase Executive).

Buttons at the top: **Request purchase** (11.6) and **Add stock adjustment**.

### 11.3 Shortages tab

A second tab on the Materials screen named **Shortages**, listing every operation whose material status is Short or Covered by incoming, sorted by Needed by ascending: Needed by, Item, Short quantity, Order no, Customer, Due date, Expected receipt (if any), and a row button **Request purchase** (disabled when an open purchase request for that item already covers the shortage; the tooltip says which request). A header button **Request purchase for all** creates one purchase request per item with the total short quantity and the earliest Needed by.

### 11.4 Issue queue (Store Keeper)

A third tab named Issue queue, visible to Store Keeper and Planner. It lists material requirement rows, per batch and step, whose operation is due to start within the next 24 working hours (setting issue_lookahead_hours, default 24) and which are not fully issued: Job, Order no, Item, Required, Issued, To issue, Needed by, Store, On hand. Row buttons: Issue and Return. Rows are not offered before the batch's planned release date (Sections 24.5 and 26.5).

**Issue dialog:** Job (read only), Item (read only), Store (dropdown of stores holding the item), Quantity (default equal to To issue; must be greater than 0, must not exceed On hand in that store; may exceed To issue only with a mandatory Reason of at least 5 characters), Note. Buttons **Cancel** and **Issue**. On Issue: a Material Issue row is created with cost equal to quantity times the average cost of that store's stock balance; the stock balance is reduced; the requirement's issued quantity increases; when issued quantity reaches required quantity the status becomes Issued. Toast 'Issued <qty> <uom> of <item> to <job>.'

**Return dialog:** the same fields plus Reason (mandatory). A return creates a Material Issue row with a negative quantity and negative cost, increases the stock balance and reduces issued quantity.

### 11.5 Stock adjustments and import

**Add stock adjustment** dialog: Item (searchable), Store, Type (Count correction or Receipt), Quantity (for Count correction, the new counted quantity; for Receipt, the quantity received, greater than 0), Unit cost (₹, mandatory for Receipt; for Receipt the average cost is recomputed as (old quantity × old average + received quantity × unit cost) divided by new quantity), Reason (mandatory). Buttons **Cancel** and **Save**. Adjustments are Audit Log entries with before and after.

**Import stock** dialog: **Download template** (columns item_code, store, on_hand_qty, avg_cost), file chooser, **Check file**, preview with errors per row (unknown item, negative quantity, missing store), **Import valid rows** (overwrites the balance of each item and store listed and sets as_of to now), **Download error rows**. An import of expected receipts uses a second template tab named Receipts with columns item_code, po_no, supplier, qty, expected_date.

### 11.6 Purchase request

A Purchase Request record has: request_no (PR-YYYY-NNNN), item_id, qty, need_by (date), reason (text 200; the dialog pre-fills it with the order numbers that need it), requested_by, status (Open, Ordered, Cancelled), po_no, supplier, expected_date.

The **Request purchase** dialog has Item (read only when opened from a shortage), Quantity (default equal to the short quantity; greater than 0), Need by (default equal to the earliest Needed by minus 1 day), Reason. Buttons **Cancel** and **Send request**. A Purchase Executive sees a **Purchase requests** tab on the Materials screen listing requests with a row button **Mark ordered**, which opens a dialog with PO number (mandatory), Supplier (mandatory), Quantity ordered (default equal to the request quantity), Expected date (mandatory). Saving creates an expected receipt row, sets the request to Ordered, triggers the R17 recalculation and, if the expected date is after the Needed by date, shows the note 'Expected after the date the plan needs it. The affected orders are still short.' A request can be cancelled with the row button **Cancel request** (confirm dialog).

## 12. People

Route /people. Purpose: see who is booked where, who is free, and who can do what. Tabs: **Roster**, **Skills**, **Leave**, **Load**.

### 12.1 Roster tab

A timeline like the Schedule Board with one row per employee (grouped by division) and the same range buttons. Each row's background shows the employee's shift (white) and non-working time or leave (grey hatched; leave also shows the leave type). Assignments appear as blocks coloured by status with the order number inside. Filters: Division, Skill, **Show only free people** toggle (shows employees with at least 2 free working hours in the visible range). Clicking a block opens the Operation drawer on the People tab. Dragging a block from one employee's row to another reassigns that operator, validated by R7; failures show the message of 7.5.

### 12.2 Skills tab

A matrix with employees as rows and skills as columns; each cell shows the level (blank, 1, 2 or 3). Clicking a cell opens a small popover with the buttons **None**, **1**, **2**, **3** and saves on click. The last column shows the number of skills held. Header buttons: **Add skill** (dialog with Code and Name), **Export CSV**. A row for each skill at the bottom shows the count of employees at level 2 or higher, in red when below 2 (a single point of failure).

### 12.3 Leave tab

A table of leave records: Employee, From, To, Type, Note, Affected operations (count). Header button **Add leave**; row buttons **Edit** and **Delete**. The **Add leave** dialog has Employee (mandatory), From and To (mandatory, To not before From), Type (Planned leave, Sick, Absent), Note. Buttons **Cancel** and **Save**. After Save, if the employee has assignments in the leave dates, a second step lists them ('N assignments are affected') with the buttons **Leave as is** and **Find replacements**. Find replacements runs, for each affected assignment, the eligible-operator rule of R7, picks the eligible operator with the fewest booked hours in the range, and shows a result table (Operation, Machine, Time, Replacement or 'None found') with **Apply** and **Discard**. Apply saves the assignments that have a replacement and leaves the others flagged purple.

### 12.4 Load tab

A table with one row per employee: Name, Division, Available hours in range, Booked hours, Load percentage with a bar, Overtime hours (booked hours beyond shift hours; zero by rule R7, shown only for entries recorded as actuals), Skills (comma separated). Sorted by Load percentage descending by default. A row above the table shows the average load of employees with the selected skill. Filters: Division, Skill, range buttons.

### 12.5 Pool headcount tab

Visible when the Setting operator_mode is Pool (D24); in Named mode it shows 'Pool headcount is not used in Named mode.' and the tabs Roster, Skills and Leave (12.1 to 12.3) are used instead. In Pool mode those three tabs are hidden. The tab holds a table with one row per skill and one column per calendar and shift (for example LASER_OP, shift A and shift B); each cell is the headcount, edited in place by Admin and Planner and saved when the cell loses focus, with an Audit Log row. Below it is the list **Pool adjustments** for a chosen date range, with the buttons **Add adjustment** (dialog with Date, Shift, Skill, Reduce by and Reason; **Cancel** and **Save**) and a trash icon per row. A strip shows, for each skill and shift of the next 14 days, booked headcount against capacity; a cell is red when booked is above capacity. The Load tab (12.4) counts booked headcount including the waiting minutes of overlapped steps (23.7).

## 13. Dashboard and Metrics

### 13.1 Dashboard

Route /. The first screen after login. A **Period** dropdown at the top right (Last 7 days, Last 30 days, Last 90 days, This month, This financial year; default Last 30 days; the financial year runs 1 April to 31 March, Setting fiscal_year_start_month) controls the three tiles marked with an asterisk. Everything else shows the current position.

**Tiles (a row of 8, each clickable):**

| Tile | Value | Clicking opens |
| --- | --- | --- |
| Open orders | Count of orders not Despatched, Closed or Cancelled | Orders list filtered to open orders |
| Late orders | Count with Health Late, red | Orders list filtered to Late |
| At-risk orders | Count with Health At risk, amber | Orders list filtered to At risk |
| Material short | Count of open jobs with at least one Short material requirement | Materials, Shortages tab |
| Machine load, next 7 days | Booked machine minutes divided by available minutes, all Available machines | Schedule Board, Week range |
| Avg order-to-despatch * | Average days (Section 13.2) for orders despatched in the period, one decimal | Metrics, Lead time tab with the same period |
| Avg capital blocked * | ₹ amount (Section 13.3) for the period, in lakhs with two decimals when above ₹1,00,000 | Metrics, Capital tab |
| On-time delivery * | Percentage of batches due in the period that were despatched in full on or before their due date | Metrics, Delivery tab |

**Lists and charts below the tiles:**

| Widget | Content | Buttons |
| --- | --- | --- |
| Late and at-risk orders | Top 10 by days to due ascending: Order no, Customer, Due date, Predicted finish, Reason (first reason of the order health panel 8.5), Health chip | Row click opens Order View; link **See all** opens Orders list filtered to Late and At risk |
| Machine load strip | One horizontal bar per machine for the next 7 days, colour green below 70 percent, amber 70 to 90, red above 90 | Click a bar opens that machine in Machine View |
| Material shortages | Top 10 shortages by Needed by | **Request purchase** per row; link **See all** |
| Despatch due this week | Lines with planned despatch in the next 7 days | **Record despatch** per row |
| People | Employees on leave today and number of operations without enough operators in the next 3 days | Click opens People, Leave tab or Roster |
| Alerts feed | The latest 10 unresolved alerts | **Acknowledge** per row; link **Open alerts** |

### 13.2 Order-to-despatch period

The order-to-despatch period (OTD) measures how long a customer waits and where the time goes.

**Definition for one order.** Only orders with status Despatched or Closed have an OTD. All dates are calendar dates in IST and all differences are whole calendar days.

OTD = date(last despatch_date) − date(confirmed_at)

**Four stages** that always add up to OTD:

| Stage | Name | Formula |
| --- | --- | --- |
| S1 | Waiting for release | date(released_at) − date(confirmed_at) |
| S2 | Waiting to start | date(earliest actual_start of any operation) − date(released_at) |
| S3 | Production | date(latest actual_end of any operation) − date(earliest actual_start) |
| S4 | Waiting to despatch | date(last despatch_date) − date(latest actual_end) |

If a stage date is missing (for example a manually completed order without start times), the stage is shown as a dash and the OTD is still shown.

**Also computed for each order:** Target days = date(earliest line due_date) − date(confirmed_at); Delay days = max(0, date(last despatch_date) − date(latest line due_date)); First despatch days = date(first despatch_date) − date(confirmed_at).

**Aggregates for a period** (orders whose last despatch date falls in the period): **Average OTD** is the sum of OTD divided by the number of orders (simple average). **Value-weighted OTD** is the sum of (OTD × order value) divided by the sum of order value, using only orders that have prices. **Median** and **P90** use the nearest-rank method on the sorted OTD values. Also **Minimum**, **Maximum** and **Orders counted**. All can be split by Division, Customer, Product family and Month of last despatch.

**Open order ageing.** For each open order the **Age** is today − date(confirmed_at). The ageing table counts open orders in the buckets 0 to 7, 8 to 14, 15 to 30, 31 to 60 and above 60 days.

**Predicted OTD** for an open order is date(predicted despatch) − date(confirmed_at), where predicted despatch is the latest planned end of any operation plus buffer plus despatch_prep_days working days, from the Live schedule.

### 13.3 Capital blocked

Capital blocked is the money tied up in an order that has not yet come back through despatch. It is calculated per batch per day from real postings, never from estimates, except where this section names a fall-back; the value of an order is the sum over its batches (Section 25.7).

Cost components. For batch B on the end of day d (23:59:59 IST):

- RM(B,d) = sum of the costs of Material Issues booked to the batch with issued_at up to the end of day d, including returns (negative). If an issue has no cost, use quantity × std_cost_paise of the item.

- Conv(B,d) = conversion cost booked up to the end of day d = sum over operations of the line of: for each Progress Log interval between a Started or Resumed event and the next Paused or Completed event (or now, for a running operation), interval minutes ÷ 60 × (machine hourly_cost_paise + sum of hourly_cost_paise of operators assigned). If an operation is Completed with no intervals, use planned minutes ÷ 60 instead of interval minutes.

- Cost(B,d) = RM(B,d) + Conv(B,d).

Despatched share. Desp(B,d) = cumulative quantity despatched on the batch up to the end of day d−1, divided by the batch quantity. Because the share uses the end of the previous day, goods despatched on day d are still counted as blocked on day d. The same convention counts material issued on day d as blocked on day d.

Blocked value of the batch on day d: V(B,d) = Cost(B,d) × (1 − Desp(B,d)). The batch costs are the issue and conversion costs booked to the batch. Blocked value of an order: V(O,d) = sum of V(B,d) over its batches. The value is zero before the first issue, and zero after the day on which the last despatch was made.

Split shown on screen: FG waiting(B,d) = Cost(B,d) × (completed qty at last operation on d − cumulative qty despatched to d−1) ÷ batch qty (never below zero) and Work in progress(B,d) = V(B,d) − FG waiting(B,d). Idle material is the part of RM on batches whose first operation has not started, called Idle issued material; it is the money blocked by issuing material too early.

**Advance.** (D13) the advance received (advance_received_paise) is treated as received on the confirmation date. **Net capital blocked(O,d) = max(0, V(O,d) − advance)**. Headline figures use the gross value V; the net value is shown beside it, labelled 'Net of advance'.

**Order level figures** (span runs from the date of the first Material Issue to the date of the last despatch, both inclusive; for an open order the span ends today; N is the number of calendar days in the span):

| Figure | Formula |
| --- | --- |
| Capital-days | Sum of V(O,d) for every day d in the span, in ₹·days |
| Average capital blocked | Capital-days ÷ N |
| Peak capital blocked | Maximum V(O,d) in the span, with its date |
| Cost of capital | Capital-days × (capital_cost_rate_pct ÷ 100) ÷ 365. The Setting default is 12 percent a year and Admin can change it. |
| Days blocked | N |

**Portfolio figure for a period [A, B]** (A and B inclusive; D = number of calendar days in the period): Average capital blocked = sum over all orders, over all days d in [A,B] of V(O,d), divided by D. This equals the average of the company-wide daily total. **Total capital-days** is the numerator. **Peak** is the highest daily total in the period with its date. **Cost of capital** uses the same rate formula. All can be split by Division, Customer and Product family, where the split of a day's total adds up to the whole.

**Binding column list for the Cost and Capital tab (8.3.6):** Date, Material issued (RM), Labour and machine (Conv), Less despatched (Cost × Desp), Capital blocked (V), of which Finished goods waiting, of which Work in progress, Advance, Net capital blocked.

**Daily snapshot.** A background job runs at 00:30 IST every day and writes, for every order active on the previous day, one row to the table capital_daily with order_id, date, rm_paise, conv_paise, despatched_paise, blocked_paise, fg_waiting_paise, wip_paise, idle_rm_paise, advance_paise. Past days are not recalculated unless an Admin presses **Recompute history** on the Settings screen (which asks for a date range and then rebuilds those days from the postings). The current day is always calculated live when a screen asks for it.

### 13.4 Other metrics

| Metric | Formula |
| --- | --- |
| On-time delivery (OTD%) | Batches whose due date falls in the period and whose full quantity was despatched on or before the batch due date plus otif_tolerance_days (default 0), divided by batches whose due date falls in the period (cancelled batches are excluded). |
| Late batches in the period | Batches due in the period not despatched in full by their due date. |
| Average delay days | Average of max(0, despatch date of the final quantity − due date) over late batches. |
| Schedule adherence | Operations started in the period within ± schedule_adherence_minutes (default 60) of their planned start (Live plan as at the start of the day), divided by operations started in the period. |
| Planned versus actual time | For completed operations: sum of actual minutes ÷ sum of planned minutes; also shown per operation type. |
| Machine utilisation | Run minutes (Started to Paused or Completed intervals) ÷ available working minutes, per machine and for each Machine Group. |
| Labour utilisation | Booked operator minutes ÷ operator shift minutes available, per employee. |
| WIP count and WIP age | Number of jobs In progress; age is today − date(first actual_start) per job; average and maximum. |
| Backlog days | For each Machine Group: planned minutes of all not-started operations ÷ (available minutes per working day of the group × number of Available machines). |
| Material shortage days | Sum over operations of the number of working days between the planned start and the date the material becomes available, for operations whose material was Short at planned start. |
| Idle issued material value | Sum of idle RM in 13.3 as of today. |
| Capital per ₹ despatched | Capital-days of orders despatched in the period divided by their despatched value (value = despatched quantity × unit price); shown for batches with prices only. |

### 13.5 OEE

For machine m over a period: **Availability** = (scheduled working minutes − downtime minutes within working time) ÷ scheduled working minutes. **Performance** = standard minutes ÷ run minutes, capped at 100 percent, where standard minutes = (setup_min + run_min_per_unit × qty_done) ÷ speed_factor summed over completed operations and run minutes are the actual Started to Paused or Completed minutes. **Quality** = (qty_done − qty_scrap) ÷ qty_done. **OEE** = Availability × Performance × Quality. If qty_done is zero for the period, Performance and Quality, and so OEE, are shown as a dash.

**Planning OEE.** The machine's oee_pct (4.5) is the standard the scheduler uses (R6). The Machines table of Metrics gets the column **Planning OEE** beside the measured OEE, and the machine drawer shows the hint 'Measured OEE over the last 90 days is N percent; planning OEE is M percent' when the two differ by more than 5 points. Only a Planner or Admin changes oee_pct; the application never changes it by itself.

### 13.6 Metrics screen

Route /metrics. A filter bar at the top: Period (the same options as the Dashboard plus **Custom** with two date boxes), Division, Customer, Product family, Machine Group. A **Compare to previous period** toggle adds a second column to each summary table showing the same period shifted back by its own length. Tabs:

| Tab | Contents |
| --- | --- |
| Lead time | Summary cards: Average OTD, Value-weighted OTD, Median, P90, Orders counted. A table of orders: Order no, Customer, Division, Confirmed, Released, First start, Last operation end, Last despatch, S1, S2, S3, S4, OTD, Target days, Delay days. A line chart of the monthly average OTD. A stacked bar chart of the average S1 to S4 by Division. The ageing table of open orders from 13.2. |
| Capital | Summary cards: Average capital blocked, Peak (with date), Total capital-days, Cost of capital, Idle issued material today. A line chart of the daily total capital blocked in the period. A table by Division, Customer and Product family (three sub-tabs): Name, Average blocked, Peak, Capital-days, Cost of capital, Share of total. A table by order: Order no, Customer, First issue date, Last despatch or today, Days blocked, Average blocked, Peak, Capital-days, Cost of capital, Idle issued material. An ageing table of blocked capital by order age (same five buckets as 13.2). |
| Delivery | On-time delivery percentage, late lines, average delay days; a table of late lines (Order no, Item, Due, Despatched, Delay days, Main reason as recorded in the Alert history: Material, Machine, Operators, Priority change, Other); a monthly trend chart. |
| Machines | Table by machine: Utilisation, Availability, Performance, Quality, OEE, Downtime hours with a split by reason, Late operations. Bar chart of utilisation by machine. |
| People | Table by employee: Booked hours, Utilisation, Operations done, Quantity done. |
| Materials | Table by item: Shortage days, Number of orders delayed by this item, Average days of cover, Idle issued value. |

Every table has **Export CSV**. Every tab has a **Export PDF** button that downloads the visible tab in landscape A4 with the filters printed at the top. All charts have a tooltip with the exact value and a **Download PNG** icon.

## 14. Masters and Settings

### 14.1 Master screen pattern

Every master under **Masters** uses the same pattern: a data table of active rows (with a toggle **Show inactive**), a header button **New ****<****thing****>**, an **Import** button (Excel template for that master), an **Export CSV** button, and a row click that opens a drawer with the fields of Section 4 and the buttons **Cancel**, **Save**, and **Deactivate** (or **Reactivate** for inactive rows). Codes are editable only when a row is first created. Saving with an invalid field shows the error under the field and keeps the drawer open. Deactivation is refused with a message when the row is in use: a Customer, Item or Employee with open orders, jobs or assignments ('Used by N open orders. Close or cancel them first.'); a Machine with scheduled or running operations ('N operations are scheduled on this machine. Move them first.'); a Machine Group that contains Available machines; a Skill held by any active employee or required by any routing step; a Calendar used by any machine or employee.

| Master | Table columns |
| --- | --- |
| Customers | Code, Name, City, Priority class, Payment terms, Open orders |
| Items and BOMs | Code, Name, Type, Division, Product family, Unit, Standard cost, Has routing (yes or no), Has BOM (yes or no) |
| Routings | Item, Number of steps, Total standard minutes for 1 unit |
| Machines | Code, Name, Group, Calendar, Speed factor, Status, Load next 7 days |
| Calendars | Code, Name, Working hours per week |
| Employees and Skills | Code, Name, Division, Calendar, Skills (names with levels), Status |
| Stock and Purchases | Item, Store, On hand, Last updated, Open expected receipts |

### 14.2 Routing and BOM editor

The routing editor is specified in Section 22.4 and the BOM editor in Section 24.7. Both open from the item drawer with the buttons **Edit routing** and **Edit BOM**, and from the lines of Custom orders.

### 14.3 Shift Calendar editor

A drawer with: Code, Name; a weekly grid with a row per weekday and, in each row, up to three shifts (start time, end time, break start, break end), with an **Add shift** button per row and a trash icon per shift; a **Holidays** table with columns Date and Name and the buttons **Add holiday**, **Import holidays** (Excel with columns date, name), and a row trash icon; and the buttons **Copy to...** (copies the weekly grid to another calendar after a confirm dialog), **Cancel**, **Save**. Shifts in one row must not overlap; a break must fall inside its shift. The drawer shows 'Working hours per week: N' computed live.

### 14.4 Users and roles (Admin only)

Route /admin/users. A table: Name, Email, Role, Division scope (All, or one or more divisions), Status (Active, Inactive), Last login. Buttons: **New user** (dialog: Name, Email, Role, Division scope; Save sends an invitation email with a link valid for 3 days that lets the user set a password), **Edit**, **Deactivate**, **Send invitation again**, **Reset password** (sends a reset email). A user with a Division scope sees only orders, jobs, machines (of groups assigned to that division or shared) and employees of those divisions. Roles are fixed (Section 16) and cannot be edited.

User (14.4): also has the field employee_id (FK Employee), mandatory for the roles Operator and Supervisor so that 'my team' and 'my jobs' can be found.

### 14.5 Settings (Admin only)

Route /settings. A form with the keys below, each with a label, a number or toggle control and a one-line help text. Buttons **Cancel**, **Save settings** and, in a separate section, **Recompute history** (13.3). Changing a key writes an Audit Log row.

| Key | Default | Meaning |
| --- | --- | --- |
| snap_minutes | 15 | Drag snap on all timelines. Allowed 5, 15, 30, 60. |
| planning_horizon_days | 28 | How far ahead the scheduler plans. Range 7 to 90. |
| frozen_window_hours | 24 | Rule R9. Range 0 to 72. |
| at_risk_buffer_hours | 8 | Rule R13. |
| despatch_prep_days | 1 | Working days between last operation and despatch in predictions. The working days are those of the calendar of the last operation's machine (D39). |
| hold_keeps_slots | false | Whether a held order keeps its machine time. |
| issue_lookahead_hours | 24 | Issue queue look-ahead. |
| capital_cost_rate_pct | 12 | Annual cost of capital in percent. |
| fiscal_year_start_month | 4 | April. |
| otif_tolerance_days | 0 | Days of grace for on-time delivery. |
| schedule_adherence_minutes | 60 | Tolerance for schedule adherence. |
| low_cover_days | 7 | Days of cover below which a material is At risk. |
| w_late, w_material, w_operators, w_machine_change, w_idle, w_makespan | 1000, 500, 500, 20, 5, 1 | Optimiser weights of rule R16. |
| optimiser_time_limit_sec | 30 | Maximum solving time of one optimiser run. |
| session_timeout_hours | 12 | Idle logout. |
| alert_email_enabled | true | Send Critical alerts by email. |
| constraint_mode | Auto | Auto or Pinned |
| constraint_pinned_resource | empty | The pinned resource when mode is Pinned |
| constraint_load_threshold_pct | 90 | Minimum load for Auto to name a constraint |
| near_constraint_load_pct | 80 | Load at or above which a resource is Near-constraint |
| constraint_buffer_hours | 16 | Constraint buffer (26.3) |
| shipping_buffer_hours | 16 | Shipping buffer |
| assembly_buffer_hours | 8 | Assembly buffer |
| material_buffer_hours | 4 | Material lead for non-constraint steps |
| buffer_yellow_pct, buffer_red_pct | 33, 67 | Zone limits (26.6) |
| release_lead_working_days | 1 | Rope lead in working days (26.5, D37). Replaces release_lead_hours. |
| release_lookahead_days | 2 | Batches due for release within this many days are released at once (25.5) |
| auto_release_batches | true | Daily 06:00 IST release of batches |
| campaign_window_days | 3 | How far a later batch may be pulled forward to join a campaign (25.4) |
| constraint_priority_rule | Due date | Due date, Throughput per constraint hour, Customer priority (R24) |
| constraint_runs_through_breaks | false | R21(d) |
| min_transfer_qty | 1 | Smallest output that opens an End of each shift transfer (23.3) |
| w_setup, w_constraint_idle | 10, 200 | Optimiser weights (25.4, 26.4) |
| proposal_horizon_days | 14 | Default length of the planning window |
| proposal_expiry_minutes | 60 | Proposal lifetime (D18) |
| proposal_time_limit_sec | 10 | Solver time for one machine suggestion (R28) |
| pending_alert_days | 3 | Days before alert A23 |
| machine_queue_order | constraint_first | constraint_first, process, az or most_work |
| operator_mode | Pool | Pool or Named (D24) |
| min_split_lot_qty | 25 | Smallest part of a split (25.8, D35) |
| split_lot_by_family | empty | JSON of product family to minimum split lot; overrides min_split_lot_qty |
| split_min_gain_min | 15 | A split is suggested only if it ends at least this many minutes earlier (R31) |
| split_show_gain_min | 60 | The Planning Workspace lists a split suggestion only for late or at-risk batches or when it ends at least this many minutes earlier (25.8, D74) |
| w_wait_constraint, w_wait | 10, 2 | Penalty per waiting hour on the constraint and elsewhere (R16, D42) |
| solver_enabled | true | Turns the CP-SAT stage on or off (31.6) |
| solver_deterministic | true | Limit the solver by deterministic time (31.5) |
| solver_random_seed | 1 | Seed of the solver (31.5) |
| solver_workers | 1 | Number of solver workers (31.5) |
| default_operator_language | en | Language given to new users: en, hi or bn (16.2) |
| solver_tick_min | 15 | Solver tick in minutes (31.3, D40) |
| setup_by_family_groups | POWDER_COAT | Used in the test dataset only: lists the groups whose Machine Group flag setup_by_family is true (4.5) |

### 14.6 Audit Log screen

Route /audit, visible to Admin and Finance. A table with Time, User, Entity, Entity id (link where possible), Action, and a **View change** button that opens a drawer showing the Before and After values side by side with changed fields highlighted. Filters: Date range, User, Entity type, Action. **Export CSV** exports the filtered rows. The table is read only.

## 15. AI and optimisation features

This specification has four intelligent features. Three are algorithmic and fully specified here. The fourth, the Ask panel, is delivered in Phase 4 (Section 21).

### 15.1 Schedule optimiser (used when the plant has no constraint; see 26.4)

Used by Release (when Plan unplanned operations first is ticked), Re-plan order, Expedite, Auto-plan this machine, Auto-plan all, Re-plan affected operations after downtime and Find replacements. It runs as a background job.

**Inputs.** Scenario id; the set of operations to plan (the scope); the Live schedule of everything outside the scope as fixed obstacles; machines with calendars and downtime; employees with calendars, leave and skills; material projections; settings.

**Model (OR-Tools CP-SAT).** For every operation in scope: an interval variable on every eligible machine (optional intervals, exactly one chosen, rule R5), duration from rules R3 and R6 measured in working minutes and mapped to calendar time by the machine's calendar. Constraints: no overlap per machine (R2) including fixed obstacles and downtime; precedence with transfer and overlap (R1); start not earlier than the later of now rounded up to the snap size, the earliest allowed start (R11) and the end of the frozen window for unlocked operations (R9); operations that are locked, frozen, running, paused or completed are fixed. Operators: for each operation a set of boolean assignment variables over eligible employees, summing to operators_needed, no overlap per employee (R7), unavailable during leave and outside their calendar. Material: the quantity-over-time constraint of R8 is checked, not enforced as a hard constraint; an operation whose material is not covered at its start gets a penalty term.

**Objective.** Minimise the weighted sum of R16 using the weights in Settings. Lateness for each batch is max(0, planned end of last operation + buffer − due date 23:59) in hours.

**Time limit and determinism.** The solver stops at optimiser_time_limit_sec (default 30) or when it proves optimality. The random seed is fixed at 42 so that the same input gives the same plan. The previous schedule is given to the solver as a starting hint so that the answer changes as little as possible.

**Fallback.** If no feasible solution is found within the time limit, the engine uses a dispatch heuristic: sort operations by R14, and for each place it on the eligible machine that allows the earliest finish, assigning operators by lowest booked hours. The result dialog then shows a yellow note 'Quick plan used. The optimiser did not finish in time.'

**Job handling.** The API returns a job id immediately. The dialog shows a progress bar and the text 'Planning... N seconds' and a **Cancel** button that stops the job and discards the result. The UI polls GET /jobs/<id> every 2 seconds, or receives a WebSocket event. A run that is already in progress for the same scenario makes the **Run** button show 'A plan is already running. Wait or cancel it.'

**Outputs.** For each operation: machine, planned start, planned end, assigned employees; and the numbers needed for the before and after table of 7.7. Nothing is written to the schedule until the user presses **Apply**, except for the Release button, which applies at once and shows the result afterwards.

**Impact list.** When the new plan changes operations outside the requested scope (possible only for Expedite), these are listed in the result dialog as Order no, Operation, Old start, New start, Change in hours.

### 15.2 Promise-date engine

Used by **Check earliest date** (10.2). It copies the Live schedule into memory, adds the line's would-be operations as if released now, runs the optimiser with scope limited to those operations, a 10 second limit and objective weights where lateness is ignored (all other weights unchanged), and returns the planned end of the last operation, the planned despatch date (end plus buffer plus despatch_prep_days working days) and the limiting factor. The limiting factor is found by comparing three re-runs: with machine capacity relaxed (ignore R2), with material relaxed (treat all material as available now), and with operators relaxed (ignore R7). The factor whose relaxation brings the finish date forward the most is reported; ties are reported in this order: machine, material, operators.

### 15.3 Duration learning

Every night at 01:00 IST a job looks at operations completed in the last 90 days. For each pair of routing step and machine with at least 5 completed operations, it computes the median of actual minutes ÷ planned minutes (planned minutes before speed factor). The result is shown in the Machine drawer under 'Suggested speed factor' as a table of routing step, completed count, median ratio, current speed factor and suggested speed factor (current speed factor ÷ median ratio, rounded to 2 decimals), with an **Apply** button per row visible to Planner. Nothing is ever applied automatically. Applying changes the speed factor of the machine for all routing steps; therefore the **Apply** button is shown only on the row with the most completed operations and a note explains this.

### 15.4 Late-risk early warning (rule based)

A rule-based check, not machine learning, runs after every recalculation and raises the alerts A01 to A04 of Section 18. Machine-learning delay prediction is out of scope for version 1.

### 15.5 Ask panel (Phase 4)

A button **Ask** at the bottom right of every screen opens a 400 px side panel with a text box and a send button. The assistant answers questions about the plan using read-only API calls (the endpoints in Section 17 whose method is GET). It cannot change data. Every answer lists the records it used as links ('Order ORD-2026-0042', 'Machine LC-1'). Examples it must handle: 'Which orders will be late?', 'What is the load on the press brakes next week?', 'What is blocking ORD-2026-0042?', 'What is the average order-to-despatch time for TR last month?'. When it cannot answer it says 'I could not find that in the plan data.' Conversations are stored per user for 30 days and can be cleared with a **Clear conversation** button.

## 16. Roles and permissions

### 16.1 Matrix

E means can view and change. V means view only. A dash means the item is hidden. Permissions are enforced by the API; hiding in the screen is only a convenience. A user with a Division scope sees only data of those divisions in every row.

| Capability | Admin | Planner | Supervisor | Operator | Store | Purchase | Sales | Finance | Mgmt |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Dashboard (without capital tile) | V | V | V | – | V | V | V | V | V |
| Capital figures (tile, Capital tab, Cost and Capital tab) | V | – | – | – | – | – | – | V | V |
| Machine View | E | E | E (progress, downtime) | – | V | – | – | – | V |
| Order View | E | E | V + progress | – | V | V | E (header, priority, due date) | V | V |
| Schedule Board and scenarios | E | E | V | – | – | – | – | – | V |
| Create, edit, import orders | E | E | – | – | – | – | E | – | – |
| Confirm order | E | E | – | – | – | – | E | – | – |
| Release, Hold, Resume, Expedite, Re-plan, Cancel | E | E | – | – | – | – | – | – | – |
| Record despatch | E | E | – | – | E | – | – | – | – |
| Close order | E | – | – | – | – | – | – | E | – |
| Materials view | V | V | V | – | E | E | – | V | V |
| Issue and Return material, stock adjustment and import | E | – | – | – | E | – | – | – | – |
| Request purchase | E | E | – | – | E | E | – | – | – |
| Process purchase requests, expected receipts | E | – | – | – | – | E | – | – | – |
| People (roster, skills, load) | E | E | V | – | – | – | – | – | V |
| Leave entry | E | E | E | – | – | – | – | – | – |
| Metrics (Lead time, Delivery, Machines, People, Materials tabs) | V | V | V | – | – | – | V (Lead time, Delivery) | V | V |
| Masters: Customers, Items, BOMs, Routings | E | E | V | – | V | V | V | V | V |
| Masters: Machines, Calendars, Employees, Skills | E | E | V | – | – | – | – | – | V |
| Alerts (view, acknowledge) | E | E | E | – | E | E | E | V | V |
| Settings, Users and roles | E | – | – | – | – | – | – | – | – |
| Audit Log | V | – | – | – | – | – | – | V | – |
| Operator screen (/floor) | E | E | E | E | – | – | – | – | – |
| Constraint and Buffers screen (view) | V | V | V | – | – | – | – | – | V |
| Pin, Re-check, Re-plan constraint, Add extra time | E | E | – | – | – | – | – | – | – |
| Custom routing and BOM on order lines | E | E | – | – | – | – | V | – | – |
| Routing templates, Departments masters | E | E | V | – | – | – | – | – | V |
| Plan batches, Release batch | E | E | – | – | – | – | – | – | – |
| Shift plan (view, print, email) | E | E | E | – | V | – | – | – | V |
| Day plan, Gantt groupings, Saved views | E | E | E | – | V | – | – | – | V |
| Quantity update on the Operator screen | E | E | E | E | – | – | – | – | – |
| Metrics tab Constraint | V | V | – | – | – | – | – | V | V |
| Planning Workspace (view) | E | E | V | – | V | V | V | – | V |
| Suggest plan, Save plan, Undo last save, Release | E | E | – | – | – | – | – | – | – |
| Confirm | E | E | – | – | – | – | E | – | – |
| BOM pending and Route pending flags (set and clear manual) | E | E | – | – | – | – | E | – | – |
| Material shortage manual flag | E | E | – | – | – | E | – | – | – |
| Hold, Change hold date, Resume | E | E | – | – | – | – | E | – | – |

### 16.2 Operator screen

Route /floor. Built for a phone or a tablet (minimum width 360 px), large buttons (at least 48 px high). The user record of an Operator must be linked to an Employee (an **Employee** dropdown on the user dialog, mandatory for the Operator role). The screen shows only that employee's work.

**Header:** employee name, today's date, a segmented control **Today** and **Next shift**, and a refresh button.

**My jobs list.** One card per assigned operation in the chosen range, ordered by planned start. Each card shows: operation name and machine name (large), order number, customer, item and quantity, planned start and end, a material line ('Material ready' in green, 'Waiting for material' in red, 'Material expected <date>' in amber) and, if the operation needs more than one operator, the names of the others.

**Buttons on a card, by status:**

| Status | Buttons shown | Behaviour |
| --- | --- | --- |
| Scheduled or Ready | **Start** | Disabled with the text 'Waiting for material' if material is not issued (status not Issued or Covered and issued quantity below required), and disabled with 'Previous step not finished' if the link rules R1a to R1e are not met (for overlap links the text of Section 23.5 applies). Otherwise creates a Started event, sets the status to Running, records actual_start. |
| Running | **Pause**, **Complete**, **Report problem** | Pause opens a dialog with a mandatory Reason dropdown (Breakdown, No material, Tool change, Break, Waiting for operator, Quality check, Other) and a **Pause** button; creates a Paused event. Complete opens a dialog (below). |
| Paused | **Resume**, **Complete**, **Report problem** | Resume creates a Resumed event. |
| Completed | none; the card is greyed and shows 'Done at <time>' |  |

**Complete dialog:** Quantity done (number, mandatory, default equal to the batch quantity, greater than 0), Scrap quantity (number, default 0, must not exceed quantity done), Note (optional). Buttons **Cancel** and **Complete**. If Quantity done is less than the batch quantity, a yellow line says 'Less than the planned quantity. The rest will stay open.' and Complete keeps the operation Running with the quantity updated (a Quantity update event) instead of completing; a second button **Complete with this quantity** closes the operation anyway after a confirm dialog 'Close this step with N short?'. A successful completion shows the toast 'Step completed. Next: <next operation name> on <machine>.'

**Report problem dialog:** Type (Machine breakdown, Material missing, Quality issue, Need help), Note (optional), button **Send**. Machine breakdown also offers a checkbox 'Machine is stopped' (default on); when sent with it on, a downtime starting now with the reason Breakdown is created on the operation's machine. Every report raises alert A15.

**Connection.** If a request fails because of a network error, the screen shows a banner 'No connection. Your last action was not saved.' with a **Retry** button; actions are never queued silently.

**Language of the Operator screen (D63).** Each user has a language field (en, hi or bn); the default for new users is the Setting default_operator_language (English). A switch in the header of the Operator screen changes the language at once and saves it to the profile. All labels, buttons, toasts and error messages of the Operator screen are read from translation files; a missing text falls back to English. Messages that come from the API are mapped through error.code (F.16). Names of orders, items and machines, quantities and dates keep the formats of D3 and D8. The fonts must contain Devanagari and Bengali glyphs. Planning screens stay English.

## 17. API

### 17.1 Conventions

Base path /api/v1. JSON request and response bodies, UTF-8. Authentication: after POST /auth/login the server returns an access token valid for 15 minutes and a refresh token valid for session_timeout_hours; the client sends Authorization: Bearer <token>. Dates are ISO 8601 with offset (for example 2026-12-10T08:00:00+05:30); money is an integer in paise; quantities are strings with up to 3 decimals to avoid floating-point errors. List endpoints accept page (from 1), page_size (25, 50, 100) and sort (field or -field), and return {items:[...], total:N}. Errors return HTTP 4xx with {error:{code, message, field}}; message is the exact text shown to the user. Status codes: 400 validation, 401 not signed in, 403 role not allowed, 404 not found, 409 version conflict or rule violation, 422 business rule failure, 429 too many requests, 500 server error.

**Concurrency.** Every editable row has an integer version. A change request must send If-Match: <version>; if the stored version is newer the server returns 409 with the message 'This record was changed by <user> at <time>. Reload to see the latest.' and the screen shows that message in a banner with a **Reload** button.

**Real-time.** The client opens a WebSocket at /ws after login. The server sends {type, scenario_id, ids} messages for schedule.changed, order.changed, material.changed, alert.raised and job.finished. On receipt the screen refreshes the affected data. If the socket is closed, the client retries every 5 seconds and the screen shows a small grey dot 'Offline' in the top bar until it reconnects.

### 17.2 Endpoints

| Group | Method and path | Purpose |
| --- | --- | --- |
| Auth | POST /auth/login, /auth/logout, /auth/refresh; GET /me | Sign in, out, refresh; current user and role |
| Masters | GET, POST /<master>; GET, PATCH /<master>/{id}; POST /<master>/{id}/deactivate, /reactivate; POST /<master>/import/check, /import/commit | For master in customers, items, boms, routings, machine-groups, machines, calendars, employees, skills, stock-balances, expected-receipts |
| Machines | GET /machines/{code}/view?from&to&scenario | Everything the Machine View needs: summary cards, operations, operators, material states, downtime |
| Machines | POST /machines/{id}/downtime; PATCH, DELETE /downtimes/{id} | Add, change, delete downtime |
| Orders | GET /orders, POST /orders, GET, PATCH /orders/{no} | List, create, read, edit |
| Orders | POST /orders/{no}/confirm, /release, /hold, /resume, /expedite, /replan, /cancel, /close | Order buttons of 8.6 |
| Orders | GET /orders/{no}/plan, /materials, /people, /progress, /capital, /despatches, /history | Order View tabs |
| Orders | POST /orders/import/check, /orders/import/commit | Import orders (10.3) |
| Orders | POST /promise-date | Earliest date for a line (15.2) |
| Jobs | POST /jobs/{id}/split, /merge | Split or merge batches |
| Operations | PATCH /operations/{id}/schedule | Body: scenario_id, machine_id, planned_start, force (boolean, only for soft rules), reason (for R9 override). Returns 409 with rule code when refused. |
| Operations | POST /operations/{id}/lock, /unlock, /unschedule; PUT /operations/{id}/assignments | Drawer buttons |
| Operations | POST /operations/{id}/start, /pause, /resume, /complete, /progress | Floor and Supervisor progress events |
| Schedule | GET /schedule?from&to&scenario&filters | Schedule Board data |
| Schedule | POST /schedule/auto-plan | Body: scope, scenario, options. Returns {job_id}. |
| Schedule | GET /jobs/{job_id}; POST /jobs/{job_id}/cancel; POST /schedule/apply/{job_id} | Optimiser job status, cancel, apply |
| Scenarios | GET, POST /scenarios; DELETE /scenarios/{id}; GET /scenarios/{id}/compare; POST /scenarios/{id}/publish | Scenario dialogs |
| Materials | GET /materials/overview, /materials/{item}/projection, /materials/shortages, /materials/issue-queue | Material screens |
| Materials | POST /material-issues (issue and return), /stock-adjustments, /stock/import/check, /stock/import/commit | Store actions |
| Purchase | GET, POST /purchase-requests; POST /purchase-requests/{id}/order, /cancel | 11.6 |
| People | GET /people/roster, /people/load; PUT /employees/{id}/skills; GET, POST /leaves; PATCH, DELETE /leaves/{id}; POST /leaves/{id}/find-replacements; POST /leaves/replacements/apply | People screens |
| Despatch | POST /orders/{no}/despatches; PATCH, DELETE /despatches/{id} | 10.6 (PATCH and DELETE Admin only) |
| Metrics | GET /dashboard, /metrics/lead-time, /metrics/capital, /metrics/delivery, /metrics/machines, /metrics/people, /metrics/materials | Filters: from, to, division, customer, family, group |
| Alerts | GET /alerts; POST /alerts/{id}/acknowledge, /snooze; POST /alerts/acknowledge-all | Alert drawer |
| Admin | GET, PUT /settings; POST /settings/recompute-history; GET, POST /users; PATCH /users/{id}; GET /audit | Admin screens |
| Export | Any GET list endpoint accepts ?format=csv; GET /orders/{no}/export?type=summary_pdf and /schedule/export?type=gantt_pdf | Export buttons |
| Routing and BOM | GET, PUT /order-lines/{id}/routing and /bom | Read or save a custom routing or BOM; PUT validates (V1 to V11, 24.1) |
| Routing and BOM | POST /routings/validate | Check a routing without saving |
| Routing and BOM | GET, POST /routing-templates; GET, PATCH /routing-templates/{id} | Templates (22.5) |
| Batches | POST /order-lines/{id}/batches/preview and PUT /order-lines/{id}/batches | Plan batches dialog (25.3) |
| Batches | POST /batches/{id}/release | Release batch |
| Constraint | GET /constraint; POST /constraint/recheck, /pin, /unpin, /replan | Constraint banner, tabs Load and Drum, and actions |
| Constraint | GET /buffers; GET /release-queue; POST /release-queue/release-due | Buffers and Release queue tabs |
| Constraint | POST /calendar-exceptions; DELETE /calendar-exceptions/{id} | Extra time and closed days |
| Schedule | GET /schedule with the parameter group_by set to machine, department, operator or supervisor | Gantt grouping |
| Schedule | GET /schedule/day-plan?from&days&group_by | Day plan |
| Schedule | GET /schedule/shift-plan?date&shift&department&supervisor; add format=pdf for the print version; POST /schedule/shift-plan/email | Shift plan |
| Masters | GET, POST /departments; GET, PATCH /departments/{id} | Department master |
| Masters | GET, POST /saved-views; DELETE /saved-views/{id} | My views |
| Constraint | GET /metrics/constraint | Constraint tab (26.9) |
| People | GET, PUT /pool-headcount | Read or save Skill Pool Headcount rows (4.7, 12.5) |
| People | GET, POST /pool-adjustments; DELETE /pool-adjustments/{id} | Pool Adjustment rows |
| Machines | GET, PUT /machine-groups/{id}/committed-load | Committed Load rows (4.5) |
| Planning | POST /operations/{id}/split/suggest | Compute the split suggestion for one operation (R31); changes nothing |
| Planning | POST /operations/{id}/split; POST /operations/{id}/merge-parts | Accept a split (body: parts) or merge parts back (25.8) |
| Batches | GET /batches/{id}/material-split-suggestion; POST /batches/{id}/material-split | Suggestion and acceptance of the split by available material (24.8) |
| Auth | PUT /me/language | Save the language of the user: en, hi or bn (16.2) |
| Planning | GET /plan-runs, GET /plan-runs/{id} | Plan Run records: engine_version, input_hash, seed, gates, fallback (31.5) |
| Import | POST /imports/go-live | Excel import of masters, open orders and stock (17.6) |
| Routing and BOM | GET, PUT /order-lines/{id}/routing and /routings/{id} | Routing steps and links accept setup_family, crew, link_type SS_FF, ff_lag_min and release_set_qty (Appendix F.17) |

Appendix F gives the exact request and response of every call, including the Planning Workspace and order-flag calls of Section 30.14.

### 17.3 Schedule move request and response

Request: PATCH /operations/{id}/schedule with body {"scenario_id": "...", "machine_id": "...", "planned_start": "2026-12-11T10:15:00+05:30", "force": false}. Success returns HTTP 200 with the updated operation and a list changed of every other operation whose predicted dates, status or alerts changed because of the move. Refusal returns HTTP 409 with {error:{code:"R2", message:"Overlaps ORD-2026-0031 on LC-1. Move that one first or choose another time."}} and, for soft rules, {error:{code:"R8", soft:true, message:"..."}}; the client then shows the **Move anyway** dialog and repeats the request with force:true.

### 17.4 Performance targets for the API

The Machine View endpoint, Order View endpoint and Schedule Board endpoint (4 weeks, 40 machines) must answer in under 1.5 seconds at the 95th percentile at the scale of D11. A schedule move must be validated and saved within 500 milliseconds, with the recalculation of R17 finished within 5 seconds.

### 17.5 Background jobs

| Job | Schedule | Purpose |
| --- | --- | --- |
| Capital snapshot | Daily 00:30 IST | Writes capital_daily (13.3) |
| Duration learning | Daily 01:00 IST | 15.3 |
| Alert digest email | Daily 08:00 IST | One email per user listing open Warnings in their role |
| Stale stock warning | Every hour | Raises alert A12 and flags stock balances older than 48 hours with a grey 'Stale' tag |
| ERP pull | Every 15 minutes when an adapter is configured | 17.6 |
| Recalculation | On trigger (R17) | Updates predicted dates, statuses and alerts for Live |

### 17.6 ERP integration adapter

The application calls an interface named ErpAdapter with these methods: pull_customers(since), pull_items(since), pull_boms(since), pull_routings(since) (optional; may return nothing), pull_sales_orders(since), pull_stock(), pull_expected_receipts(), push_order_status(order_no, status), push_material_issue(issue), push_despatch(despatch), push_progress(operation). Every master and transaction table has two nullable columns, external_system and external_id; a pull is an upsert on that pair, so repeated pulls are safe. **Master of data:** the ERP owns customers, items, BOMs, stock quantities, purchase orders and sales order headers; this application owns schedules, assignments, progress, scenarios and alerts. If a pulled record conflicts with a locally edited field of an ERP-owned entity, the pull wins and the local edit is logged. A pull error raises alert A14. Suggested field mapping: for Odoo, res.partner to Customer, product.product to Item, mrp.bom and mrp.bom.line to BOM, sale.order and sale.order.line to Order and Order Line, stock.quant to Stock Balance, purchase.order.line to expected receipts; for ERPNext, Customer, Item, BOM, Sales Order and its items, Bin, Purchase Order Item. Until an adapter is configured, the Import buttons in Sections 10.3 and 11.5 are the only way to bring data in.

**Data and ownership (D54 to D56).** In version 1 the application runs standalone and data enters through Excel or CSV import. At go-live one import loads masters, open orders and stock (the Go-live import of 17.2); errors are listed per row and nothing is saved when a master fails validation. When an adapter is later switched on, the ERP owns orders, stock balances and purchase orders: these are read only in the planner with the message 'Owned by the ERP.', and the adapter pulls them. The planner owns the plan: operations, schedules, assignments, batches' planned dates, flags and holds that the planner sets. The choice between an Odoo and an ERPNext adapter is made after launch; the ErpAdapter interface above does not change.

### 17.7 Data migration and go-live plan

The application starts standalone (D54). All data is loaded by Excel import in the order below, using the import templates of 14.1 and 14.3 and the Go-live import of 17.6. The ERP stays the source of orders, stock and purchase orders until the adapter is switched on (D56).

| Level | Data | Source | Check after loading |
| --- | --- | --- | --- |
| 1 | Divisions, departments, calendars, shifts and holidays, skills, pool headcount | Plant records, shift roster | Row counts equal the template; every machine has a calendar; every skill has a pool for each shift |
| 2 | Machine groups, machines (oee_pct, speed_factor, info skill), downtime planned | Machine sheet | No machine without a group; oee_pct between 1 and 100 |
| 3 | Items (finished goods, raw materials), units, scrap and yield | ERP item master or Excel | No duplicate code; every finished item has a unit |
| 4 | Routings (steps, links, setup, run, crew, setup family) and BOM per item | Production engineering sheet | Validations V1 to V15 of 22.5 pass; every step has an Operator crew row; BOM stages exist (24.1) |
| 5 | Customers and price lists | ERP customer master | Customer codes unique; payment terms present |
| 6 | Raw material stock and open purchase orders (quantity, expected date) | Stock count and ERP | Stock value agrees with the stock statement within the agreed tolerance; no PO without an item |
| 7 | Open orders and lines (quantity, due date, despatched quantity, delivery mode) | ERP sales orders | Open quantity = ordered minus despatched; every line has a route and BOM or is marked pending (D47) |
| 8 | Work in progress: operations already done (qty done, qty scrap) and running | Production log and shop-floor count on the cut-over day | Completed quantity never above the batch quantity; running operations have a start time |
| 9 | Committed Load per machine group (D72) | Planner estimate | Hours above 0; period inside the horizon |

**Steps.** (1) Prepare the templates and fix the data rules with the owners of each sheet. (2) Dry run on the Test environment with a copy of real data; reconcile counts, stock value and open quantity; fix errors. (3) Second dry run; sign-off by the product owner. (4) Cut-over: stop entering new orders in the ERP at the agreed time, take the final export, import, reconcile and run the first Auto-plan with the Planner and the Production Supervisor present. (5) Go or no-go on the day: no go if any reconciliation line fails. (6) Rollback: the planner database is restored from the backup taken before the import; the ERP is unchanged because the import is read-only on it.

**Roles.** The product owner signs the data and the go decision. The lead developer owns the templates, the import code and the reconciliation report. The Production Supervisor confirms the work-in-progress quantities. Finance confirms the stock value and the cost data used for capital blocked (D52). Duration: Phase 4, first week, plus two dry runs in Phase 3.

## 18. Alerts and notifications

### 18.1 Alert types

The engine creates an alert when its condition becomes true and resolves it automatically when the condition becomes false. An alert is unique per type and entity; it is not created twice.

| Code | Severity | Condition | Message | Notified roles |
| --- | --- | --- | --- | --- |
| A01 | Critical | Order predicted late (R12) | 'Order <no> is predicted to finish <n> days after its due date.' | Planner, Sales |
| A02 | Warning | Order At risk (R13) | 'Order <no> is at risk: <first reason>.' | Planner |
| A03 | Warning, Critical if needed within 24 hours | Operation with Short material | 'Operation <op> on <machine> needs <qty> <uom> of <item> at <date time>. <qty> available.' | Planner, Purchase, Store |
| A04 | Warning | Operation with fewer operators than needed in the next 3 days | 'Operation <op> on <machine> at <date time> has <k> of <n> operators.' | Planner, Supervisor |
| A05 | Critical | Downtime active now | 'Machine <name> is down: <reason>.' | Planner, Supervisor |
| A06 | Warning | Planned start passed by more than 60 minutes and operation not started | 'Operation <op> on <machine> should have started at <time>.' | Supervisor |
| A07 | Warning | Actual minutes of a running operation exceed 130 percent of planned minutes | 'Operation <op> on <machine> is running <n> percent over plan.' | Supervisor, Planner |
| A08 | Info | A move was saved with Move anyway | '<user> forced <op> despite: <rule message>.' | Planner |
| A09 | Info | A move inside the frozen window was approved | '<user> moved <op> inside the frozen window. Reason: <reason>.' | Planner |
| A10 | Warning | Order line completed and not despatched for more than 2 days | 'Order <no> line <n> has waited <d> days for despatch.' | Store, Planner |
| A11 | Warning | Material issued and first operation not started within 3 days | '<qty> <uom> of <item> issued for <job> is idle for <d> days.' | Store, Planner, Finance |
| A12 | Warning | Days of cover below low_cover_days | '<item> has <d> days of cover.' | Purchase, Store |
| A13 | Warning | An import finished with rejected rows | 'Import <name>: <n> rows were rejected.' | The user who ran it |
| A14 | Critical | ERP pull or push failed | 'ERP sync failed: <error>.' | Admin |
| A15 | Critical for Machine breakdown, Warning for others | Floor problem reported | '<employee> reported <type> on <op>: <note>.' | Supervisor, Planner |
| A16 | Critical | A constraint machine is idle for more than 30 minutes inside working time while a released constraint operation exists | 'Constraint <machine> is idle: <reason>.' (reasons of 26.9) | Planner, Supervisor |
| A17 | Critical | A batch enters the Red zone | 'Batch <code> is in the red zone: <penetration> percent of its buffer is used.' | Planner, Sales |
| A18 | Warning | Constraint load ratio is 100 percent or more in the horizon | 'The constraint <name> is overloaded by <n> hours.' | Planner |
| A19 | Info | The constraint changed | 'The constraint moved from <old> to <new>.' | Planner, Management |
| A20 | Warning | A step that feeds an End of each shift link has no quantity update for the shift that ended | 'Output of <step> for <batch> was not recorded for the shift ending <time>.' | Supervisor |
| A21 | Info | A hold ended automatically | 'Hold on order <no> ended. Status is back to <status>.' | Planner, Sales |
| A22 | Info | A hold ends tomorrow | 'Hold on order <no> ends on <date>.' | Planner, Sales |
| A23 | Warning | BOM or Route pending for more than pending_alert_days days (default 3), or past its expected date | 'Order <no> line <n> has been waiting for its <BOM | route> for <d> days.' |

### 18.2 Alerts drawer

Opened by the bell in the top bar; 480 px wide from the right. Tabs: **Open**, **Critical**, **Acknowledged**. A toggle **Group by order** (default off). Each row: severity icon, message, time raised, the buttons **Acknowledge** (marks the alert acknowledged by the user; it stays visible in the Acknowledged tab until resolved), **Open** (navigates to the related order, machine or material screen), and **Snooze 4 h** (hides it for 4 hours for this user; if still unresolved after 4 hours it returns). Header buttons: **Acknowledge all** (confirm dialog 'Acknowledge all N alerts?') and **Close**. Filters: Type and Severity.

### 18.3 Email

When alert_email_enabled is true, a Critical alert is emailed once, when first raised, to the users whose role is in the Notified roles column and whose Division scope includes the entity. Warnings are included in the 08:00 IST digest. Emails have the subject '[Planner] <severity>: <message>' and a link to the related screen.

## 19. Non-functional requirements

| Area | Requirement |
| --- | --- |
| Performance | Section 17.4 targets. The Gantt must stay at 30 frames per second or better while dragging with 500 visible blocks; render with canvas or virtualised DOM, not one DOM node per hidden block. |
| Security | HTTPS only. Passwords hashed with Argon2id. Role checks on the server for every endpoint (Section 16). Five wrong passwords lock the account for 15 minutes. Rate limit of 120 requests per minute per user. All SQL through parameterised queries. File uploads limited to .xlsx and .csv of at most 5 MB, scanned for macros (macro-enabled files are refused). |
| Audit | Every create, update, delete, schedule change, login and export writes an Audit Log row (4.12). Audit rows are append-only; the database user of the application has no update or delete right on that table. |
| Data integrity | Foreign keys on every reference. Money in integer paise. Operations of one machine in one scenario are protected from overlap by a database exclusion constraint on the machine and the time range, so that two simultaneous moves cannot both succeed. |
| Backup | Database backup daily at 02:00 IST kept for 30 days, plus point-in-time recovery for 7 days. A restore test is run and recorded every quarter. |
| Availability | 99.5 percent between 06:00 and 24:00 IST Monday to Saturday. Planned maintenance outside those hours. |
| Browsers and devices | Decision D10. The Operator screen works in a mobile browser at 360 px; planning screens need 1280 px and show a message 'Use a larger screen for planning.' below 1024 px. |
| Accessibility | Every button reachable and operable by keyboard; visible focus outline; colour is never the only signal (status chips carry text, blocks carry an icon for Late, Short material and No operator); text contrast ratio of at least 4.5 to 1. |
| Number and date formats | Decision D3 and D8. Quantities show up to 3 decimals without trailing zeros. Percentages show 0 decimals except OEE and utilisation (1 decimal). Days show 1 decimal in averages and 0 decimals for single orders. |
| Time zone | All stored in UTC, all shown in IST. A day boundary is midnight IST. |
| Logging and monitoring | Structured JSON logs; error tracking; a health endpoint GET /health returning the database and queue status; alerts to the development team if the API error rate is above 2 percent for 5 minutes or an optimiser job fails. |
| Testing | Unit tests for every rule R1 to R18 and every formula in Section 13 (coverage of the engine module at least 90 percent); API tests for every endpoint in 17.2 including the 403 case; end-to-end browser tests for every test in Section 20; a load test at the scale of D11. |
| Deployment | Containers (one each for API, worker, scheduler, front end, database, Redis); configuration through environment variables; database migrations versioned and run on start; separate Test and Production environments. |
| Data retention | Operational data is kept for 7 years. Alerts older than 1 year and Ask conversations older than 30 days are deleted. |
| Look and density (D62) | Planning screens use a dense, Excel-like look: base font 13 px, table rows 28 px, cell padding 4 px vertical and 8 px horizontal, Gantt rows 32 px, no decorative white space. The Operator screen is the exception: large touch targets of at least 44 px. |
| Languages (D63) | The Operator screen is translated into English, Hindi and Bengali (16.2). Planning screens are English. Translation files are separate from code so that texts can be corrected without a release. |
| Hosting (D57) | The application runs on the company ERP server: web, API, worker, PostgreSQL and Redis as services or containers, in a database separate from the ERP database; daily backup with a restore test every quarter. |
| Repeatable plans (D43) | The production server has the same CPU type as the test server. The same input and engine version give the same plan (31.5). |

## 20. Acceptance tests

A release is accepted only when every test below passes. Each test names the screen, the action and the exact expected result. 'The sample plant' means the data set loaded by the seed script (Appendix B). The table of Section 20.1 lists the rule and screen tests T01 to T20 and T27 to T90; the worked calculation tests T21 to T26 are in Section 20.2.

### 20.1 Rule and screen tests

| ID | Test | Expected result |
| --- | --- | --- |
| T01 | Machine View, move a block to overlap another block on the same machine | Block returns; toast shows the R2 message with the other order number |
| T02 | A 300-minute operation with speed factor 1.00 is dragged to start at 14:00 on a Monday, machine calendar 08:00 to 16:00 with a break 12:00 to 12:30 | Planned end is Tuesday 11:00; the bar is drawn in two parts with a hatched gap |
| T03 | Same operation on a machine with speed factor 1.25 | Machine minutes are 240; planned end is Tuesday 10:00 |
| T04 | Drop an operation of type Bend onto a Laser machine in the Move to another machine panel | Move refused with the R5 message; nothing changes |
| T05 | Stock 100 kg, an open receipt of 50 kg on 12-Dec; operation A needs 80 kg on 10-Dec, B needs 60 kg on 11-Dec, C needs 30 kg on 13-Dec | A Covered; B Short by 40 kg; C Covered by incoming. A Short operation reserves nothing. |
| T06 | A job needs skill Welding level 2 for 4 hours; the only employee with that skill is on leave that day | The operation shows 'Needs 1 more'; alert A04 is raised; Find replacements reports 'None found' |
| T07 | Planner drags an operation to start inside the frozen window | Refused with the R9 message; the Supervisor can override with a Reason of at least 5 characters, and alert A09 is raised |
| T08 | Add downtime of 6 hours on a machine with three scheduled operations | The dialog offers Re-plan; after Re-plan no operation overlaps the downtime and a summary shows the counts |
| T09 | Create a scenario, move 3 operations, press Compare | The table shows Live and scenario values and lists exactly those 3 operations |
| T10 | In the scenario, press Publish to Live with the option Keep Live's changes after changing one of the same operations in Live | The Live change is kept; the other two are published; toast says 'Published 2 operation changes to Live.' |
| T11 | Order View, press Expedite on an order | Priority becomes Urgent; the result dialog lists other operations that moved with their hour changes; no frozen or running operation moved |
| T12 | Order View, press Cancel on an order with a started operation | Message 'Production has started. Put the order on hold instead, or ask an Admin.' |
| T13 | Operator presses Start on an operation whose material is not issued | Button disabled; text 'Waiting for material' |
| T14 | Operator completes with quantity done 80 on a batch of 100 | Operation stays Running with quantity 80; a second button Complete with this quantity is offered |
| T15 | Record a despatch of 120 on a line with 100 ready | The field is refused: 'This despatch cannot be more than 100.' |
| T16 | A Sales Coordinator opens the Capital tab URL directly | Server returns 403 and the screen shows 'You do not have access.' |
| T17 | Two users move the same operation at the same time | The second receives the 409 message and a Reload button; no overlap is saved |
| T18 | Import orders file with one unknown item code among ten rows | 9 rows OK and 1 error; Import valid rows creates 9 draft orders; Download error rows contains the failed row with its message |
| T19 | Auto-plan all twice on unchanged data | The second run produces an identical schedule (same seed) |
| T20 | Check earliest date on a line when the Roll Former is fully booked for 5 days and material is available | The dialog reports the limiting factor 'Roll former' |
| T27 | Save a custom routing with links S10 to S20, S20 to S30 and S30 to S10 | Refused: 'The routing has a loop: S10 > S20 > S30 > S10.' |
| T28 | Add two links from S10 to S20 | Refused: 'Steps S10 and S20 have two links. Keep one.' |
| T29 | Routing S10 to S20 (FS), S20 to S30 (FS), S15 to S30 (FS). S20 ends Tuesday 11:00; S15 ends Monday 16:00 | S30 cannot start before Tuesday 11:00 |
| T30 | Link FS, lag 120 minutes, basis Elapsed; predecessor ends Monday 16:00 | Successor earliest start is Tuesday 08:00 (120 elapsed minutes end at 18:00, which is not working time) |
| T31 | The overlap example of 23.4, link End of each shift | Bending earliest start Tuesday 08:00; earliest end Thursday 11:20; with FS, Friday 10:30 |
| T32 | The same pair, link After units with transfer_qty 50 | Earliest start Monday 11:45 (225 working minutes after 08:00); earliest end Thursday 09:40 (tail 100 minutes after Wednesday 16:00) |
| T33 | Batch 250, yields 98, 99, 97 percent, BOM 2.0 kg per unit with 3 percent scrap on the first step | Inputs 266 (Laser), 261 (Bending) and 258 (Welding) units; material 547.96 kg |
| T34 | Bending starts Wednesday 09:00 with a material lead of 4 working hours | needed_by is Tuesday 13:00 |
| T35 | Plan batches: 1,000 units, size 250, due 10-Jan-2027, 7 days; then 1,050 units, size 250, minimum 100 | Four batches due 20-Dec-2026, 27-Dec-2026, 03-Jan-2027, 10-Jan-2027; then 250, 250, 250, 300 |
| T36 | Four batches of the same item on PB-1, setup 60, repeat setup 10, placed back to back | Setup applied 60, 10, 10, 10; total 90 minutes |
| T37 | Load example of 26.2 | Constraint Welding 98.1 percent; Laser Near-constraint 92.6 percent; Press brake 74.1 percent |
| T38 | Buffer examples of 26.6 | 37.5 percent Yellow; 25 percent Green; 75 percent Red; Red raises A17 and the order is At risk |
| T39 | Batch with earliest operation planned Thursday 08:00, release_lead_working_days 0 (set to 0 for this test), release_lookahead_days 2 | Planned release date Thursday 08:00; its material is absent from the Issue queue before then; the 06:00 job on Wednesday releases it |
| T40 | Batch 1 of 4 completed with 250 ready; despatch 250 | Batch 1 Despatched; order Partly despatched; the Despatch dialog shows four rows |
| T41 | Shift plan for Tuesday, shift A, for the laser operation of 23.4 (300 units) | Shift target 100; Monday, Tuesday and Wednesday targets add up to 300 |
| T42 | Gantt grouped by Supervisor with one employee that has no supervisor | The employee appears under No supervisor |
| T43 | Batch with throughput ₹30,000 and 600 constraint minutes | Throughput per constraint hour = ₹3,000 |
| T44 | A constraint machine idle for 45 working minutes with a released operation waiting for material | Alert A16 with reason 'Waiting for material' |
| T45 | Operator opens Bending on an OVERLAP link with 40 units arrived and a transfer lot of 50 | Start disabled with 'Waiting for 10 units from Laser cut' |
| T46 | Order with 3 lines; line 2 has an item with no routing. Press Confirm | Refused: 'Line 2: routing is not defined. Define it or mark it Route pending.' With Mark pending and confirm: order Confirmed, line 2 carries Route pending (auto), lines 1 and 3 have unscheduled operations, line 2 has none |
| T47 | Save a valid routing for line 2 | The auto flag clears, operations and requirement rows for line 2 are created, toast 'Routing saved.' |
| T48 | Mark BOM pending (manual) on a line with a valid BOM; press Release | Refused: 'Line 1 is waiting for its BOM.' After **BOM received**, Release is allowed |
| T49 | Put an order on hold until 15-Dec-2026 08:00 | Status On hold; unstarted operations unscheduled; the order is hidden from Yet to plan unless Show held orders; chip reads 'On hold till 15-Dec-2026' |
| T50 | The 15-minute job runs at 15-Dec-2026 08:15 | Order resumed to its earlier status, alert A21 raised, order shows in Yet to plan with 'Needs re-plan' |
| T51 | At 08:00 on 14-Dec-2026 | Alert A22 'Hold on order <no> ends on 15-Dec-2026.' |
| T52 | Hold type Until a date with a past date | Refused: 'Hold until must be after now and within 365 days.' |
| T53 | Press brake group: 8 operations: 1 of a held order, 1 of a Route pending line (no operation exists), 1 planned and unlocked, 1 cancelled, 4 unscheduled | Default list shows the 4 unscheduled; with Include already planned the list shows 5; the held one appears greyed only with Show held orders |
| T54 | Three operations of 100 minutes on one machine: A due Tuesday (item X), B due Wednesday (item Y), C due Thursday (item X); setup 60 minutes, repeat setup 10; campaign window 3 days; no lateness results either way | Suggested sequence A, C, B; setup 60 + 10 + 60 = 130 minutes instead of 180; the Why here of C reads 'Follows <A order> to save 50 min of setup.' |
| T55 | Save plan, then Undo within 30 minutes | Operations were Scheduled, locked false, plan_source suggested; after Undo they are Unscheduled again |
| T56 | Save and next machine from Laser to Press brake | The Press brake list shows the bending operation with Ready from equal to the planned end of its saved laser predecessor and 'estimated' no longer shown |
| T57 | Save 61 minutes after the suggestion | Refused: 'This suggestion has expired. Suggest again.' |
| T58 | Another user moves one proposed operation before Save | Save skips it: 'Changed by <user> at <time>.'; the rest are saved |
| T59 | Yet to plan with filter Flags = Route pending; save preset 'Waiting for route'; reload the page and choose the preset | Only matching orders, counts follow, preset restores the filter |
| T60 | Division-wise for Silo, All at once, then Save plan | Ghost blocks only on machines used by Silo orders; after Save, those orders have Plan state Planned and operations are not locked |
| T61 | Release an order that has one Route pending line, with and without Release ready lines only | Without: refused for that line; with: the other lines are released, the pending line stays Route pending and the order stays in Yet to plan |
| T62 | Yet to confirm: select 3 orders, one with a BOM-less line; Confirm selected | Dialog with Cancel, Mark pending and confirm, Confirm complete orders only; each choice behaves as named |
| T63 | OEE on machine minutes. Machine with speed_factor 1.25 and oee_pct 85. Operation with setup 20 and run 100 minutes. | Machine minutes = ceil(120 ÷ 1.25 ÷ 0.85) = 113 (R6). With oee_pct 100 the result is 96. |
| T64 | OEE applied once. Group with 2,700 working minutes in the horizon and required machine minutes (after R6) of 2,500. | Load ratio 92.6 percent. Changing oee_pct changes R, not A. The Load tab shows Effective hours = A × oee_pct for information only. |
| T65 | Shift with 3 breaks that ends after midnight. Shift B 16:30 to 00:30; breaks 18:30 to 18:40, 20:30 to 21:00, 22:30 to 22:40 (as in the test dataset). | Working minutes of the shift 430 (480 minus 50). The shift belongs to the weekday on which it starts. An operation running through 00:00 continues without a gap. |
| T66 | Break validation. Save a break from 15:30 to 16:30 in a shift ending 16:00; save two breaks that overlap. | Refused with 'A break must be inside the shift.' and 'Breaks must not overlap.' |
| T67 | Pool capacity. LASER_OP headcount 2 in shift A. Three laser operations overlap in time, each needing 1 LASER_OP. | The third is not planned at that time. Drag validator message: 'Skill LASER_OP has 2 of 2 people booked in shift A.' The scheduler moves it or flags it without enough operators (R13). |
| T68 | Crew with helpers. Step needs 1 LASER_OP and 2 HELPER; HELPER pool is 8 in A and 2 in B. | Both pools are booked for the whole block. With 1 HELPER left in the shift the operation is flagged 'without enough operators'. |
| T69 | Step skill wins. PACK-01 has info_skill PACKER; the bracket packing step needs QC_INSP. | The operation books QC_INSP from the pool. PACKER is ignored for scheduling (D23). |
| T70 | Waiting is booked. Overlap case of 23.4: Bending starts Tuesday 08:00, 600 productive and 500 waiting minutes. | Crew booked for 1,100 minutes. Utilisation and OEE count 600. The People Load tab shows the waiting share. |
| T71 | Combined link SS_FF. Cable tray op 10 to op 20: transfer_qty 40, lag 0, ff_lag_min 1.2. | Op 20 starts when op 10 has made 40 parts and ends no earlier than op 10 end plus 2 minutes (1.2 rounded up). With OVERLAP After units 40 the tail would be 48 minutes. |
| T72 | Chained overlap curve. Three steps linked by OVERLAP; the middle step has waiting minutes. | The middle step's output curve is 0 until its productive part begins (packed at the end of its block). The third step never starts earlier than an exact model would allow. |
| T73 | Join in sets. Two links into Weld, release_set_qty 20 on both. | Weld starts when 20 parts exist on each branch; with 19 on one branch it does not start. The incomplete last set is released when its predecessor completes. |
| T74 | Setup family. Powder coat, setup_min 30, repeat_setup_min 0, lots in order RAL 9005, RAL 9005, RAL 7035, RAL 7035, previous colour RAL 7035. | setup_applied_min 30, 0, 30, 0. |
| T75 | Family ignored elsewhere. Laser step with a setup_family filled, group without setup_by_family. | The family is ignored; R22 (same step, same item) applies. |
| T76 | Split suggestion. Cable tray assembly of 1,426 minutes on FAB-01 with FAB-02 and FAB-03 free. | A suggestion with 2 or 3 parts, each at least 25 units, finishing earlier by at least 15 minutes. The plan does not change until Accept split. After Accept the parts are linked operations with part_no; successors use the summed output. |
| T77 | Split limits. Operation of 40 units, min_split_lot_qty 25. | No suggestion is made (2 × 25 is more than 40). Manual split into 25 and 15 is refused. |
| T78 | Split by available material. Roofing coil 8,000 kg on hand, 8,633 kg needed, PO expected 18-Dec. | Suggestion 'Start 566 sheets (556 good at the end) now, rest 44 after the receipt'. Part B starts after the receipt. If a part would be under 25 units or under min_batch_qty, no suggestion. |
| T79 | Release lead. Earliest operation planned Thursday 08:00; release_lead_working_days 1. Repeat with Monday 08:00 and Sunday off. | Planned release dates Wednesday 08:00 and Saturday 08:00 on that machine's calendar; if Wednesday is a holiday, Tuesday 08:00. |
| T80 | Working day for despatch prep. despatch_prep_days 1; last operation ends Friday. | Machine on a Monday to Friday calendar: predicted despatch day is Monday. Machine on a Monday to Saturday calendar: Saturday. |
| T81 | Pass 2 order. Two constraint operations C1 then C2 in the drum. | Predecessors are placed for C2 first, then C1 (reverse drum order). Every predecessor ends at or before its constraint start minus 16 working hours, or the operation is marked 'Buffer penetrated by planning'. |
| T82 | Determinism. Run Auto-plan twice on the same data, same engine version, same server. | Operation Schedule exports are identical. The Plan Run record holds engine_version, input_hash, seed and parameters. |
| T83 | Solver gate failure. Set optimiser_time_limit_sec to 1 on D11-scale data. | The fallback plan is published with no rule violations. The Plan Run says 'Fallback used: G1'. The toast reads 'Plan made by the fast method.' |
| T84 | Operator language. User with language hi, then bn, then en. | The Operator screen shows labels, buttons and messages in that language without reloading; a missing text falls back to English. Planning screens stay English. |
| T85 | Dense layout. Open the Schedule Board and the Orders list at 1280 px width. | Base font 13 px, table rows 28 px, Gantt rows 32 px. The Operator screen keeps touch targets of at least 44 px. |
| T86 | Go-live import. Excel with masters, open orders and stock. | Row counts reconcile with the file; errors are listed per row with sheet and row number; nothing is saved when any master fails validation. |
| T87 | ERP ownership. After the adapter is switched on. | Order quantities, stock balances and purchase orders are read only in the planner with the message 'Owned by the ERP.'; plan fields stay editable. |
| T88 | Bottleneck test with real data (D65). 25 to 30 real open order lines and committed load per group. | NOT RUNNABLE until the data is sent. When it runs: the constraint is named, load ratios and buffer zones are reviewed with the product owner. |
| T89 | Split visibility. Two operations have valid splits: one on a batch that is on track and gains 20 minutes, one on a batch that is At risk and gains 20 minutes. | The Operation drawer offers both. The Planning Workspace list and badge show only the At risk one. A split that gains 60 minutes on an on-track batch is also shown. |
| T90 | Backward placement. Batch off the constraint path, due 12-Jan, shipping buffer 16 hours, plan span 3 days; release lead 1 working day. | The first operation is planned about 4 working days before the due date, not now; the planned release date is one working day before that start. A batch that cannot meet the due date from its release date is planned as early as allowed and shown Late. |

### 20.2 Calculation tests (worked examples)

**T21 Order-to-despatch.** An order is confirmed on 01-Dec-2026, released on 02-Dec, its first operation starts on 04-Dec, its last operation ends on 09-Dec, and it is despatched in full on 11-Dec. Expected: S1 = 1, S2 = 2, S3 = 5, S4 = 2, OTD = 10 days (the stages add to the total). If the earliest line due date is 12-Dec, Target days = 11 and Delay days = 0.

**T22 Aggregates.** Five despatched orders have OTD of 10, 14, 6, 20 and 12 days. Expected: Average 12.4, Median 12, P90 20 (rank = ceil(0.9 × 5) = 5), Minimum 6, Maximum 20, Orders counted 5.

**T23 Capital blocked.** One line of 100 units. Material of ₹50,000 is issued on 02-Dec. Cumulative conversion cost booked at the end of each day is: 02-Dec ₹0, 03-Dec ₹0, 04-Dec ₹4,000, 05-Dec ₹8,000, 06-Dec ₹12,000, 07-Dec ₹14,000, 08-Dec ₹14,000, 09-Dec ₹14,000. On 07-Dec 40 units are despatched; on 09-Dec the remaining 60 units are despatched. Expected daily values V (rupees): 02-Dec 50,000; 03-Dec 50,000; 04-Dec 54,000; 05-Dec 58,000; 06-Dec 62,000; 07-Dec 64,000 (despatch of that day is not yet deducted); 08-Dec 38,400 (64,000 × 60 percent); 09-Dec 38,400 (the second despatch is deducted from 10-Dec); 10-Dec 0. Span 02-Dec to 09-Dec, N = 8. Capital-days = ₹4,14,800. Average capital blocked = ₹51,850. Peak = ₹64,000 on 07-Dec. Cost of capital at 12 percent = 414,800 × 0.12 ÷ 365 = ₹136.37.

**T24 Portfolio average.** Two orders have V of 100 on each of days 1 to 4 and 50 on each of days 3 to 6 respectively (the second order is zero on days 1 and 2). For the period day 1 to day 6, D = 6. Expected: sum = (100 × 4) + (50 × 4) = 600, average capital blocked = 100.

**T25 On-time delivery.** In a month, 20 batches are due. 15 were despatched in full on or before the due date, 3 were despatched late, 2 are still open and past due. Expected: OTD% = 15 ÷ 20 = 75 percent; Late batches = 5; Average delay days is computed over the 3 despatched late batches only.

**T26 OEE.** A machine has 2,400 scheduled working minutes in a week, 240 minutes of downtime, standard minutes of completed operations 1,800, run minutes 2,000, quantity done 500 and scrap 25. Expected: Availability 90 percent, Performance 90 percent, Quality 95 percent, OEE 76.95 percent (shown as 77.0).

### 20.3 Test automation

Every test T01 to T90 has a class. The file 08_planner_tests.py runs class A against the prototype today (about 28 tests, a few seconds, plain unittest or pytest). The production engine must pass the same tests: only the engine module name in the file changes.

| Class | Meaning | Count | Tests |
| --- | --- | --- | --- |
| A | automated here | 28 | T02 to T03, T19, T21 to T26, T33, T63 to T69, T71, T74 to T80, T82, T89 to T90 |
| E | engine or API (needs the production engine) | 45 | T05 to T10, T17 to T18, T20, T27 to T32, T34 to T40, T43 to T44, T46 to T55, T57 to T58, T61 to T62, T70, T72 to T73, T81, T83, T86 to T87 |
| U | screen test (browser, end of phase) | 16 | T01, T04, T11 to T16, T41 to T42, T45, T56, T59 to T60, T84 to T85 |
| B | blocked by missing data | 1 | T88 |

Class E tests are written as automated tests when the engine and API exist (engine stages of 31.2). Class U tests are run in a browser at the end of each phase. The suite found one error in this document before release: test T03 said the planned end is Tuesday 09:00; 120 minutes are worked on Monday and 120 on Tuesday, so the end is Tuesday 10:00 (corrected).

## 21. Build phases

Suggested team: 2 back-end developers, 2 front-end developers, 1 tester, 1 designer (part time), the product owner (Dipak) available for 2 hours a week for review. Durations are guidance; the exit criteria are binding.

| Phase | Scope | Exit criteria |
| --- | --- | --- |
| 1. Foundation (about 9.5 weeks) | Environments, authentication, roles (16), all masters (14.1 to 14.4, Customers to Calendars), data model (4), import templates for masters, Orders (10 without Promise helper), Release creating jobs and operations, manual scheduling with the validator for R1 to R6 and R18, Machine View and Order View with real data, Audit Log; Departments, shift codes, Order type, routing network and editor with templates (22), custom BOM and BOM editor (24.1, 24.7), batch data and Plan batches dialog (25.2, 25.3); tests T27, T28, T35; Confirm creating planning documents (D14), order flags with hold till and the Order Flag Event table (30.3, 30.4), the three pool lists with the shared filter component (30.6, 30.7); tests T46 to T52, T59, T62; Shift breaks and calendars past midnight (4.6), Machine oee_pct and info skill, Committed Load (4.5), pool headcount and crew model (4.7, 22.9, 12.5), step setup family field, dense look and translation files (19), Gantt library choice (D61); tests T65 to T69 and T85 | Tests T01 to T04, T12, T17 and T18 pass; the sample plant loads; Machine View and Order View show the same schedule |
| 2. Resources (about 14.5 weeks) | Materials (11) with R8, People (12) with R7, Schedule Board (9) with scenarios, Auto-plan (15.1), downtime, alerts A01 to A09 and A12, Dashboard tiles except capital; Overlap (23), stage-wise quantity flow and material planning (24.2 to 24.6), campaign setup (25.4), constraint identification, drum-buffer-rope passes, buffers and calendar exceptions (26.1 to 26.7), Gantt grouping and Day plan (27.2 to 27.4); tests T29 to T34, T36 to T38; Planning Workspace modes, machine queue, availability rule R27, proposals R28 to R30, save, undo, Planning Session (30.5, 30.8 to 30.11); tests T53 to T58, T60, T61; OEE in R6 and the load ratio, SS_FF and release in sets, setup family rules, chained overlap curve, waiting penalty, split suggestion and split by material, release lead one working day, Pass 2 in reverse drum order, engine stages 1 to 6 with determinism and fallback (31); tests T63, T64 and T70 to T83 | T05 to T11, T19 and T20 pass; optimiser meets the time limit at the scale of D11 |
| 3. Execution and money (about 7 weeks) | Operator screen (16.2), progress, despatch (10.5, 10.6), Issue queue, purchase requests, Metrics (13.2 to 13.6) including capital snapshot, remaining alerts, exports, print pages; Rope release and batch release (25.5, 26.5), Constraint and Buffers screen (26.8), Shift plan with print and email (27.5), batch despatch and metrics (25.6, 25.7), constraint measures (26.9), floor changes (23.5), alerts A16 to A20; tests T39 to T45; Operator screen in English, Hindi and Bengali (16.2), crew shown on the Operator screen, Plan Run records readable through the API (17.2); test T84 | T13 to T16 and T21 to T26 pass; a Finance user can reconcile one real order by hand to the Capital tab |
| 4. Intelligence and ERP (about 5 weeks) | Duration learning (15.3), Ask panel (15.5), ERP adapter for the chosen ERP (17.6), performance and security hardening, user training material; Go-live import of masters, open orders and stock, ERP ownership rules, hosting on the ERP server, adapter choice; tests T86 and T87; T88 when the real data arrives | Load test at D11 passes; adapter pull and push pass on a copy of the ERP; user acceptance signed by the product owner |

**Order of building inside a phase:** database and API first, then the screen, then the tests; a feature is finished only when its screen, API, permission checks, audit entries, alerts and tests all exist.

Consolidated durations: Phase 1 about 9.5 weeks, Phase 2 about 14.5 weeks, Phase 3 about 7 weeks and Phase 4 about 5 weeks, about 36 weeks in total. Durations are guidance; exit criteria are binding.

## 22. Order types, routing network and dependencies

### 22.1 Regular and Custom orders

The Order gets a mandatory field order_type (enum Regular, Custom; default Regular).

|  | Regular order | Custom order |
| --- | --- | --- |
| Routing used | The item's standard routing (22.2) | A routing owned by the order line |
| BOM used | The item's standard BOM (24.1) | A BOM owned by the order line |
| Item | FG or SFG with a routing and a BOM | Any FG or SFG; it may have no routing |
| Who edits the routing | Masters screen only | Planner and Admin, inside the order form |

The order form (10.2) shows a radio **Regular / Custom** above the lines grid. Changing it after lines exist opens a confirm dialog 'Changing the order type removes the custom routing and BOM of every line.' with **Cancel** and **Change**. The lines grid gets two new columns, **Routing** and **BOM**. Each shows 'Standard (4 steps)' for a Regular line, 'Custom (3 steps)' once defined, or 'Not defined' in red. Clicking one opens the routing editor (22.4) or the BOM editor (24.7) in a drawer. For a Custom line the first click shows a dialog with a dropdown **Start from** (**Item standard**, disabled when the item has no routing; **Template**, with a second dropdown listing routing templates; **Blank**) and the buttons **Cancel** and **Start**.

Confirm (8.6) is refused when a line has no valid routing or BOM, with the message 'Line <n>: routing is not defined.' or 'Line <n>: <validation message>.'. A Custom routing can be edited until the first operation of the line starts. After Release, saving replaces only the operations that have not started, after a confirm dialog 'N unstarted operations will be replaced. Started operations stay.'

### 22.2 Routing data

A routing is a **network of steps joined by links**. It belongs to an owner: an Item (standard routing), an Order Line (custom routing) or a Template (22.5). The columns owner_type (Item, OrderLine, Template) and owner_id appear on both tables below.

**Routing step**

| Field | Type | Mandatory | Rule |
| --- | --- | --- | --- |
| step_code | text(10) | Yes | For example S10. Unique within the owner. |
| seq | integer | Yes | Display order, multiples of 10. Has no scheduling meaning; only links order the steps. |
| name | text(60) | Yes | For example Laser cut. |
| machine_group_id | FK | Yes |  |
| setup_min | integer | Yes | Setup minutes for a first run. Default 0. |
| repeat_setup_min | integer | Yes | Setup minutes when the same step of the same item runs straight after itself on the same machine (25.4). Default equal to setup_min. Must not exceed setup_min. |
| setup_family | text(30) | No | Used only when the step's machine group has setup_by_family (D32). Example: the powder coat colour RAL 9005. When the family equals that of the previous operation on the machine, repeat_setup_min applies instead of setup_min (25.4). |
| run_min_per_unit | decimal(10,3) | Yes | Greater than 0. |
| skill_id, min_skill_level, operators_needed | as 4.4; form the first crew row (22.9) | Yes |  |
| yield_pct | decimal(5,2) | Yes | Good units out of 100 units in. Default 100. Above 0 and at most 100. |
| output_item_id | FK Item | No | The semi-finished item this step produces (24.1). |

**Routing link**

| Field | Type | Mandatory | Rule |
| --- | --- | --- | --- |
| predecessor_step | text(10) | Yes | A step code of the same owner. |
| successor_step | text(10) | Yes | Different from the predecessor. |
| link_type | enum FS, SS, FF, OVERLAP, SS_FF | Yes | Default FS. Meaning in 22.3. SS_FF is the combined link of 23.6 (D28). |
| lag_min | integer | Yes | Zero or more. Default 0. |
| lag_basis | enum Working, Elapsed | Yes | Default Working. Elapsed counts calendar minutes (for example curing time). |
| transfer_mode | enum After units, After percent, End of each shift | Only for OVERLAP | Section 23. |
| transfer_qty | decimal | When mode is After units, or for SS_FF | Greater than 0. Also used by SS_FF, where it is the quantity after which the successor may start. |
| transfer_pct | decimal | When mode is After percent | 1 to 99. |
| ff_lag_min | decimal(8,2) | Only for SS_FF | Finish lag in minutes, zero or more (for example 1.2). The successor ends no earlier than the predecessor end plus this lag, rounded up to a whole minute (23.6). |
| release_set_qty | decimal | No | Join release in sets (D29): units of predecessor output released to the successor as one set. Empty means the successor waits for the whole predecessor (default). Above 0 (23.9). |
| qty_ratio | decimal(8,4) | Yes | Units of predecessor output needed per unit of successor input. Default 1. Above 0. |

### 22.3 Dependency rules (rules R1a to R1e)

In this table P is the predecessor operation and S the successor operation of the same batch. All times are scheduled times. Lag in working basis counts working minutes of the successor's machine calendar.

| Rule | Link type | Constraint |
| --- | --- | --- |
| R1a | FS (finish to start) | S.start ≥ P.end + lag |
| R1b | SS (start to start) | S.start ≥ P.start + lag |
| R1c | FF (finish to finish) | S.end ≥ P.end + lag |
| R1d | OVERLAP | S.start ≥ T + lag and S.end ≥ P.end + tail + lag, where T and tail are defined in Section 23 |
| R1f | SS_FF (start after units, finish after lag) | S.start ≥ T + lag_min and S.end ≥ P.end + ff_lag_min, where T is the first time P has produced transfer_qty units (Section 23.6) |
| R1e | Join and parallel | An operation with several incoming links starts only when every incoming link is satisfied (AND join). Steps with no link between them are independent: they may run at the same time on different machines. A batch is finished when every step that has no successor is completed. |

Rule R2 (one operation at a time on a machine) is unchanged.

### 22.4 Routing editor

Opened from the item drawer (**Edit routing**), from a Custom order line (22.1), or from the Routing templates master. It opens as a drawer 1100 px wide with the **steps table** on the left (about 70 percent) and a **graph preview** on the right.

**Steps table columns:** Step code, Name, Machine group, Setup min, Repeat setup min, Setup family, Run min per unit, Skill, Min level, Operators, Crew (extra rows, 22.9), Yield %, Output item, **Links**. The Links cell shows 'From: S10 (FS), S15 (FS)' or 'Start' when there is no predecessor, and opens the **Links popover** when clicked.

**Links popover:** a table with one row per incoming link: Predecessor step (dropdown of the other steps), Link type, Lag min, Lag basis, Transfer mode, Transfer quantity or Transfer percent (the box shown depends on the mode), Finish lag (SS_FF only), Set size (release in sets), Quantity ratio, and a trash icon. Buttons: **Add link**, **Done**.

**Graph preview** (read only): each step is a box showing step code, name and machine group; boxes are placed in columns by depth (a step's depth is the longest chain of links from a start step) and arrows show links, labelled with the link type and lag (for example 'FS', 'SS +30', 'Overlap per shift'). Parallel steps sit one above the other. A box whose group is the current constraint (Section 26) shows a small 'Constraint' badge. Clicking a box selects its row.

| Button | Behaviour |
| --- | --- |
| **Add step** | Adds a row at the end with the next step code (S10, S20, S30), cursor in Name. |
| **Duplicate step** | Copies the selected row with a new code; links are not copied. |
| **Delete step** | Removes the selected row and every link that touches it, after a confirm dialog when links exist: 'Delete step <code> and its N links?' |
| **Move up** and **Move down** | Change seq only; the preview does not change. |
| **Auto-link in order** | Confirm dialog 'Replace all links with a simple chain in the order shown?' then creates an FS link from each step to the next in seq order. |
| **Use template** | A dropdown of templates; confirm dialog 'Replace the current steps?' then copies the template. Visible for Custom lines and for new item routings. |
| **Save as template** | Dialog with Code and Name; creates a Template from the current routing. |
| **Check routing** | Runs the validations below and shows a list of messages, or 'Routing is valid.' |
| **Cancel** | Closes; confirm dialog 'Discard your changes?' when edited. |
| **Save routing** | Runs the validations; saves only if none fails. The summary line under the table reads 'Total standard minutes for 1 unit: N' (sum of setup is excluded) and 'Longest chain: N steps'. |

**Validations (exact messages):**

| Code | Message |
| --- | --- |
| V1 | 'Step code <code> is used twice.' |
| V2 | 'Add at least one step.' |
| V3 | 'The routing has a loop: <S10 > S20 > S10>.' |
| V4 | 'Step <code> is not connected to the other steps.' (all steps must form one connected network when there is more than one step) |
| V5 | 'Step <code> has no machine group.' |
| V6 | 'Group <name> has no available machine.' |
| V7 | 'Link <a> to <b> needs a transfer quantity.' or 'Link <a> to <b> needs a transfer percent.' |
| V8 | 'Transfer percent on link <a> to <b> must be between 1 and 99.' |
| V9 | 'Steps <a> and <b> have two links. Keep one. Use the link type SS_FF when a start link and a finish link are both needed.' |
| V10 | 'Yield of step <code> must be above 0 and at most 100.' |
| V11 | 'Repeat setup of step <code> cannot be more than its setup.' |
| V12 | 'Link <a> to <b> needs a transfer quantity and a finish lag.' |
| V13 | 'Set size on link <a> to <b> must be above 0.' |
| V14 | 'Step <code> needs at least one operator in its crew.' |
| V15 | 'Crew of step <code> lists <skill> twice.' |

### 22.5 Routing templates

A Template is a routing with owner_type Template, a Code and a Name. A new master **Routing templates** appears under Masters with the usual pattern (14.1); its row click opens the routing editor. Seed templates: 'Laser > Bend > Fabricate', 'Laser > Bend > Weld > Powder coat', 'Roll form > Cut > Pack'.

### 22.6 Operations created from a routing

At Release, for every Batch and every step, the system creates one Operation and copies the step data into it (snapshot), and for every link creates an **Operation Link** row (batch_id, predecessor_operation_id, successor_operation_id, and a copy of link_type, lag_min, lag_basis, transfer_mode, transfer_qty, transfer_pct, qty_ratio). It also copies the routing steps, links and BOM lines into job-owned snapshot tables, so later changes to masters never alter a released job. New Operation fields: step_code, department_id (taken from the scheduled machine), input_qty and output_qty (24.2), setup_applied_min (25.4), waiting_min (23.3).

**Planned minutes** of an operation = setup_applied_min + run_min_per_unit × input_qty, then divided by the machine's speed_factor (R6). This replaces the formula in 4.4, which used the batch quantity.

### 22.7 Examples of custom routings

| Case | Steps and links | Meaning |
| --- | --- | --- |
| A. Strictly one after another | S10 Laser, S20 Bending, S30 Fabrication; S10 to S20 FS; S20 to S30 FS | Bending starts only when all laser work of the batch is finished, and so on |
| B. Overlapped | Same steps; S10 to S20 OVERLAP mode End of each shift; S20 to S30 FS | Bending starts the day after laser starts, working on what laser finished in earlier shifts |
| C. Side by side, then joined | S10 Laser plates; S15 Tube cutting; S20 Bending; S30 Welding; S10 to S20 FS; S20 to S30 FS; S15 to S30 FS | Laser and tube cutting run in parallel; Welding starts when both bending and tube cutting are finished |
| D. Start after 40 parts, finish a little after the predecessor | Cable tray: S10 to S20 SS_FF, transfer_qty 40, lag 0, ff_lag_min 1.2 | S20 starts when S10 has made 40 parts and ends 1.2 minutes (rounded up to 2) after S10 ends. OVERLAP After units 40 would give a tail of 40 × 1.2 = 48 minutes |
| E. Join released in sets | S10 Bend left and S15 Bend right, both to S30 Weld; release_set_qty 20 on both links | Weld starts when 20 left and 20 right parts exist and works in sets; it does not wait for both branches to finish |

### 22.8 Display of links

In the Order View Plan tab (8.3.1) and the Operation drawer, arrows are drawn by link type: solid for FS, dashed for SS, dotted for FF, a double line labelled with the quantity (for example '100 per shift') for OVERLAP. A legend sits under the chart. The Operation drawer gets a fifth tab Links that lists predecessors and successors with link type, lag, and for OVERLAP the units available now and units still to come. SS_FF is drawn as a dashed line from the start joined to a dotted line to the finish, labelled for example 'SS 40, FF +1.2'.

### 22.9 Step crew (D23, D25)

Every routing step has a **crew**: the people it needs besides the machine. The table **Step crew** holds owner_type, owner_id, step_code, skill_id, role (enum Operator, Helper), count (integer, 1 or more) and min_skill_level (1 to 3, used for Operator rows in Named mode). Rules:

- The first row of the crew is the step's skill_id, min_skill_level and operators_needed of earlier versions; existing routings migrate to one Operator row each. Further rows are added in the **Crew popover** of the routing editor (columns Skill, Role, Count, Min level, trash icon; buttons **Add crew row** and **Done**).

- A step needs at least one Operator row (V14) and may not list the same skill and role twice (V15). Helper rows are drawn from the pool of their skill, normally HELPER.

- Only the crew of the routing step decides who is needed. The skill that the machine sheet lists for a machine (info_skill_id) is information and never blocks planning (D23).

- At Release the crew is copied into the Operation (snapshot). operators_needed of the Operation is the sum of its Operator rows. The Operator screen shows the whole crew.

- Every crew row is booked for the whole block of the operation (R7, 23.7), and every row counts in the load of its skill (26.2).

## 23. Overlap between steps (transfer quantities)

### 23.1 Purpose

Overlap lets a following step start on the first finished units while the earlier step is still running, for example laser cutting for 3 days where the first day's output already goes to bending on day 2. It is the link type OVERLAP (22.2). Without it, the following step waits for the whole batch.

### 23.2 Output curve of the predecessor

For predecessor P: input quantity Qin, output quantity Qout = Qin × yield_pct ÷ 100, setup minutes S, run machine minutes R = run_min_per_unit × Qin ÷ speed_factor. Let w(t) be the working minutes of P's machine elapsed since P's planned start (breaks, non-working time and downtime do not count). Cumulative units finished by time t:

u(t) = Qout × min(1, max(0, (w(t) − S) ÷ R)), rounded down to whole units for unit type nos and set, and to 3 decimals for kg, m, sqm and ltr.

Once P has started, u(t) is the recorded quantity done (Quantity update events, 16.2) up to the last update, and continues at the planned rate after it.

### 23.3 Availability time T, tail and waiting

| Transfer mode | Time T when the first lot is available | Last lot L (units) |
| --- | --- | --- |
| After units | The first time u(t) reaches transfer_qty (capped at Qout) | min(transfer_qty, Qout) |
| After percent | The first time u(t) reaches ceil(transfer_pct × Qout ÷ 100) | the same number of units |
| End of each shift | The end of the first shift in which P produced at least min_transfer_qty units (Setting, default 1) | Units produced in the last shift of P |

**Tail** = L × qty_ratio × run_min_per_unit(S) ÷ speed_factor(S's machine), the working minutes the successor needs for the last lot. The successor's end is S.end = max(S.start + setup_applied_min(S) + run minutes(S), P.end + tail + lag). The successor occupies its machine from S.start to S.end. Productive minutes are setup plus run; the rest is waiting_min. Waiting minutes block the machine, are drawn as a lighter hatch inside the block, are counted as booked capacity in Load (7.2), and are not counted as run minutes in utilisation and OEE (13.4, 13.5).

The scheduler chooses S.start freely at or after T plus lag. Where the objective gives no reason to start early (the successor is not the constraint, Section 26), it starts as late as possible without delaying S.end, so that waiting minutes are as few as possible.

### 23.4 Worked example

Assume a calendar of Monday to Saturday, 08:00 to 16:00 with a break from 12:00 to 12:30 (450 working minutes a day), speed factor 1.00 and no downtime. Laser (P): batch of 300 units, setup 0, run 4.5 minutes per unit, so 1,350 minutes, starting Monday 08:00 and ending Wednesday 16:00; it makes 100 units per day. Bending (S): 2.0 minutes per unit, setup 0, 600 run minutes.

| Link | Earliest start of Bending | Bending end | Reason |
| --- | --- | --- | --- |
| FS | Thursday 08:00 | Friday 10:30 | 600 minutes: 450 on Thursday, 150 on Friday |
| OVERLAP, End of each shift | Tuesday 08:00 (first 100 units exist at Monday 16:00) | Thursday 11:20 at the earliest | Tail = 100 units × 2.0 = 200 minutes after laser ends on Wednesday 16:00 |

If Bending starts on Tuesday 08:00 it occupies its machine until Thursday 11:20 with 600 productive and 500 waiting minutes. If Bending starts on Wednesday 09:20 it needs 600 productive minutes and ends Thursday 11:20 with no waiting. The overlap finishes Bending about one working day earlier than FS.

### 23.5 Floor behaviour

The Operator screen (16.2) uses **available input** to decide whether an operation can start or continue: available = sum over incoming links of (P.qty_done × qty_ratio) − (this operation's qty_done + qty_scrap). For an OVERLAP link the **Start** button is enabled when available is at least the transfer lot (the transfer quantity, the percent quantity, or min_transfer_qty for per shift); otherwise it is disabled with the text 'Waiting for <n> units from <step name>'. For FS links the text stays 'Previous step not finished'. A **Complete** or **Quantity update** with a quantity above available is refused: 'Only <n> units have arrived from <step name>.' A new button **Update quantity** (on Running and Paused cards) opens a dialog with Quantity done so far (number, not less than the last recorded) and **Cancel** and **Save**; it creates a Quantity update event. At the end of each shift, when a step feeds an OVERLAP link in the End of each shift mode, the Supervisor must record quantity for it; a missing update raises alert A20 (Section 18.1).

### 23.6 Combined link SS_FF (D28)

For link_type SS_FF with predecessor P and successor S: **S.start ≥ T + **lag_min, where T is the first time the output curve u(t) of P (23.2) reaches transfer_qty (capped at P's output quantity), as for After units; and **S.end ≥ P.end + **ff_lag_min, rounded up to a whole minute, on the working basis of S's calendar unless lag_basis is Elapsed. There is no computed tail: the finish constraint is the explicit lag. Waiting minutes are worked out as in 23.3 with the tail replaced by ff_lag_min.

**Example (cable tray, test data).** Operation 20 may start after 40 parts of operation 10 and must end 1.2 minutes after operation 10 ends. With OVERLAP After units 40 the tail would be 40 × 1.2 = 48 minutes after operation 10 ends; with SS_FF it is 2 minutes. Use OVERLAP when the successor still has a last lot to process after the predecessor ends; use SS_FF when the successor works in step with the predecessor and finishes almost at once.

### 23.7 Operators during waiting (D26)

The crew of an operation whose block contains waiting minutes is booked from S.start to S.end, including the waiting minutes. The scheduler therefore starts such a step as late as it can without delaying S.end (23.3), because every waiting minute costs crew time as well as machine time. Utilisation and OEE still count productive minutes only. The People Load tab (12.4) counts the whole block and shows the waiting share.

### 23.8 Chained overlaps (D30)

When an overlapped step is itself the predecessor of another OVERLAP or SS_FF link, its output curve u(t) is taken as if its waiting minutes came first and its setup and run minutes were packed at the end of its block. The curve therefore never promises units earlier than they can exist, and the third step may start later than an exact flow model would allow. An exact flow model is not built in version 1.

### 23.9 Join released in sets (D29)

A link with release_set_qty = n lets the successor S take the output of P in sets of n units. It behaves as OVERLAP After units with transfer_qty n, with these additions: S works only on complete sets; the incomplete last set is released when P is completed; and for a join with several incoming links S starts when every incoming link has produced its first set (qty_ratio applied) and every incoming link without a set size is satisfied as in R1e. Available input on the Operator screen (23.5) counts complete sets only. A link without release_set_qty keeps the default: the join waits for the whole predecessor.

## 24. Stage-wise BOM and material planning

### 24.1 BOM structure

Every BOM line is tied to the **step where it is consumed**. A BOM belongs to an owner: an Item (standard) or an Order Line (custom).

| Field | Type | Mandatory | Rule |
| --- | --- | --- | --- |
| owner_type, owner_id | as 22.2 | Yes | Item or OrderLine |
| step_code | text(10) | Yes | Must exist in the owner's routing. Replaces needed_at_op_seq. |
| material_item_id | FK Item | Yes | RM or SFG |
| qty_per_unit | decimal(14,4) | Yes | Quantity per **unit entering that step**. Above 0. |
| scrap_pct | decimal(5,2) | Yes | Default 0. Allowance on this line only. |
| supply | enum Stock, Earlier step | Yes | Stock: taken from stock and purchases. Earlier step: made by a step of the same routing (an SFG). |
| from_step_code | text(10) | When supply is Earlier step | The step whose output_item_id equals this material; it must be a predecessor (direct or further back) of step_code. |
| issue_timing | enum At step start, In daily lots | Yes | Default At step start. |

Messages: 'Material line needs a step.', 'Step <code> is not in the routing.', 'Material <item> is listed twice for step <code>.', 'Material <item> must come from an earlier step.', 'Step <code> does not make <item>.'

### 24.2 Quantity flow through the steps

For a Batch of finished quantity Q, compute backwards from the end steps (reverse order of the network):

- For an end step (no successors): output_required = Q.

- For any other step: output_required = sum over its outgoing links of (input_qty of the successor × qty_ratio of that link).

- For every step: input_qty = output_required ÷ (yield_pct ÷ 100).

Rounding: carry the calculation in full precision from the last step back to the first, using the unrounded input of each successor, and round up only the quantity stored for each step: to the next whole unit for unit types nos and set, and to 3 decimals for kg, m, sqm and ltr. (Rounding at every step and passing the rounded numbers upstream over-orders on small quantities: it would give 11 laser pieces instead of 5 for 4 good panels in the test data.) input_qty is the quantity the operation processes (22.6); output_qty is output_required for that step. Confirmed in D31.

**Example.** A batch of 250 units through Laser (yield 98), Bending (yield 99) and Welding (yield 97), all ratios 1. Welding: input = 250 ÷ 0.97 = 257.73, stored as 258. Bending: input = 257.73 ÷ 0.99 = 260.34, stored as 261. Laser: input = 260.34 ÷ 0.98 = 265.65, stored as 266. With a BOM line of GI sheet 2.0 kg per unit entering Laser and 3 percent scrap, the requirement is 266 × 2.0 × 1.03 = 547.96 kg.

### 24.3 Material requirement per batch and step

At Release (and whenever batches change) one Material Requirement row is created per Batch and BOM line (the table of 4.10 gains batch_id, step_code and issue_timing):

required_qty = input_qty(step) × qty_per_unit × (1 + scrap_pct ÷ 100), rounded up as in 24.2.

needed_by = planned start of that step's operation for that batch minus a **material lead**: constraint_buffer_hours if the step's machine group is the constraint (Section 26), otherwise material_buffer_hours (default 4 working hours). Lines with supply Earlier step are not stock-checked; their status is 'From step <code>' and they follow the producing step instead.

For **In daily lots**, the requirement is split into one row per working day of the operation, in proportion to the planned minutes in that day, each with needed_by equal to that day's start minus the material lead.

### 24.4 Material availability (rule R8)

For each purchased or stocked material, take all requirement rows of all batches and orders in the scenario and sort them by needed_by ascending. Walk through them keeping a balance that starts at stock on hand (all stores). For each row: add open expected receipts dated on or before needed_by (once each); if balance is at least required_qty the row is **Covered** (or **Covered by incoming** if it needed a receipt to reach that), and the balance is reduced; otherwise the row is **Short** by the difference and **reserves nothing**. After the operation's material is issued, the row is **Issued**. Ties in needed_by are broken by rule R14.

### 24.5 Issue and partial issue

The Issue queue (11.4) lists requirement rows with needed_by within issue_lookahead_hours of now and not yet fully issued, and respects the rope (26.5): no row is listed before its batch's planned release date. The queue gets the columns Batch and Step, and the Issue dialog shows them read only. Issues are recorded against the batch, so the cost of material (13.3) belongs to the batch. Partial issues are allowed; the row stays in the queue until issued quantity reaches required quantity.

### 24.6 Screen changes for material planning

- **Materials overview (11.1):** the columns Required next 7 days and Required next 28 days use needed_by of the rows, so material needed by a later step counts later in time.

- **Item drawer, Demand tab (11.2):** adds the columns Batch and Step.

- **Order View, Materials tab (8.3.3):** a toggle **Group by stage** (default on) groups the rows under Batch then Step name, each group showing the step's planned start and the material status; with the toggle off, the flat table of 8.3.3 is shown.

- **Shortage message (11.3, alerts):** 'Short for <order> batch <n> step <name>: needs <qty> <uom> by <date time>.'

### 24.7 BOM editor

A drawer 900 px wide with a table. Columns: Step (dropdown of the owner's routing steps, showing code and name), Material (searchable), Qty per unit, Unit (read only), Scrap %, Supply, From step (shown when supply is Earlier step), Issue timing, and a trash icon. Buttons: **Add material** (adds a row), **Add from item BOM** (Custom lines only; a dialog with checkboxes of the item's standard BOM lines; **Cancel**, **Add selected**), **Check BOM** (runs the messages of 24.1 and also lists steps with no material: 'Step <code> has no material.' as an information line, not an error), **Cancel**, **Save BOM**. A summary line shows 'Standard material cost for 1 finished unit: ₹N', computed with the standard cost of stock lines multiplied by the quantity flow of 24.2 for Q = 1 (rounding not applied). Changes to an Item's BOM apply to new orders only (a notice says so); a Custom line's BOM may change until the first operation using the changed step has started.

### 24.8 Split by available material (R32, D36)

When a requirement row is Short, or Covered by incoming, and the stock that is free at its needed_by (R8) covers part of it, the Order View and the Planning Workspace offer the suggestion **Split by available material**. **R32:** the part that can start now is the largest whole number of units of the step whose material (qty_per_unit × (1 + scrap_pct ÷ 100) per unit) fits in the free stock, followed forward through the yields of the later steps to a good quantity. The suggestion is made only when that part is at least min_split_lot_qty (25) and satisfies min_batch_qty (R15), and when the rest is itself at least min_split_lot_qty (25) and satisfies min_batch_qty. The suggested plan splits the batch into two batches with the existing split function (8.7): part A starts now, part B starts when the receipt arrives (expected_date of the purchase order minus the material lead of 24.3). Both batches keep the due date of the source batch; part B pays its own setup (R22). Nothing changes until the planner presses **Accept**.

**Example (test data).** Roofing coil: 8,000 kg on hand, 8,633 kg needed, the purchase order is expected on 18-Dec. About 566 sheets can be started now (557 good after roll forming, 556 at the end); the remaining 44 good sheets follow after the receipt, so the line ends about 6 hours earlier instead of the whole lot waiting for 18-Dec.

## 25. Batch planning

### 25.1 Concept

A **Batch** is a delivery batch: a part of an order line with its own quantity, due date, operations, material, progress and despatch. An order of 1,000 pieces delivered in lots of 250 has four batches. Batches are planned, released, produced and despatched one by one. Smaller lots that move between steps inside one batch are not batches; they are the transfer quantities of Section 23.

### 25.2 Data

Order Line gets the fields delivery_mode (enum Single, Fixed batch size, Number of batches, Custom schedule; default Single), batch_size (decimal, optional) and batch_count (integer, optional). Batch (4.9) gets: batch_code (text, generated as <order no>-L<line>-B<batch no>, for example ORD-2026-0042-L1-B3), due_date (date, mandatory), status (enum Planned, Released, In progress, Completed, Partly despatched, Despatched, Cancelled) and planned_release_date (timestamp, set by the rope, 26.5). Rules: batch quantities add up to the line quantity; each batch is at least the item's min_batch_qty (unless it is the only batch); due dates never decrease with the batch number; the line's due_date always equals the latest batch due date.

### 25.3 Plan batches dialog

Opened by the button **Batches** on a line of the order form (10.2) and in the Lines and Jobs tab of the Order View (8.3.2). It is available in the statuses Draft and Confirmed. After Release only **Split batch** and **Merge batches** (8.7) are used, on batches that have not started; a split copies the due date of its source batch.

| Field | Rule |
| --- | --- |
| Mode (radio) | Single delivery, Fixed batch size, Number of batches, Custom schedule |
| Batch size | Shown for Fixed batch size. Above 0 and not below min_batch_qty. |
| Number of batches | Shown for Number of batches. Whole number from 1 to 100. Sizes are the line quantity divided by the number, rounded up to whole units for unit types nos and set; the last batch takes the remainder. |
| Days between deliveries | Whole number, zero or more, default 7. |
| Merge a small last batch into the previous one | Checkbox, default on. When the remainder is below min_batch_qty, it is added to the previous batch. |

Buttons: **Generate** (fills the preview table), **Add batch**, **Cancel**, **Save batches**. The **preview table** has the columns Batch no, Quantity (editable), Due date (editable) and a trash icon; a footer shows 'Total N of M' in red when N differs from the line quantity M. **Generate** sets due dates so that the last batch is due on the line's due date and each earlier batch is due the number of days between deliveries earlier than the next one. Save is refused with: 'Batch quantities must add up to <M>. Now <N>.', 'Batch <n> is smaller than the minimum batch <min>.', or 'Due dates cannot go backwards.'

**Examples.** Line quantity 1,000, due 10-Jan-2027, Fixed batch size 250, 7 days between: four batches of 250 due 20-Dec-2026, 27-Dec-2026, 03-Jan-2027 and 10-Jan-2027. Line quantity 1,050, size 250, min_batch_qty 100, merge on: 250, 250, 250 and 300 (the remainder of 50 is below 100 and joins the last batch).

### 25.4 How batches are scheduled (rules R22 and R23)

**R22 Campaign setup.** When an operation of step X for item I runs on a machine straight after another operation of the same step X for the same item I, with no other operation on that machine between them, its setup_applied_min is repeat_setup_min; otherwise it is setup_min. The scheduler may pull a later batch forward by up to campaign_window_days (default 3) to join a campaign, but only when no batch becomes late; the objective weight w_setup (default 10 per setup hour) rewards fewer setup minutes. On the constraint the weight is five times higher (26.4).

**Setup family (D32, D33).** On a machine group with setup_by_family (at launch only the powder coat group), the family test replaces the same-step-and-item test of R22: an operation pays setup_min when its setup_family differs from that of the operation before it on the same machine, and repeat_setup_min (use 0 for a waived changeover) when the family is the same. A step without a setup_family pays setup_min after any other step or item. Other machine groups have no family rules; any changeover time there stays inside setup_min. The campaign window is 3 days (campaign_window_days, D38): a later batch of the same family may be pulled forward by up to that many days to join a campaign, only when no batch becomes late.

**Example.** Powder coat, setup_min 30, repeat_setup_min 0. Lots in colours RAL 9005, RAL 9005, RAL 7035, RAL 7035, with RAL 7035 before them: setup 30, 0, 30, 0.

**R23 Batch independence.** Each batch is scheduled as its own set of operations. Rule R14 compares **batch** due dates, not line due dates. Among batches with the same priority and due date the engine keeps batch number order.

**Example.** Four batches of the same item on press brake PB-1 with setup 60 minutes and repeat setup 10 minutes, run back to back: setup minutes are 60, 10, 10, 10 = 90, against 240 if each batch paid the full setup.

### 25.5 Release of batches

When the order is released (8.6), every batch is created with status Planned. A batch whose planned release date (26.5) is on or before now plus release_lookahead_days (default 2) becomes Released at once. A daily job at 06:00 IST releases the other batches as their date arrives when the Setting auto_release_batches is true (default). The Batches tab has a button **Release batch** (enabled when the batch is Planned) with the confirm dialog 'Release batch <n> before its planned date <date>?'. Order status follows batch status: Released when any batch is Released; In production when any operation has started; Ready to despatch when a batch is Completed and nothing is despatched; Partly despatched; Despatched when every batch is Despatched.

### 25.6 Execution and despatch per batch

- The Operator screen (16.2) and job cards show the batch code. Progress, scrap, material issues (24.5) and costs are booked to the batch.

- The Record despatch dialog (10.6) has one row per batch: Batch, Due date, Quantity, Already despatched, Ready to despatch (good output of the batch's end steps, the smallest of them if there are several, minus already despatched), This despatch. A Despatch Line carries batch_id. The tab Due for despatch (10.5) lists batches.

- The Order View gets a tab **Batches** after Lines and Jobs, with the columns Batch, Quantity, Due date, Planned finish, Buffer zone (26.6), Status, Material status, Despatched quantity, Capital blocked today, and the row buttons **Release batch**, **Split batch**, **Merge batches** and **Open plan** (switches to the Plan tab filtered to that batch).

### 25.7 Metrics by batch

Order-to-despatch (13.2) is also computed for each batch (batch's last despatch date minus order confirmation date), and each order shows **First batch OTD** and **Last batch OTD**. On-time delivery (13.4) counts batches due in the period instead of lines. Capital blocked (13.3) is computed per batch: wherever 13.3 says line, read batch, and the order's value is the sum over its batches. The Lead time tab of Metrics (13.6) gets a sub-tab **Batches** with one row per batch.

### 25.8 Splitting an operation across machines of one group (R31, D34, D35)

An operation of a machine group with two or more Available machines may be run on several of them at once, each part making a share of the quantity (lot streaming). **R31 Split suggestion.** The application suggests a split for an operation that is not started, not frozen and not locked when all of these hold: (a) the group has at least two Available machines in the period; (b) every part has at least min_split_lot_qty units (Setting, default 25 for every product family; the Setting split_lot_by_family may override it for a family, and the item's min_batch_qty applies when it is larger); (c) the last part ends at least split_min_gain_min minutes (default 15, one snap) earlier than the whole operation would; (d) no batch becomes late and no batch moves from on time to At risk because of the split; (e) the crew capacity of R7 holds for every part. Each part pays the setup of its own machine (R22) and runs at that machine's speed_factor and OEE. The search tries 2 parts up to the number of available machines and takes the split with the earliest end; ties go to fewer parts.

**Nothing is split automatically.** The suggestion appears in the Planning Workspace (30.8) and in the Operation drawer as the chip 'Split suggested: ends N h earlier' with the buttons **Review split** and **Dismiss**. **Review split** opens a dialog with the table Part, Machine, Quantity (editable; whole units for nos and set), Start, End and Crew; a footer 'Total N of M' in red when the quantities do not add up to the operation quantity; buttons **Cancel** and **Accept split**. Accept creates the parts as linked operations (split_group_id, part_no 1 to n) in the scenario on screen, not locked. The planner may also split by hand with the same dialog (button **Split operation** in the Operation drawer) on any operation that meets (a), (b) and (e).

**Where suggestions are shown (D74).** A split that meets (a) to (e) is always available in the Operation drawer. The Planning Workspace list and its badge show it only when the batch of the operation is Late or At risk, or when the split ends at least split_show_gain_min minutes earlier (default 60); the other suggestions are not listed there. Splits by available material (24.8) are always shown, because they address a Short material.

The parts have the same predecessors and successors as the operation. A successor's available quantity is the sum of the output curves of the parts (23.2). Progress is booked per part. Load and metrics count each part as an operation; the Order View groups the parts under the operation and labels them 'Part 1 of 3'. The button **Merge parts** returns to one operation when no part has started.

## 26. Theory of Constraints scheduling (drum, buffer, rope)

### 26.1 How the five focusing steps are built in

| Step | In the software |
| --- | --- |
| Identify the constraint | Load table and constraint designation (26.2), Constraint and Buffers screen (26.8) |
| Exploit it | Drum schedule (26.4): the constraint is planned first, never starved, with few setups, throughput priority when overloaded, protected operators |
| Subordinate everything else | Upstream and downstream planning to the drum, buffers (26.3), rope release (26.5) |
| Elevate it | Extra time and alerts when overloaded (26.7) |
| Repeat | Nightly re-check; alert A19 when the constraint moves |

### 26.2 Load and constraint

A **resource** is a Machine Group or a Skill pool (all employees holding a skill). **Horizon** = planning_horizon_days from today.

- **Required minutes R** of a machine group: the remaining productive minutes (setup applied plus run, not waiting minutes) of every not-completed operation of the group that belongs to a Released order, or to a Confirmed order whose earliest allowed start is inside the horizon. For a skill pool: the same minutes multiplied by operators_needed of each operation.

- **Available minutes A** of a machine group: working minutes of its Available machines in the horizon (calendars, holidays, extra time and closed days from 26.7) minus downtime. For a skill pool: shift minutes of active employees with the skill minus leave.

- **Load ratio = R ÷ A.**

**OEE and the load ratio (D21).** Required minutes R are machine minutes after R6, so they are already stretched by OEE. Available minutes A are working minutes and are not multiplied by OEE. OEE is therefore applied once. The Load tab shows Effective hours = A × oee_pct ÷ 100 for information only. Committed Load rows (4.5) add to R.

**Constraint designation.** Mode **Auto**: the resource with the highest load ratio, provided it is at least constraint_load_threshold_pct (default 90); otherwise the plant has 'No constraint'. Mode **Pinned**: the resource chosen by a Planner or Admin stays the constraint until unpinned. Any other resource with a load ratio of at least near_constraint_load_pct (default 80) is **Near-constraint**. The check runs every night at 05:30 IST, after every Auto-plan all, and when the button **Re-check constraint** is pressed. A change of constraint raises alert A19.

**Worked example (one week).** Laser: 1 machine, A = 2,700, R = 2,500, load 92.6 percent. Press brake: 2 machines, A = 5,400, R = 4,000, load 74.1 percent. Welding: 2 machines, A = 5,400, R = 5,300, load 98.1 percent. The constraint is Welding; Laser is near-constraint although it is above 90 percent, because it is not the highest; Press brake is normal.

### 26.3 Buffers

Buffers are time, measured in working hours of the machine calendar involved.

| Buffer | Setting (default) | What it protects |
| --- | --- | --- |
| Constraint buffer | constraint_buffer_hours (16) | Work and material must reach a constraint operation at least this long before its planned start |
| Shipping buffer | shipping_buffer_hours (16) | A batch should leave the constraint at least this long before its due date |
| Assembly buffer | assembly_buffer_hours (8) | At a join step (R1e), a branch that does not pass through the constraint must be finished this long before the join starts, when the other branch does |
| Material lead | material_buffer_hours (4) | Material for steps that are not on the constraint (24.3) |

### 26.4 Drum-buffer-rope scheduling (used when the plant has a constraint)

The optimiser runs these passes in order, within optimiser_time_limit_sec. If the plant has no constraint (Pass 0), the standard optimiser of 15.1 is used with rules R1a to R1e. Frozen, locked, running and completed operations stay fixed as before (R9, R10).

| Pass | Name | What it does |
| --- | --- | --- |
| 0 | Identify | Computes loads and designates the constraint (26.2). |
| 1 | Drum | For every unlocked, not-frozen operation on the constraint group, computes its **earliest start** = the latest of: now rounded to the snap size; the batch's earliest allowed start (R11); the date its stage materials could be available ignoring other orders (24.4); and the time the upstream steps could be finished if started now with no queueing. Then sequences the constraint machines with CP-SAT, minimising weighted lateness (batch due date minus shipping buffer minus the minimum downstream time), setup hours (five times w_setup), idle hours on the constraint (w_constraint_idle, default 200 per hour) and, when the constraint is overloaded, the throughput priority of R24. The result is the **drum**. |
| 2 | Subordinate upstream | For each constraint operation in reverse drum order (the last position of the drum first, D41), plans its predecessor operations **backward**, finishing no later than constraint start minus constraint_buffer_hours (and by the link rules of 22.3), as late as capacity allows, to hold little work in progress. If a predecessor cannot be placed at or after now, it is placed at the earliest free slot, the constraint operation is marked 'Buffer penetrated by planning', and Pass 1 is repeated for that operation with the new earliest start (at most 3 repeats). |
| 3 | Subordinate downstream | Plans successors of each constraint operation **forward** as early as possible with finite capacity and the link rules. At join steps the branch that does not pass the constraint is timed with the assembly buffer. |
| 4 | Unconstrained orders | Orders that have no operation on the constraint are planned forward by rule R14. |
| 5 | Resources and checks | Assigns operators (constraint operations first, R21), checks material (24.4), computes buffer zones (26.6) and raises alerts. |

**R19 Constraint first.** No later pass moves a constraint operation, except the feedback described in Pass 2.

**R20 Subordination.** Upstream operations are planned backward from the constraint (as late as possible within the buffer); downstream, parallel and unconstrained operations are planned forward (as early as possible).

**R21 Constraint protection.** (a) Idle working time on a constraint machine is penalised (Pass 1). (b) Operators who hold the constraint's skill are assigned to constraint operations first, and to other operations only in time that no constraint operation planned in the horizon needs. (c) Setup minutes on the constraint carry five times the normal weight. (d) When the Setting constraint_runs_through_breaks is true (default false), the constraint machine's breaks count as working time; relief of operators is not modelled.

**R24 Throughput priority.** When the constraint's load ratio in the horizon is 100 percent or more, the Setting constraint_priority_rule (Due date, Throughput per constraint hour, Customer priority; default Due date) decides the order in Pass 1: by that rule first, then by R14. Under 100 percent the order is always by R14.

### 26.5 Rope: release control

R25 Rope. A batch's planned_release_date = the planned start of its earliest operation after the passes, minus release_lead_working_days (default 1, counted in working days of the calendar of that operation's machine; D37), and never before now. Before that date, the batch stays Planned: its material is not offered in the Issue queue (24.5) and its job card is not released to the floor (25.5). The order's Release button still creates all jobs and the schedule at once; the rope only controls when work goes to the floor. This stops early release, which fills the floor with work in progress and blocks capital (13.3). The same rule applies to suggested plans (R28): a suggestion never puts a batch on the floor before its planned release date.

**Placement outside the constraint path (D75).** For a batch whose operations are not on the constraint path, the planned start of its first operation is the latest start that still ends the batch by its due date minus the shipping buffer, found by planning backward from the due date, and never before the planned release date. Without this rule a forward plan starts every lot now and the rope has nothing to hold back (test T90).

### 26.6 Buffer management

**R26 Buffer zones.** For a constraint operation C of a batch, the **constraint buffer window** runs from C.start − constraint_buffer_hours to C.start, in working hours of C's machine calendar. The **constraint penetration** at time t is 0 when t is before the window or when all of C's predecessor operations are completed and C's material is issued; otherwise it is the working hours elapsed from the window start to t divided by constraint_buffer_hours, at most 1. The **shipping penetration** = clamp((predicted finish of the batch's last constraint operation − (batch due date 23:59 − shipping_buffer_hours)) ÷ shipping_buffer_hours, 0, 1), in working hours. A batch's **penetration** is the larger of its constraint and shipping penetrations. **Zone:** Green below buffer_yellow_pct (33), Yellow from 33 to below buffer_red_pct (67), Red from 67. The order's zone is its worst batch zone. A Red batch raises alert A17, and the order is At risk (rule R13 gains this condition).

**Examples.** With a 16-hour constraint buffer, when now is 6 working hours after the window start and a predecessor is still running, penetration is 6 ÷ 16 = 37.5 percent, Yellow. If the predicted finish at the constraint is 4 working hours after the start of the shipping window, shipping penetration is 4 ÷ 16 = 25 percent, Green; at 12 hours it is 75 percent, Red.

### 26.7 Elevate: extra time

A **Calendar Exception** has: machine_id or machine_group_id (exactly one), date, start_time, end_time, type (enum Extra time, Closed), reason (text 100). Extra time adds working minutes to the machine or to every machine of the group; Closed removes them. The dialog **Add extra time** (on the Constraint screen, in the Machine View header menu, and in the Calendars master) has the fields Machine or Machine group (mandatory, choose one), Date (not in the past), Start, End (after Start, at most 12 hours later), Reason, and the buttons **Cancel** and **Save**. After Save a toast says 'Extra time added: N hours. Re-plan to use it.' with a button **Re-plan constraint**, which runs Passes 1 to 5 for the constraint group. When the constraint's load ratio is 100 percent or more, the Load tab shows a red banner 'The constraint needs N more hours than it has in the next <d> days.' with the buttons **Add extra time** and **Move to alternate machine** (the dialog of 7.5, for operations whose group allows it).

### 26.8 Constraint and Buffers screen

Route /constraint, a new menu item after Schedule Board. A banner at the top reads, for example, 'Constraint: Welding (98%)', 'No constraint' or 'Pinned constraint: Press brake (74%)'. Buttons: **Re-check constraint**, **Pin as constraint** (dropdown of resources, then a confirm dialog), **Unpin** (visible when pinned), **Re-plan constraint** (Planner and Admin). Tabs:

| Tab | Contents |
| --- | --- |
| Load | Table of resources: Resource, Type (Machine group or Skill), Available hours, Required hours, Load %, a bar, Status chip (Constraint, Near-constraint, OK), Machines, Downtime hours. A bar chart of load %. Row buttons: **Add extra time**, **Open schedule** (Schedule Board filtered to that group). |
| Drum | The constraint operations in planned order: Seq, Machine, Start, End, Order, Batch, Item, Quantity, Setup applied (min), Buffer % with zone chip, Upstream status (Ready or 'Waiting for <step>'), Material status, Throughput per constraint hour (₹). A line above the table: 'Constraint idle in the next 3 days: N h' with the reasons of 26.9. Button **Export CSV**. |
| Buffers | Batches sorted by penetration, highest first: Order, Batch, Customer, Due date, Constraint penetration %, Shipping penetration %, Zone chip, Where the work is now (name of the first unfinished step and its machine), Reason (Material, Upstream late, No operator, Machine down), and the buttons **Open order** and **Expedite** (the dialog of 8.6). Counters at the top: Green, Yellow, Red; clicking a counter filters the table. |
| Release queue | Batches with status Planned, sorted by planned release date: Order, Batch, Planned release date, Material status, Standard material cost to be blocked (₹), and the buttons **Release batch** and **Release all due** (every batch whose date is today or earlier, after a confirm dialog 'Release N batches?'). |

### 26.9 Constraint measures (new tab Constraint in Metrics, 13.6)

| Measure | Formula |
| --- | --- |
| Throughput T of a batch | Despatched quantity × unit price − material cost of the despatched share (RM cost of the batch × despatched share). Needs a unit price; batches without prices are excluded. |
| Throughput per day | Sum of T of batches despatched in the period ÷ calendar days of the period |
| Inventory I | Average capital blocked (13.3) |
| Operating expense OE | Sum of conversion cost (labour and machine) booked in the period |
| Throughput less OE | T of the period − OE of the period |
| Throughput per constraint hour | T of a batch ÷ (constraint machine minutes of the batch ÷ 60) |
| Constraint utilisation | Productive run minutes ÷ available working minutes of the constraint group |
| Constraint idle minutes | Idle working minutes of constraint machines (not downtime), each given a reason: operation planned but material not issued = Waiting for material; predecessor quantity missing = Waiting for upstream; no operator assigned = No operator; planned but not started otherwise = Not started; nothing planned = No work planned |
| Buffer zone mix | Number of batches per zone, per day |

## 27. Schedule views: machine, department, operator, supervisor, day and shift

### 27.1 Department master

- **Department** (new master under Masters): code, name, division_id (nullable), supervisor_employee_id (FK Employee, nullable; the employee must have is_supervisor true). List columns: Code, Name, Division, Supervisor, Machines, Employees.

### 27.2 Controls

The Schedule Board (9) gets a **view switch** at the left of the filter bar: **Gantt**, **Day plan**, **Shift plan**. For Gantt and Day plan a dropdown **Group by** offers **Machine** (default), **Department**, **Operator**, **Supervisor**. Shift plan always groups by Department, then Machine. Filters, all available in every view: Division, Department, Supervisor, Machine Group, Customer, Order, Status, **Late only**, **Material short only**, **Constraint only** (shows only the constraint group's machines and operations). **Save view** stores the view switch, Group by, filters and range under a name (at most 10 per user); a dropdown **My views** loads one. Defaults by role: Planner opens Gantt by Machine; Supervisor opens Shift plan filtered to the supervisor's own department; Management opens Gantt by Department. The Machine View (7) remains the single-machine screen; every machine label in every view links to it.

### 27.3 Gantt grouped four ways

| Group by | Rows |
| --- | --- |
| Machine | One row per machine, grouped under Machine Groups, as in 9.1 |
| Department | A collapsible heading row per department with a **load strip** (for each day, booked minutes ÷ available minutes of its machines; green below 70 percent, amber 70 to 90, red above 90), and the department's machines as rows beneath it |
| Operator | One row per employee, grouped under departments; the background shows shift, leave and non-working time as in 12.1; blocks are the operations the employee is assigned to. Operations with no operator appear in a bottom row **No operator** |
| Supervisor | A heading row per supervisor ('<name>, <department>') with a team load strip (booked operator minutes ÷ available operator minutes per day), expanding to the supervisor's employees as operator rows. Employees without a supervisor appear under **No supervisor** |

Blocks, dragging, tooltips and colours are the same in every grouping (7.3). In the Operator and Supervisor groupings, dragging a block to another employee's row reassigns the operator, validated by R7 (messages of 7.5); the block does not change time. Clicking a row label opens: for a machine, the Machine View; for an employee, People, Roster, scrolled to that person; for a department or supervisor, it sets the Department or Supervisor filter.

### 27.4 Day plan

A table with one **row per resource** (by Group by) and one **column per day**, for 1, 3 or 7 days (buttons **1 Day**, **3 Days**, **7 Days**; the date box and **Today** as in 7.1). Each cell shows a **load bar** with the percentage (booked ÷ available minutes of that resource on that day; for a department the sum over its machines; for a supervisor the sum over the team's employees) and up to three lines 'start–end Order Batch Operation, target N'; a link '+N more' appears when there are more. Cell colour follows the load thresholds of 27.3. Clicking a cell opens the **Day drawer** (520 px, from the right): a table of every operation of that resource on that day with the columns Time, Order, Batch, Item, Operation, Machine, Operators, **Day target** (units made that day, see 27.5), Material and Status. Header buttons: **Export CSV** (one row per operation per day: date, shift, department, machine, operators, order, batch, item, operation, start, end, target quantity) and **Print** (A4 landscape).

### 27.5 Shift plan

Controls: Date (default today), Shift (dropdown of every shift_code used by the machine calendars, plus **All shifts**; default the shift in progress, or the next one), **Previous shift** and **Next shift** arrows, and the filters of 27.2.

**Summary tiles:** Machines in use, Operations, Planned run hours, Operators needed against operators available, Operations with Short material, Constraint operations.

**Body:** departments as headings and, under each, one **card per machine**. A card has the machine name and status, and a table of the operations that fall inside the shift window: Time in shift (start and end clipped to the shift), Order and Batch, Item, Operation, **Shift target**, Operators (names), Material (dot and text), Setup minutes applied, and a Notes column showing 'Constraint', 'Buffer red', or 'Waiting for <n> units from <step>'. A machine with no work shows 'No work planned' in grey. A machine in downtime shows the downtime reason.

**Shift target.** For an operation with output curve u(t) (23.2) and shift window [a, b]: target = u(min(b, end)) − u(max(a, start)), in whole units for countable items. Targets of all shifts of an operation add up to its output quantity: the last shift of the operation takes any rounding difference.

**Buttons:** **Print shift plan** (PDF, A4 portrait, one page per department, or one per supervisor when a supervisor filter is set; each page lists the cards, has a blank column 'Actual quantity' and a line for the supervisor's signature), **Email to supervisors** (confirm dialog listing the recipient supervisors and the shift; sends the PDF of each supervisor's department; supervisors without an email address are listed as 'No email'), **Export CSV**.

## 28. Index of consolidated items

Earlier drafts listed these items in a separate summary. They are now defined once, in the sections below.

| Item | Where it is defined |
| --- | --- |
| Tables and fields (including Department, routing, crew, pool, committed load, flags, proposals) | Sections 4.5 to 4.13 and 27.1 |
| Settings keys and defaults | Section 14.5 |
| API endpoints and exact shapes | Section 17.2 and Appendix F |
| Alerts A01 to A23 | Section 18.1 |
| Permissions | Section 16.1 |
| Menu and shortcuts | Sections 6.1 and 6.3 |
| Planning rules R1 to R32 | Section 5.4 |
| Decisions D1 to D75 | Sections 2.3 and 2.5 |

## 29. Tests and phases (index)

Acceptance tests T01 to T90 are in Section 20 and the build phases are in Section 21.

## 30. Planning Workspace and order flags

### 30.1 Purpose

The Planning Workspace is a dedicated window, route /planning, used only for planning. Everything a planner needs is in it, and the planner plans in it directly: division-wise, order-wise, or machine by machine. It adds order flags (BOM pending, Route pending, Material shortage, Hold with an end date) that appear everywhere an order appears. The menu item Planning comes right after Dashboard, and the keyboard shortcut G then P opens it.

### 30.2 Decisions (binding)

Decisions D14 to D20 are in the table of Section 2.3.

### 30.3 Order lifecycle

**Plan state** is a derived field of an order line, a batch and an order: **Not planned** (no operation has a machine and time), **Partly planned**, **Planned** (every operation that exists is scheduled), or **No operations** (the line is Route pending). It is shown as a chip in every list.

| Button or event | New behaviour |
| --- | --- |
| **Confirm** (8.6) | Validates header and lines. Sets confirmed_at (the order-to-despatch clock starts) and creates the planning documents of D14. A line with no routing or BOM may be confirmed only when it is flagged pending (30.4); otherwise the message is 'Line <n>: routing is not defined. Define it or mark it Route pending.' (or 'BOM' in place of 'routing'). |
| **Release** (8.6) | Opens a dialog listing every line with its plan state and flags. Checkbox **Release ready lines only** (default off): when off, Release is refused if any line is Route pending, BOM pending or not fully planned, with the message 'Line <n> is <not planned |
| **Hold** and **Resume** (8.6) | Replaced by 30.4.4. |
| Allowed moves of 5.1 | Add: Draft, Confirmed, Released and In production to On hold, and On hold back to the status it came from (status_before_hold). |

### 30.4 Order flags

#### 30.4.1 The four flags

| Flag | Level | Set | Cleared | Chip colour and text |
| --- | --- | --- | --- | --- |
| **BOM pending** | Line | **Auto** when a line has no valid BOM at save or Confirm; **manual** by Planner, Sales or Admin | Auto: when a valid BOM is saved for the line. Manual: by the **BOM received** button | Amber, 'BOM pending' |
| **Route pending** | Line | **Auto** when a line has no valid routing; **manual** as above | Auto: when a valid routing is saved. Manual: by the **Route received** button | Amber, 'Route pending' |
| **Material shortage** | Line, rolled up to the order | **Auto** when any requirement row of the line's batches is Short (24.4); **manual** by Planner or Purchase Executive for material that is not in the BOM | Auto: when no row is Short. Manual: by the **Clear material flag** button | Red, 'Material shortage' (with 'auto' or 'manual' in the tooltip) |
| **Hold** | Order | Manual only | By **Resume**, or automatically at the hold end date | Grey with a clock, 'On hold till 20-Dec-2026' or 'On hold (no end date)' |

An auto flag cannot be cleared by hand: its clear button is disabled with the tooltip 'Define the BOM to clear this.' (or routing, or 'Stock is short. Request purchase or wait for receipt.'). A manual flag may be set even when the BOM or routing exists (for example, a revised BOM is awaited).

#### 30.4.2 Where the flags appear

On every screen and list where an order, line, batch or operation appears: the Orders list, all three Planning Workspace windows, the Order View header and Lines tab, the Machine View queue and drawer, the Schedule Board (an icon on the block and a line in the tooltip), the Shift plan notes column, the Dashboard lists, the Release queue and the Buffers table. In a table, the **Flags** column shows the chips of the active flags (order-level chips summarise the lines, for example 'Route pending (2 lines)'). Each such row has a flag-icon button **Flags** and the same four actions in its three-dot menu.

#### 30.4.3 Flags popover

The **Flags** button opens a popover titled 'Flags: <order no>'. For each line it shows one row: 'Line <n> <item name>', then three cells: **BOM** (OK, or Pending auto, or Pending manual) with the button **Mark pending** or **BOM received**; **Route** with **Mark pending** or **Route received**; **Material** (OK, Short auto, or Marked manual) with **Mark shortage** or **Clear flag** and, for Short auto, a link **Request purchase**. At the bottom is a row for the order: **Put on hold...**, or, when held, the text 'On hold till <date>' with the buttons **Change hold date** and **Resume**. The Order View header shows the same four chips as toggle buttons: clicking a chip opens this popover for that order.

**Mark pending dialog** (BOM, Route and manual Material): Note (text 200, optional), Expected date (date, optional, not in the past), buttons **Cancel** and **Save**. Toast: 'BOM marked pending.', 'Route marked pending.', 'Material shortage marked.' Marking Route pending on a line that has unstarted operations asks 'N unstarted operations will be removed from the plan. Continue?' and, on Continue, unschedules and cancels them; they are recreated when **Route received** is pressed and the routing is valid. **BOM received** and **Route received** for a manual flag clear it at once (toast 'BOM received.' or 'Route received.') and, for Route, create the operations if they do not exist; for an auto flag the button opens the BOM or routing editor (22.4, 24.7) instead.

#### 30.4.4 Hold, Hold till, Resume, Change hold date

**Put on hold dialog** (from the popover, the order menu, the Order View header, or Bulk actions): Reason (dropdown, mandatory: Customer request, Payment pending, Drawing awaited, Material awaited, Other), Note (text 200; mandatory when the reason is Other), **Hold type** (radio: **Until I resume**, **Until a date**), **Hold until** (date and time boxes, shown for Until a date; mandatory then; must be after now and at most 365 days ahead; default tomorrow 08:00), checkbox **Keep planned slots** (default from the Setting hold_keeps_slots), buttons **Cancel** and **Put on hold**. Effects: status On hold; status_before_hold recorded; running operations may finish; operations not started are unscheduled and their machine time released unless Keep planned slots is ticked; the order is excluded from every proposal and from the optimiser; no batch is released while on hold. Toast: 'Order put on hold till <date>.' or 'Order put on hold.'

**Change hold date** opens the same dialog with the current values and a button **Save**. **Resume** shows a confirm dialog 'Resume order <no>?' with **Cancel** and **Resume**; it restores status_before_hold, and operations that were unscheduled appear again in Yet to plan with the chip 'Needs re-plan'.

**Automatic end.** A job runs every 15 minutes: every order with hold_until at or before now is resumed exactly as above, an Info alert A21 is raised and the order's hold history gets 'Ended automatically'. At 08:00 IST each day, orders whose hold ends the next day raise alert A22.

#### 30.4.5 What each flag blocks

| Flag | Planning | Release | Other |
| --- | --- | --- | --- |
| Route pending | The line cannot be planned (it has no operations); it shows in Yet to plan with the chip | Refused for that line (see 30.3) | Counted in Pending days (30.4.6) |
| BOM pending | The line can be planned; the Material column shows 'BOM pending' | Refused for that line (see 30.3) | Alert A23 after pending_alert_days |
| Material shortage | The line can be planned; planned start is shown against the expected receipt date | Allowed after a confirm dialog | Alert A03 as before |
| Hold | The order cannot be planned or released; it is excluded from suggestions | Refused: 'Order is on hold.' | Held orders are hidden from the available-orders lists unless the filter **Show held orders** is on |

#### 30.4.6 History and metrics

Every set and clear writes a row to the new table **Order Flag Event** (4.13). The Lead time table of Metrics (13.6) gets the columns **Hold days**, **BOM pending days** and **Route pending days** (the calendar days the order or any of its lines carried the flag between confirmation and last despatch; overlapping days of different lines count once per flag). Order-to-despatch (13.2) itself is unchanged, so waiting for design or for the customer stays visible in the total. The Order View History tab shows each flag event with its note, expected date and user.

#### 30.4.7 Alerts added (18.1)

The alerts A21 to A23 are in the table of Section 18.1.

### 30.5 Workspace layout

The screen has a **header**, a **body** of three resizable panes, and a **capacity strip** at the bottom.

**Header, left to right:**

| Control | Behaviour |
| --- | --- |
| **Mode switch** | Segmented control: **Division-wise**, **Order-wise**, **Machine by machine**. The last mode used is remembered per user; a new user starts in Division-wise. |
| **Scenario switcher** | As in 6.1. Default Live. |
| **Planning window** | Two date boxes **From** (default today) and **To** (default today plus proposal_horizon_days, 14), and the buttons **+7 d**, **+14 d**, **+28 d** which set To. Suggestions place operations only inside this window. |
| **Filter bar** | Section 30.7. |
| **Undo last save** | Visible for 30 minutes after a save, when none of the saved operations was changed since (30.11). |

**Body panes.**

| Pane | Content |
| --- | --- |
| Left (28 percent) | The three **pool tabs** and the order list of the selected pool (30.6). In Machine by machine mode this pane shows the **Machine queue** instead (30.8) and the pools become a filter. |
| Centre (50 percent) | The **plan canvas**. Its content depends on the mode: Division-wise (30.9), Order-wise (30.10), Machine by machine (30.8). |
| Right (22 percent, collapsible with a button) | The **detail panel** for the selected order, batch or operation: summary, lines and batches, routing steps with plan state, material by stage, buffer zone, **Flags** button (30.4.3), buttons **Open order**, **Open machine**, **Put on hold...**, and a short history. |

**Capacity strip.** Under the body, a horizontal strip of days across the planning window. For the machines or groups visible on the canvas it shows, per day, a bar of booked minutes against available minutes (green below 70 percent, amber 70 to 90, red above 90; the constraint group has a thicker outline). Clicking a day sets From to that day.

### 30.6 The three pools

The tabs show counts that follow the active filters: **In production (n)**, **Yet to plan (n)**, **Yet to confirm (n)**. Every list has a checkbox column, a header checkbox for the current page, the link **Select all N matching the filters**, a column chooser, sorting by any column header, and a **Flags** column (30.4.2).

| Pool | Orders in it | Columns (after the checkbox and Flags) | Row buttons |
| --- | --- | --- | --- |
| **In production** | Status Released, In production, Ready to despatch or Partly despatched. On hold orders are hidden unless the filter **Show held orders** is on. | Order no, Customer, Division, Priority, Due date (earliest batch), Days to due, Progress %, Operations left, Plan state (with the chip 'Needs re-plan' when an operation is unscheduled), Predicted finish, Health, Buffer zone | **Open plan** (selects the order on the canvas), **Re-plan order**, **Expedite**, **Flags**, **Put on hold...**, **Open order** |
| **Yet to plan** | Status Confirmed, and also Released or In production orders that have at least one unscheduled operation (chip 'Needs re-plan'). Default Plan state filter: Not planned, Partly planned and Needs re-plan; set it to Planned to see orders that are planned and waiting for Release. | Order no, Customer, Division, Priority, Order type, Confirmed on, Age (days since confirmed), Due date, Days to due, Lines, Total quantity, Plan state, Earliest possible finish, Material, Health | **Plan this order** (switches to Order-wise mode with the order selected), **Check earliest date**, **Release** (enabled when Planned), **Flags**, **Put on hold...**, **Open order** |
| **Yet to confirm** | Status Draft, and On hold orders whose status_before_hold is Draft when Show held orders is on. | Order no, Customer, Division, Priority, Order type, Order date, Customer PO, Due date, Lines, Value, Routing (OK or 'n lines not defined'), BOM (OK or 'n lines not defined'), Earliest possible finish | **Check earliest date** (the dialog of 10.2), **Confirm**, **Edit** (opens the order form), **Flags**, **Put on hold...** |

**Bulk actions** (a menu that appears when rows are selected). Yet to confirm: **Confirm selected** (runs Confirm for each; if some orders have lines without routing or BOM, a dialog says 'N orders have lines without a routing or BOM.' with the buttons **Cancel**, **Mark pending and confirm** and **Confirm complete orders only**), **Put on hold...** (one dialog for all), **Export**. Yet to plan: **Suggest plan for selected** (opens Order-wise mode with them selected and runs the suggestion), **Release selected** (the dialog of 30.3 for each; a result table lists Done or the reason), **Put on hold...**, **Resume**, **Export**. In production: **Re-plan selected**, **Put on hold...**, **Export**. A result dialog after each bulk action lists every order with 'Done' or its error text.

**Check earliest date** on a Yet to plan or Yet to confirm row runs the promise-date engine (15.2) for the order's lines and writes the result into the column Earliest possible finish ('10-Jan-2027, limited by Welding'); it is shown in grey with the time of the check.

### 30.7 Filters

The filter bar sits under the header. All filters can be combined; the counts of the pool tabs, the lists, the canvas and the capacity strip follow them.

| Filter | Type |
| --- | --- |
| Division, Customer, Priority, Order type (Regular, Custom) | Multi-select dropdowns with search |
| Item or product family | Multi-select with search |
| Due date, Order date, Confirmed date | Date ranges (two boxes) |
| Machine group, Machine, Department | Multi-select; keeps orders that have operations there |
| **Flags** | Multi-select: BOM pending, Route pending, Material shortage, On hold, **Hold ending within N days** (with a number box), No flags |
| Plan state | Multi-select: Not planned, Partly planned, Planned, No operations, Needs re-plan |
| Health, Buffer zone, Material status | Multi-select |
| **Constraint only** | Toggle: orders with operations on the constraint group |
| **Show held orders** | Toggle, default off |
| Search | Text box: order number, customer PO, item code or name, customer name, batch code |

**Quick chips** (one click each, combinable): Late, At risk, Due this week, Urgent, Material shortage, Route pending, BOM pending, Hold ending soon. **Clear all** removes every filter. **My filters** is a dropdown of saved presets (at most 10 per user): **Save current filters** asks for a name; choosing a preset applies it; each preset has a trash icon. Filter state is remembered per user per mode. A toggle **Dim others / Hide others** (default Dim) decides whether canvas blocks of orders that do not match are drawn faded or removed.

**Filters on every screen.** Every table in the application keeps the filter bar of 6.2. In addition, every screen that lists orders, batches or operations (Orders list, Schedule Board, Machine View queue, Materials Shortages, Buffers, Release queue, Drum) offers the filter set of this section through the same shared component, with the same chips, presets and Clear all.

### 30.8 Machine by machine

This is a guided flow: choose a machine, see every order that can be planned on it, get a suggested plan, adjust it, save it, and move to the next machine.

**Layout.** Left pane: the **Machine queue**. Centre: the **machine header**, then the **Available orders table** (upper half) and the **machine canvas** (lower half), separated by a draggable divider. Right pane: the detail panel.

**Machine queue.** A list of every Available machine, grouped by machine group. Each entry shows the machine name, a progress mark (**○** not planned, **●** saved in this session, **⏭** skipped, **–** no work available), the number of available operations in brackets, a load bar for the planning window, and a **Constraint** badge for the constraint group. Above the list: **Previous machine**, **Next machine**, **Skip machine** (marks ⏭ and opens the next one), **Reset progress** (confirm dialog 'Clear the saved and skipped marks?'), and a dropdown **Queue order**: Constraint first, then process order (default, decision D20); Process order only; A to Z; Most work waiting. Dragging an entry changes the order (the dropdown then shows Manual). Clicking an entry opens that machine. The progress marks are stored per user and scenario (table Planning Session, 4.13) and survive a page reload.

**Machine header.** Machine name, group, department, status chip, a **Constraint** badge, and cards: Load in window (booked ÷ available), Booked hours, Free hours, Next free slot, Available operations, Downtime hours in the window.

**Rule R27: an operation is available to plan on machine M** when all are true: (a) its machine group is the group of M; (b) it is Unscheduled, or, when the toggle **Include already planned (re-plan)** is on, it is Scheduled, not locked, not frozen (R9) and not started; (c) its order is Confirmed, Released or In production and is not On hold (unless Show held orders is on, in which case it is shown greyed and cannot be selected); (d) its line is not Route pending; (e) every predecessor operation is Scheduled or Completed, or, when the toggle **Include operations whose earlier steps are not planned** is on (default), it is shown with an estimated Ready from time; (f) it is not Cancelled; (g) it passes the filters of 30.7.

**Available orders table.** One row per operation. Columns: checkbox (all selected by default; rows of orders with the BOM pending flag are selectable but show a warning icon), **Seq** (filled after a suggestion), Order, Batch, Customer, Item, Operation (step code and name), Quantity in, **Minutes on this machine** (setup applied plus run, divided by the speed factor), **Ready from** (the later of now, the batch's earliest start, the link rules of 22.3 against planned or estimated predecessor times, and, when the toggle **Respect material** is on, the date the stage's material is covered), Due date, Slack (days: batch due date minus the earliest finish of the remaining steps if started at Ready from), Priority, Material (chip), Flags, **Why here** (the explanation of the suggestion), and Source (Unscheduled, or Planned for re-plan rows). Toggles above the table: **Include already planned (re-plan)**, **Include operations whose earlier steps are not planned**, **Respect material**, **Also suggest operators**, all remembered per user.

**Buttons in this mode.**

| Button | Enabled when | Behaviour |
| --- | --- | --- |
| **Suggest plan** | At least one row is selected | Starts a proposal job for the selected operations on this machine inside the planning window (30.11, R28). Shows 'Planning... N seconds' with **Cancel**. On completion the canvas shows **ghost blocks** (dashed outline, lighter fill), the table is sorted by Seq, **Why here** is filled and the **summary bar** appears: 'N operations, H hours, finishes <date time>, utilisation U percent, S setup minutes saved, L late, R red-zone'. |
| **Clear suggestion** | A proposal exists | Removes the ghost blocks and the Seq values. |
| **Save plan** | A proposal exists | Saves the proposal to the schedule (30.11). The saved operations are **not locked**. Toast: 'Saved N operations on <machine>. Not locked.' with an **Undo** link. The machine gets the mark ● and stays on screen. |
| **Save and next machine** | A proposal exists | Saves, then opens the next machine of the queue that is not skipped. A machine with no available operations is marked – and passed over with the toast 'No orders available on <machine>.' After the last machine a dialog says 'All machines reviewed.' with a summary table (Machine, Operations saved, Load %, Late) and the buttons **Close** and **Open Schedule Board**. |
| **Skip machine** | Always | Marks ⏭ and opens the next machine. |
| Checkbox **Lock saved operations** | Always | Default off. When on, the saved operations get locked true. |

**Adjusting a suggestion.** Ghost blocks can be dragged along the machine lane (validated as in 7.3, snapped to snap_minutes); rows can be dragged up or down in the table, and the times are then re-flowed in the new sequence without optimising (button **Re-flow** appears; it also runs automatically when a row is dropped); a row can be unticked to exclude it; the cell **Start no earlier than** of a row can be edited (date and time) and the plan re-flows. Every manual change marks the row 'manual' and refreshes the summary bar. The next machine's table always reflects what has been saved so far: operations whose predecessors were just planned now show an actual Ready from time.

**Rule R28: how the suggestion for one machine is made.** (1) Obstacles: operations already on the machine that are locked, running, frozen, or not in the selected set stay where they are; downtime and calendar exceptions are non-working time. (2) Earliest start of each selected operation = its Ready from (above), not before the start of the planning window. (3) The selected operations are sequenced by CP-SAT (time limit proposal_time_limit_sec, default 10; for more than 60 operations a priority-dispatch heuristic with local improvement is used) to minimise, in order of weight: lateness against the derived due time (batch due date minus the minimum remaining downstream minutes, minus the shipping buffer when the machine is on the constraint), then setup minutes (campaign setup, R22), then idle time inside working time on this machine (heavily weighted when the machine is in the constraint group, R21), then the finish time; priority order R14 and, on an overloaded constraint, R24 decide ties and the order of lateness. (4) Operators are suggested when the toggle is on (R7, R21). (5) Each placement gets a **Why here** text from these templates: 'Placed <n> of <N>: due <date>, earliest due among the available orders.', 'Follows <order> to save <m> min of setup.', 'Starts <date time>: waits for <step name> to finish.', 'Starts <date time>: waits for <material> to arrive.', 'Placed after <order> because it has a higher priority.' (6) The result lists operations that do not fit inside the planning window as 'Not placed: no capacity before <To date>'.

### 30.9 Division-wise planning

**Canvas.** A Gantt like the Schedule Board (27.3) limited to the machines used by the selected divisions, grouped by department and machine group, with existing blocks solid and proposed blocks ghosted. **Division** is chosen in the filter bar (multi-select, default all). The left pane shows the pools filtered to those divisions.

**Method** (radio above the canvas): **All at once** (default; runs the full scheduling procedure of 26.4 on the selected unplanned operations, so the constraint is planned first) or **Machine by machine** (runs the suggestion of R28 for each machine in queue order, feeding each result into the next).

**Buttons.** **Suggest plan for division** (acts on the checked orders in the list; default every order in the active pool that matches the filters), **Clear suggestion**, **Save plan** (saves every proposed operation, not locked; checkbox **Lock saved operations**, default off), **Save and release ready orders** (saves, then offers the Release dialog of 30.3 for orders that became Planned). A panel **Load by machine group** on the right of the canvas shows the load before and after the proposal (bars and numbers) and lists operations that were not placed. Blocks can be dragged exactly as in 7.3, and a block dragged onto another machine of its group moves there (7.5).

### 30.10 Order-wise planning

**Canvas.** The selected order or orders (checked rows) appear as one swimlane group per order line, one row per operation, as in the Order View Plan tab (8.3.1), with the machines' other work shown as faint grey bars when the toggle **Show other work** is on. Below the canvas a table lists the operations of the selected orders with the editable cells **Machine** (dropdown of the machines of the operation's group, with their load), **Start** (date and time), **Operators** (multi-select of eligible employees) and **Lock** (checkbox).

**Buttons.** **Suggest plan** (plans the selected orders only, forward from the later of now and the window start, around everything already planned, using the passes of 26.4 restricted to these operations; shows ghost blocks and the summary bar with predicted finish per line, the limiting factor, and any red-zone batches), **Plan backward from due date** (a checkbox next to it; when on, operations are placed as late as possible before the due date minus the shipping buffer, for orders with plenty of slack), **Clear suggestion**, **Save plan**, **Save and next order** (saves and selects the next checked order), **Release** (opens the dialog of 30.3 when the order is Planned). Editing a cell or dragging a block changes the proposal, which is validated at once by the rules of 7.5.

### 30.11 Proposals, saving and undo

A **Proposal** is created by Suggest plan and lives for proposal_expiry_minutes (D18). It contains one item per operation: operation_id, machine_id, planned_start, planned_end, operator_ids, why text and source (suggested or manual). It never changes the schedule, is visible only to its creator and does not affect the shop floor or other planners.

**Rule R29: save validation.** On **Save plan** the server re-checks every item against the current schedule: the hard rules R1a to R1e, R2, R3, R5, R9, R18; an item that fails is not saved and is listed. Soft rules R7 (operators) and R8/24.4 (material) produce warnings: a dialog 'N operations have warnings.' lists them with the buttons **Cancel** and **Save anyway** (alert A08 is raised for each forced item). An item whose operation was changed by someone else after the proposal was made is skipped and listed as 'Changed by <user> at <time>'. The result dialog (shown only when something was skipped) has the table Operation, Reason and the buttons **Close** and **Suggest again for the skipped**.

**Rule R30: what saving writes.** For each saved item: the Operation Schedule row of the chosen scenario gets machine and times, the Assignment rows are written, status becomes Scheduled, locked is false unless Lock was ticked, plan_source is suggested or manual, planned_by and planned_at are set, and an Audit Log row of type Schedule is written. The plan state of the lines and orders is recalculated, the R17 recalculation runs, and the orders move between the lists accordingly (a Planned order shows in Yet to plan with the chip Planned until it is released).

**Undo last save.** The button reverses the user's most recent save if none of its operations was changed afterwards (by anyone) and fewer than 30 minutes have passed: it restores the earlier schedule rows from the Audit Log. Otherwise it is hidden. After Undo the toast says 'Last save undone.'

### 30.12 Button catalogue of the Planning Workspace

Every control of the workspace in one table. Behaviour is defined in the section named in the last column; a control is disabled, never hidden, when its condition is not met, with a tooltip stating the condition.

| Control | Where | Enabled when | Defined in |
| --- | --- | --- | --- |
| Mode switch (Division-wise, Order-wise, Machine by machine) | Header | Always; changing mode with an unsaved proposal asks 'Discard the suggestion?' with **Keep editing** and **Discard** | 30.5 |
| Scenario switcher | Header | Always | 6.1, D19 |
| From, To, **+7 d**, **+14 d**, **+28 d** | Header | Always | 30.5 |
| **Undo last save** | Header | Within 30 minutes of a save and nothing changed since | 30.11 |
| Filter dropdowns, quick chips, **Clear all**, **My filters**, **Save current filters**, **Dim others / Hide others** | Filter bar | Always | 30.7 |
| Pool tabs **In production**, **Yet to plan**, **Yet to confirm** | Left pane | Always | 30.6 |
| Row checkbox, header checkbox, **Select all N matching the filters** | Pool lists | Always | 30.6 |
| **Bulk actions** menu | Pool lists | One or more rows selected; each item follows the role matrix | 30.6 |
| **Open plan**, **Plan this order**, **Re-plan order**, **Expedite**, **Open order**, **Edit** | Row buttons | Per pool and role | 30.6, 8.6 |
| **Check earliest date** | Row button | Order has at least one line | 30.6, 15.2 |
| **Confirm** | Row button, Yet to confirm | Status Draft; Planner, Sales, Admin | 30.3 |
| **Release** | Row button, Yet to plan; Order-wise canvas | Plan state Planned, or ready lines exist | 30.3 |
| **Flags** | Every row and the detail panel | Always (actions inside follow the role matrix) | 30.4.3 |
| **Mark pending**, **BOM received**, **Route received**, **Mark shortage**, **Clear flag**, **Request purchase** | Flags popover | Per flag state (30.4.1) | 30.4 |
| **Put on hold...**, **Change hold date**, **Resume** | Flags popover, row menus, bulk menu | Per status (30.4.4) | 30.4.4 |
| **Previous machine**, **Next machine**, **Skip machine**, **Reset progress**, **Queue order** | Machine queue | Machine by machine mode | 30.8 |
| Toggles **Include already planned (re-plan)**, **Include operations whose earlier steps are not planned**, **Respect material**, **Also suggest operators** | Available orders table | Always | 30.8 |
| **Suggest plan** | Machine by machine, Order-wise | At least one operation or order is selected | 30.8, 30.10 |
| **Suggest plan for division**, Method radio | Division-wise | At least one order is checked | 30.9 |
| **Plan backward from due date** (checkbox) | Order-wise | Always | 30.10 |
| **Clear suggestion** | All modes | A proposal exists | 30.8 |
| **Re-flow** | Machine by machine | A proposal exists and the sequence was changed by hand | 30.8 |
| **Save plan** | All modes | A proposal exists and has not expired | 30.11 |
| **Save and next machine**, **Save and next order**, **Save and release ready orders** | Per mode | A proposal exists | 30.8, 30.9, 30.10 |
| Checkbox **Lock saved operations** and cell **Lock** | Per mode | Always | 30.8, 30.10 |
| **Show other work** | Order-wise | Always | 30.10 |
| Day click on the capacity strip | Bottom strip | Always | 30.5 |
| **Open order**, **Open machine** | Detail panel | A selection exists | 30.5 |

### 30.13 Data model additions

The fields and tables of this section are in Sections 4.9, 4.13 and 14.4.

### 30.14 API and types

type FlagState = { bom_pending: null | { source: 'auto'|'manual'; note: string | null; expected_date: DateOnly | null; since: Ts };
  route_pending: null | { source: 'auto'|'manual'; note: string | null; expected_date: DateOnly | null; since: Ts };
  material_shortage: null | { source: 'auto'|'manual'; note: string | null; short_items: number };
  hold: null | { reason: string; note: string | null; hold_until: Ts | null; held_by: Ref; held_at: Ts } };
type PlanState = 'not_planned'|'partly_planned'|'planned'|'no_operations';
type PlanningOrderRow = OrderListItem & { flags: FlagState; plan_state: PlanState; needs_replan: boolean; age_days: number | null; progress_pct: number | null; operations_left: number | null;
  earliest_possible_finish: { finish: DateOnly; limiting: string | null; checked_at: Ts } | null; routing_ok: boolean; bom_ok: boolean; lines_not_defined: { routing: number; bom: number } };

// GET /planning/orders?pool=in_production|yet_to_plan|yet_to_confirm&<filters of 30.7>&show_held=true|false
res: Page<PlanningOrderRow> & { counts: { in_production: number; yet_to_plan: number; yet_to_confirm: number } }
// POST /planning/orders/bulk
req: { action: 'confirm'|'release'|'hold'|'resume'|'replan'|'check_earliest'; order_nos: string[]; params?: { hold?: HoldBody; release?: ReleaseBody; mark_pending_if_missing?: boolean; confirm_complete_only?: boolean } }
res: { results: { order_no: string; ok: boolean; message: string | null }[] }

// Orders and flags
type HoldBody = { reason: 'customer_request'|'payment_pending'|'drawing_awaited'|'material_awaited'|'other'; note?: string; hold_until?: Ts | null; keep_slots?: boolean };
type ReleaseBody = { release_ready_only?: boolean; plan_unplanned_first?: boolean; confirm_material_short?: boolean };
// POST /orders/{no}/confirm   req: { mark_pending_if_missing?: boolean }   res: Order
// POST /orders/{no}/release   req: ReleaseBody   res: { order: Order; released_lines: number[]; refused_lines: { line_no: number; reason: string }[]; plan?: PlanResult }
// POST /orders/{no}/hold      req: HoldBody       res: Order   (422 'hold_date': 'Hold until must be after now and within 365 days.'; 422 'reason_required' when reason is other and note is empty)
// PATCH /orders/{no}/hold     req: Partial<HoldBody>   res: Order      POST /orders/{no}/resume   req: {}   res: Order
// POST /order-lines/{id}/flags/bom-pending     req: { pending: boolean; note?: string; expected_date?: DateOnly }   res: { line_id: UUID; flags: FlagState }   (422 'auto_flag': 'Define the BOM to clear this.')
// POST /order-lines/{id}/flags/route-pending   req: same   res: same   (422 'auto_flag': 'Define the routing to clear this.')
// POST /order-lines/{id}/flags/material        req: { marked: boolean; note?: string; expected_date?: DateOnly }   res: same   (422 'auto_flag': 'Stock is short. Request purchase or wait for receipt.')
// GET /orders/{no}/flags   res: { lines: { line_id: UUID; line_no: number; item: Ref; flags: FlagState }[]; hold: FlagState['hold']; history: { flag: string; source: string; set_at: Ts; set_by: Ref; cleared_at: Ts | null; end_reason: string | null; note: string | null; expected_date: DateOnly | null }[] }

// Machine by machine
type MachineQueueItem = { machine: Ref; machine_group: Ref; department: Ref | null; is_constraint: boolean; available_ops: number; load_pct: number; mark: 'none'|'saved'|'skipped'|'no_work' };
// GET /planning/machines/queue?scenario&order=constraint_first|process|az|most_work   res: { order: string; machines: MachineQueueItem[] }
type AvailableOp = { operation_id: UUID; order_no: string; batch_code: string; customer: Ref; item: Ref; step_code: string; operation_name: string; input_qty: Qty; minutes_on_machine: number;
  ready_from: Ts; ready_from_estimated: boolean; due_date: DateOnly; slack_days: number | null; priority: Priority; material: MaterialStatus; flags: FlagState; source: 'unscheduled'|'planned'; held: boolean; version: number };
// GET /planning/machines/{machine_id}/available?scenario&from&to&include_planned=false&include_unplanned_predecessors=true&respect_material=true&<filters>
res: { machine: Machine; cards: { load_pct: number; booked_h: number; free_h: number; next_free_slot: Ts | null; available_ops: number; downtime_h: number }; rows: AvailableOp[]; existing: OperationView[] }
// GET and PUT /planning/session?scenario=<UUID>   res and req: { marks: { machine_id: UUID; mark: 'saved'|'skipped'|'none' }[] }      POST /planning/session/reset   req: { scenario_id: UUID }   res: 204

// Proposals
type ProposalItem = { operation_id: UUID; order_no: string; batch_code: string; machine: Ref; planned_start: Ts; planned_end: Ts; operators: Ref[]; why: string; source: 'suggested'|'manual'; included: boolean;
  warnings: { code: 'R7'|'R8'; message: string }[]; sequence: number; late: boolean; zone: Zone | null };
type Proposal = { id: UUID; status: 'running'|'ready'|'saved'|'expired'|'cancelled'; expires_at: Ts; items: ProposalItem[]; not_placed: { operation_id: UUID; reason: string }[];
  summary: { operations: number; hours: number; finish: Ts | null; utilisation_pct: number | null; setup_saved_min: number; late: number; red_zone: number };
  load_by_group?: { group: Ref; before_pct: number; after_pct: number }[] };
// POST /planning/proposals   res 202: { job_id: UUID }   (the finished job returns result.proposal_id)
req: { scenario_id: UUID; mode: 'machine'|'division'|'order'; machine_id?: UUID; operation_ids?: UUID[]; order_nos?: string[]; division_ids?: UUID[]; from: DateOnly; to: DateOnly;
  options: { suggest_operators: boolean; respect_material: boolean; include_planned: boolean; include_unplanned_predecessors: boolean; method?: 'all_at_once'|'machine_by_machine'; backward?: boolean } }
// GET /planning/proposals/{id}   res: Proposal
// PATCH /planning/proposals/{id}   req: { changes: { operation_id: UUID; included?: boolean; machine_id?: UUID; planned_start?: Ts; start_no_earlier_than?: Ts; operator_ids?: UUID[] }[]; resequence?: UUID[] /* operation ids in the new order */; reflow?: boolean }   res: Proposal
// POST /planning/proposals/{id}/save   req: { lock: boolean; accept_warnings: boolean; operation_ids?: UUID[] }
//   res: { save_id: UUID; saved: number; skipped: { operation_id: UUID; reason: string }[]; warnings: { operation_id: UUID; code: string; message: string }[] }
//   409 'warnings' (when accept_warnings is false and warnings exist; nothing saved)   410 'proposal_expired': 'This suggestion has expired. Suggest again.'
// POST /planning/saves/{save_id}/undo   req: {}   res: { restored: number }   (422 'undo_not_possible': 'This save can no longer be undone.')

The job result of F.8 gains an optional field proposal_id: UUID for jobs of kind proposal.

### 30.15 Settings, roles and menu

Settings are in Section 14.5, permissions in Section 16.1 and the menu in Section 6.1.

### 30.16 Acceptance tests

The tests T46 to T62 are in the table of Section 20.1.

### 30.17 Phase changes (21, 29.2)

The phases of this section are in the table of Section 21.

## 31. Scheduler engine

### 31.1 Purpose and scope

The engine turns routings, calendars, resources, material and rules R1 to R32 into a plan. It is one Python package (planner_engine) that the API calls from a worker process (Redis queue) and that the drag-and-drop validator calls through the same functions, so that each rule exists once (Section 5.4). This section fixes how the engine is built, tested and accepted. The prototype 06_planner_prototype.py is a rule tester and is not the production engine; its results on the test dataset are used as regression references (31.9). The separate design note for the engine was not available when this specification was written; this section follows decisions D21 to D44, Section 26 and the prototype (see 2.6, item 3).

### 31.2 Build order: tests first

Each stage below starts with its tests written and failing (the tests are listed in 20.1 and in Sections 20, 29 and 20.1). A stage is finished when its exit criterion is met.

| Stage | Content | Exit criterion |
| --- | --- | --- |
| 1 Calendar service | Working-time arithmetic per calendar: shifts, up to 3 breaks, shifts past midnight, holidays, downtime, extra time and closed days. Functions add_working_minutes, working_minutes_between, next_working_start. | Calendar tests, including T65 and T66, and property tests (adding then subtracting working minutes returns the start). |
| 2 Quantity, material and crew model | Quantity flow (24.2), requirement rows and R8, pool capacity per skill and shift (4.7), crew rows (22.9). | T33, T63 to T70 pass. |
| 3 Heuristic scheduler | Rules R1a to R1f, R2 to R7, R14, R22, R6 with OEE; forward scheduling; passes 0 to 5 of 26.4 (Pass 2 in reverse drum order); validator. | All rule tests pass; the test dataset reproduces the regression references of 31.9. |
| 4 Local search | Swap and insert moves on machine sequences within the time limit. | Objective R16 never worse than stage 3; same plan on repeat (31.5). |
| 5 CP-SAT stage | Pass 1 (drum) and single-machine groups first, then wider groups. | Gates G1 to G4 of 31.6 measured at the scale of D11; determinism and fallback tested (T82, T83). |
| 6 Suggestions | Split (R31), split by material (R32), machine-wise suggestion (R28), release lead on suggestions (R25). | T76 to T79 pass. |

### 31.3 Time model and arithmetic

Times are stored in UTC and calendars are evaluated in IST. The smallest unit is 1 minute (D4). The solver works on a **tick of 15 minutes** (D40): minutes sent to the solver are rounded up to the tick, and after solving the calendar service re-times every operation to the exact minute, never later than its tick time. The snap of the Gantt is 15 minutes and the planning horizon is 28 days (D6, D40).

**Machine minutes (R6).** machine_min = ceil((setup_applied_min + run_min_per_unit × input_qty) ÷ speed_factor ÷ (oee_pct ÷ 100)). Example: setup 20, run 100, speed factor 1.25, OEE 85 percent: (120 ÷ 1.25) ÷ 0.85 = 112.94, so 113 minutes. Waiting minutes are not stretched. OEE is applied once: the load ratio of 26.2 divides stretched required minutes by raw working minutes.

### 31.4 Resources in the model

A machine is a unary resource (R2). A skill in a shift is a cumulative resource whose capacity is the pool capacity of 4.7 (Pool mode) or the set of available people (Named mode). Each crew row of an operation uses its count over the whole block of the operation, including waiting minutes (D26). Committed Load rows reduce the free time of a group (4.5). Frozen, locked, running and completed operations are fixed (R9, R10).

### 31.5 Repeatable plans (D43)

The same input and the same engine version must give the same plan on the production server, which has the same CPU type as the test server. To make this true:

- The versions of Python and OR-Tools are pinned in a lock file and change only with a new engine version.

- The solver uses a fixed random seed (Setting solver_random_seed, default 1) and is limited by deterministic time, not by wall-clock time, when solver_deterministic is true (default). The number of solver workers is fixed in Settings (solver_workers, default 1 until the load tests of Phase 2 show a gain with a deterministic multi-worker mode).

- Every sort ends with stable keys (order number, batch number, step code, machine code). Code never iterates over unordered sets or dictionaries to make a decision.

- Every run writes a **Plan Run** record: engine_version, input_hash (of masters, orders, stock, calendars and settings used), seed, parameters, gate results and whether the fallback was used. A plan can be replayed from its Plan Run.

If the CPU type changes, plans repeat only for the same engine version and CPU type, and the Plan Run says so.

### 31.6 Gates and fallback (D44)

The CP-SAT stage must pass four gates on data at the scale of D11 (500 open jobs, 5,000 open operations, 40 machines):

| Gate | Requirement |
| --- | --- |
| G1 Time | The solver stage returns inside optimiser_time_limit_sec (default 30 seconds of deterministic time). |
| G2 Quality | The objective of R16 is not worse than that of the heuristic plan with local search. |
| G3 Feasibility | The validator reports no violation of R1 to R7 and R9, R10, R18. |
| G4 Stability | Planning again with no change in the input moves no operation. |

When a gate fails in a run, the engine publishes the **fallback plan**: the heuristic plan improved by local search for every group, with the solver used only for the constraint group (Pass 1) and for single-machine groups where it passes the gates. The Plan Run says 'Fallback used: G<n>' and the toast reads 'Plan made by the fast method.' The fallback is an accepted production mode (D44): if the solver cannot pass the gates in the tests of Phase 2, version 1 goes live on the fallback and the solver stage stays behind a Setting (solver_enabled).

### 31.7 Passes and their order

The passes of 26.4 stay, with these changes: Pass 2 takes the constraint operations in reverse drum order (D41); waiting minutes of overlapped steps carry the penalties of D42 in the objective R16; setup follows setup families on groups that use them (25.4); every crew row is checked against pool capacity (R7); and splits and material splits are produced only as suggestions after Pass 5 (25.8, 24.8). A suggestion never changes the plan on its own.

### 31.8 Performance targets at the scale of D11

| Operation | Target |
| --- | --- |
| Full plan by the heuristic with local search | 10 seconds or less |
| Full plan including the solver stage | optimiser_time_limit_sec (30 seconds) plus 5 seconds of set-up and write-back |
| Machine suggestion (R28) | proposal_time_limit_sec (10 seconds) |
| Validator for one drag and drop | 200 milliseconds or less |
| Recalculation of the Live schedule (R17) | 5 seconds or less |

### 31.9 Regression references from the test dataset

The dataset (05_Production_Planner_Test_Dataset.xlsx) has 5 products, 17 machines, shifts, stock, purchase orders and 8 order lines. The prototype run gave the references below. The production engine need not match the prototype to the minute, but must agree in the way stated. Batch-delivered products and products with parallel or overlapping steps come first, because they are the hardest to plan (D67).

| Reference | Expected agreement |
| --- | --- |
| Custom panel, 4 good pieces | The laser step starts 5 pieces, not 11 (T33, D31). |
| Last finish with OEE on and off | With OEE on the last order finishes later than with OEE off by about 4 working days (prototype: 24-Dec off, 28-Dec on); a difference of 3 to 5 days passes. |
| Cable tray join | Operation 20 ends 2 minutes after operation 10 with the SS_FF link; with OVERLAP the tail would be 48 minutes. |
| Powder coat lots in RAL 9005 | The 30-minute colour change is waived when the previous lot on PC-01 has the same colour. |
| Roofing coil | 8,000 kg on hand and 8,633 kg needed: the material split suggests about 566 sheets (about 557 good) now. |
| Pools | Headcount per skill and shift is never exceeded (LASER_OP 2 in shift A and 1 in shift B; HELPER 8 and 2). |
| Calendar | The plant holiday on 25-Dec and planned downtime are respected; no two operations overlap on a machine; PPGL starts only when its purchase order arrives. |

### 31.10 Solver model (CP-SAT)

The solver stage (31.2 stage 5) models the part of the plan that is not fixed. It is solved in three steps: the constraint group alone (Pass 1), then single-machine groups, then all groups, each step starting from the heuristic plan as a hint. Time is in ticks of 15 minutes (D40).

| Element | Definition |
| --- | --- |
| Data | Operations O that are not frozen, locked, running or completed (R9, R10). For each o: eligible machines M(o); duration d(o,m) in ticks = ceil(machine_min ÷ tick) from R6 for machine m; waiting ticks w(o) for overlapped steps; crew rows (skill k, count c); material-ready tick a(o) from R8; release tick r(o) from R25 and D75; batch b(o) with due tick due(b). Fixed operations and Committed Load rows enter as fixed intervals. |
| Variables | Start s(o) and end e(o) in absolute ticks of the horizon (D40). Presence literal x(o,m) per eligible machine. Optional interval I(o,m) = [s(o), e(o)) with presence x(o,m). Lateness L(b) ≥ 0 per batch. Idle and waiting ticks for the objective. |
| Assignment | For each o: exactly one x(o,m) is true. |
| Calendar mapping | For each machine m, a table W_m(t) gives the working ticks up to tick t (breaks, nights, holidays, downtime and calendar exceptions excluded). The model links start and end by W_m(e(o)) − W_m(s(o)) = d(o,m) when x(o,m) is true, using element constraints on W_m. s(o) and e(o) fall on working ticks. This lets an operation run across a break without a fixed duration in absolute time. |
| Machine capacity (R2) | NoOverlap over the intervals I(o,m) of each machine, together with the fixed intervals of frozen, locked and running operations and the Committed Load blocks (spread evenly over the working ticks of their period). |
| Links (R1a to R1f) | FS: s(succ) ≥ e(pred) + lag. SS: s(succ) ≥ s(pred) + lag. FF: e(succ) ≥ e(pred) + lag. OVERLAP: s(succ) ≥ s(pred) + T(pred, m) where T is the tick at which the output curve of 23.2 reaches the transfer quantity (a table per machine), and e(succ) ≥ e(pred) + tail. SS_FF: s(succ) ≥ s(pred) + T(pred, m) + lag and e(succ) ≥ e(pred) + ceil(ff_lag). Release in sets uses the same form with the set size as transfer quantity (23.9). Waiting ticks w(o) are part of the block of the successor (D26). |
| Crew (R7, D24, D25) | For each skill k a cumulative constraint over all intervals whose crew uses k, with demand c for the whole block including waiting ticks. Capacity changes by shift: the pool capacity (4.7) is applied by adding fixed demand intervals equal to the difference between the largest headcount and the headcount of each shift. |
| Material and release (R8, R25) | s(o) ≥ max(a(o), r(o)). No operation is placed before its material or before the planned release date. |
| Setup (R22, D32) | Groups with setup_by_family use a circuit per machine with transition times setup_min or repeat_setup_min by family. Other groups use the setup of the campaign that the heuristic fixed before the solve (D38); the solver does not re-order campaigns. |
| Objective (R16) | Minimise w_late × Σ L(b) in ticks, plus w_setup × setup ticks, plus w_constraint_idle × idle ticks on the constraint, plus w_wait_constraint and w_wait × waiting ticks (D42). Weights are the Settings keys of 14.5; the order of magnitude of the weights keeps lateness first. |
| Search | Fixed seed, deterministic time limit, fixed workers (31.5). The heuristic plan is given as a hint and as an upper bound on the objective (gate G2). |
| After the solve | Ticks are converted to minutes by the calendar service and every rule is checked by the validator (gate G3). A violation, a time-out or a worse objective makes the run use the fallback plan (31.6). |

**Size.** At the scale of D11 (5,000 open operations, 28 days = 2,688 ticks) the full model has about 5,000 operations, 15,000 optional intervals and one cumulative constraint per skill. If a step is too large for its time limit, the horizon of the step is cut to the frozen window plus the first 10 working days and the rest is taken from the heuristic plan.

## Appendix A. Cross-reference corrections

These corrections are binding and override the text where they differ.

- The section references to the Shift Calendar master (14.3) and to the Settings keys (14.5) were corrected in the text.

- The old rule R1, the old BOM and routing tables, and the old Confirm, Release and Hold behaviour were replaced in the text; Appendix E lists the replaced items.

- The Cost and Capital tab column list in 8.3.6 is replaced by the 'Binding column list' in 13.3.

- payment_terms_days (4.1) is stored for later receivable metrics and is not used by any calculation .

- Rule R8: an operation whose material is Short does not reserve any stock. Only Covered and Covered by incoming operations reduce the available quantity for later operations.

- The route names list, new and edit are reserved and are never used as order numbers.

- The **Ask** button (15.5) is a floating button at the bottom right of every screen, not an item in the top bar, and exists only from Phase 4.

- Order View Priority change by a Sales Coordinator takes effect at once; the recalculation of R17 follows.

## Appendix B. Seed data for testing

The seed script creates the following so that every test in Section 20 can run on a fresh install:

- Divisions SMC, TR, Silo; customers C-001 to C-010 (priority classes mixed A, B, C).

- Machine groups Laser cutting, Press brake, Roll forming, Welding, Powder coating; machines LC-1, PB-1, PB-2, RF-1, WD-1, WD-2, PC-1; calendars: Standard (Monday to Saturday, 08:00 to 16:00, break 12:00 to 12:30) and Two-shift (08:00 to 24:00 with breaks).

- Skills Laser, Bending, Roll forming, Welding, Powder coating; 20 employees with 1 to 3 skills each at levels 1 to 3.

- Raw materials GI sheet 2 mm, MS plate 8 mm, Coil 0.5 mm, Weld wire, Powder paint with stock balances and four open expected receipts.

- Finished items: one per division with a 3 to 5 step routing and a 2 to 4 line BOM (for example SMC panel set, Silo hopper ring, TR roofing sheet, TR ridge cap).

- Twenty orders in different statuses including 3 Late, 3 At risk, 2 Despatched with despatch records and issue postings (to allow the metrics tests), and 1 Draft.

**Seed additions for planning.** departments Fabrication, Press shop, Roofing line and Finishing, each with a supervisor; shift codes A and B on every calendar; one Custom order with the routing of case C in Section 22.7; one order of 1,000 units in four batches of 250; one overlap link in the End of each shift mode; a constraint at Welding (load above 90 percent).

**Seed additions for pools, crew and engine tests.** Operator mode Pool with headcounts LASER_OP 2 in shift A and 1 in shift B, BEND_OP 3, HELPER 8 in shift A and 2 in shift B; calendars 'A only' (Monday to Saturday) and 'A + B' (shift A Monday to Saturday; shift B Monday to Friday with three breaks, ending 00:30); oee_pct per machine as in the test dataset; the powder coat group with setup_by_family and the colours RAL 9005 and RAL 7035; the cable tray routing with an SS_FF link (transfer_qty 40, ff_lag_min 1.2) and a join released in sets of 20; min_split_lot_qty 25.

## Appendix C. Route index

| Route | Screen | Section |
| --- | --- | --- |
| / | Dashboard | 13.1 |
| /machines, /machines/<code> | Machine View | 7 |
| /orders, /orders/<order_no> | Order View | 8 |
| /orders/list | Orders list | 10.1 |
| /orders/new, /orders/<order_no>/edit | Order form | 10.2 |
| /schedule | Schedule Board | 9 |
| /materials | Materials (tabs Overview, Shortages, Issue queue, Purchase requests) | 11 |
| /people | People (tabs Roster, Skills, Leave, Load; Pool headcount in Pool mode) | 12 |
| /metrics | Metrics | 13.6 |
| /floor | Operator screen | 16.2 |
| /masters/<name> | Masters | 14.1 to 14.3 |
| /admin/users | Users and roles | 14.4 |
| /settings | Settings | 14.5 |
| /audit | Audit Log | 14.6 |

The routes also include /constraint (Constraint and Buffers, Section 26.8), /masters/departments and /masters/routing-templates; /schedule gains the view switch of Section 27.2.

## Appendix D. Definition of done for every screen

A screen is done only when: every control listed for it exists and behaves as written; every message uses the exact text in this document; every field validates as in Section 4; empty, loading and error states exist (6.2); the screen is hidden or read only for roles as in Section 16 and the API refuses forbidden calls; every change writes an Audit Log row; the screen is keyboard operable; the matching tests of Section 20 pass; and the product owner has accepted it on the Test environment.

## Appendix E. Change log (versions 1.1, 1.2 and 1.3)

**Replaced or changed by version 1.1**

| Earlier item | Replaced or changed by |
| --- | --- |
| 4.3 BOM line field needed_at_op_seq | step_code and the other fields of 24.1 |
| 4.4 Routing operation, fields overlap_pct and transfer_min, planned minutes formula | Routing step and link (22.2); planned minutes in 22.6 |
| 4.5 Machine, 4.6 Shift, 4.7 Employee | New fields of 27.1 |
| 4.9 Batch and Operation; 4.10 Material Requirement; 4.11 Despatch Line | New fields of 4.13 |
| 5.1 Order status | Batch-based mapping in 25.5 |
| 5.4 rules R1, R8, R12, R13, R14, R16, R17 | 5.4 |
| 7.3 and 7.4 Machine View queue and drawer | Add the columns Batch and Buffer % and the drawer tab Links (22.8) |
| 8.3.1 Plan tab arrows | Link styles of 22.8 |
| 8.3.2 and 8.7 | Add the tab Batches (25.6); Split and Merge stay for released batches |
| 9.1 layout | Rows depend on Group by (27.3); views Day plan and Shift plan (27.4, 27.5) |
| 10.2 Order form | Order type, Routing and BOM columns (22.1), Batches button (25.3) |
| 10.6 Record despatch | Rows per batch (25.6) |
| 11.1 to 11.4 Materials | 24.3 to 24.6 |
| 13.2, 13.3, 13.4 | Batch-based (25.7); utilisation and OEE exclude waiting minutes (23.3) |
| 13.6 Metrics tabs | Add Constraint (26.9) and the Batches sub-tab (25.7) |
| 14.2 Routing and BOM editors | 22.4 and 24.7 |
| 15.1 Schedule optimiser | 26.4 when a constraint exists; 15.1 otherwise, with R1a to R1e in place of R1 |
| 16.2 Operator screen | Start gating and Update quantity (23.5); batch code on cards |
| Sections 17, 18, 19, 20, 21 | 17.2, 18.1, 16.1, 20.1, 21 |

**Reference corrections for Sections 22 to 29.** The Appendix A corrections of version 1.0 stay in force.

**Replaced or changed by version 1.2**

| Earlier item | Replaced or changed by |
| --- | --- |
| 5.1 Allowed moves | Adds Draft, Confirmed, Released and In production to On hold and back (30.3) |
| 8.6 buttons Confirm, Release, Hold, Resume | 30.3 and 30.4.4; Release means release to the floor; Confirm creates the planning documents |
| 10.2 Confirm validation and the Save and confirm button | Lines without routing or BOM may be confirmed when flagged pending (30.3) |
| 4.9 Order, Order Line, Operation | New fields of 4.13 |
| 6.1 Left menu and 6.3 shortcuts | Item **Planning** and shortcut G then P (14.5) |
| 14.5 Settings | Keys of 14.5 |
| 17.2, 17.2, F.4 order transition bodies | 30.14 (confirm, release and hold bodies; new planning and flag endpoints) |
| 18.1 and 18.1 Alerts | A21, A22 and A23 (30.4.7) |
| 20, 20.1 Acceptance tests | T46 to T62 (20.1) |
| 21, 21 Phases | 21 |
| Appendix C Routes | /planning |
| 13.6 Lead time table | Columns Hold days, BOM pending days, Route pending days (30.4.6) |

**Replaced or changed by version 1.3**

| Earlier item | Replaced or changed by |
| --- | --- |
| 2.2, D1, D2, D5, D8; new 2.5 and 2.6 | Excel import first and hosting on the ERP server; up to 3 breaks per shift; Operator screen in 3 languages; decisions D21 to D75; open items |
| 4.5 Machine, Machine Group | Fields oee_pct, info_skill_id, setup_by_family; table Committed Load |
| 4.6 Shift Calendar | Shift Break rows (up to 3); shifts that end after midnight |
| 4.7 Employee, Skill, Leave; 4.10 Assignment | Operator model Pool or Named; tables Skill Pool Headcount and Pool Adjustment; Assignment by skill, role and headcount |
| 4.9 Operation skill_id and operators_needed | Step crew (22.9) |
| 5.4 R6, R7 | OEE in machine minutes; crew, pool capacity, whole-block booking and same-operator rule |
| 5.4 R1, 22.3 | R1f and link type SS_FF |
| 5.4 R16, R22, R25; 14.5 release_lead_hours | Waiting penalties; setup family; release lead of one working day and the key release_lead_working_days |
| New rules | R31 split suggestion; R32 split by material |
| 22.2, 22.4, 22.7, 22.8 | setup_family, ff_lag_min, release_set_qty, crew popover, validations V12 to V15, cases D and E, link drawing |
| 23 | New 23.6 to 23.9: SS_FF, operators during waiting, chained overlaps, join in sets |
| 24.2; 25.4; 26.2; 26.4 | Rounding confirmed; setup family and campaign window; OEE and load ratio; Pass 2 in reverse drum order |
| 12; 13.5; 14.5; 16.2; 17.6; 19; 21 | Pool headcount tab; planning OEE; despatch prep calendar; Operator language; ownership once linked; density, languages, hosting, repeatable plans; phase note |
| Appendix E and Appendix G | Combined into this appendix; Appendix G removed |
| New Section 31; Appendix F.17 | Scheduler engine; crew, split, pool and engine shapes |
| Sections 28, 29, 30.2, 30.13, 30.15 to 30.17 and 32; version notes in Sections 4 to 21 | Consolidation of 20 December 2026: tables merged into 2.3, 4.13, 14.5, 16.1, 17.2, 18.1, 20 and 21; notes folded into the main text; Sections 28 and 29 became indexes; Section 32 removed; decisions D70 to D73; decisions D74 and D75 (split suggestions shown only when late, at risk or gaining an hour; backward placement outside the constraint path); tests T89 and T90 |
| New 6.4, 17.7, 20.3, 31.10; test T03; D60 | Visual design rules, data migration and go-live plan, test automation (08_planner_tests.py) and solver model; T03 corrected to Tuesday 10:00; wireframes drafted (09_Wireframes.html); split by material always shown (25.8) |

## Appendix F. API request and response schemas

This appendix gives the exact shape of every request and response of Sections 17.2 and 17.2. Types are written in TypeScript notation. A field ending in ? may be left out; | null means the key is present with the value null. Unless stated, a successful request returns HTTP 200 (create returns 201, background work returns 202 with {job_id}), a failed request returns the ApiError of F.1 with the status of F.16, and every PATCH, PUT and DELETE of an editable row needs the header If-Match: <version>. Errors name the exact message of the section that defines the rule.

### F.1 Shared types

type UUID = string;          // lower-case UUID v4
type Money = number;         // integer paise
type Qty = string;           // decimal string, up to 3 decimals, for example '250.000'
type Ts = string;            // ISO 8601 with offset, for example '2026-12-11T08:00:00+05:30'
type DateOnly = string;      // 'YYYY-MM-DD' (IST calendar date)
type Ref = { id: UUID; code: string; name: string };
type Page<T> = { items: T[]; total: number };
type Std = { id: UUID; version: number; is_active: boolean; created_at: Ts; created_by: UUID; updated_at: Ts; updated_by: UUID };
type ApiError = { error: { code: string; message: string; field?: string; soft?: boolean; details?: Record<string, unknown> } };
type Role = 'admin'|'planner'|'supervisor'|'operator'|'store'|'purchase'|'sales'|'finance'|'management';
type Uom = 'kg'|'nos'|'m'|'sqm'|'set'|'ltr';
type Health = 'on_track'|'at_risk'|'late';
type Zone = 'green'|'yellow'|'red';
type Priority = 'urgent'|'high'|'normal'|'low';
type OrderStatus = 'draft'|'confirmed'|'released'|'in_production'|'ready_to_despatch'|'partly_despatched'|'despatched'|'closed'|'on_hold'|'cancelled';
type BatchStatus = 'planned'|'released'|'in_progress'|'completed'|'partly_despatched'|'despatched'|'cancelled';
type OpStatus = 'unscheduled'|'scheduled'|'ready'|'running'|'paused'|'completed'|'cancelled';
type MaterialStatus = 'covered'|'covered_by_incoming'|'short'|'issued'|'from_step';

List endpoints accept page, page_size (25, 50 or 100) and sort (field or -field) and return Page<T>. Every list endpoint also accepts format=csv and then streams text/csv with a Content-Disposition: attachment header.

### F.2 Authentication

// POST /auth/login
req:  { email: string; password: string }
res:  { access_token: string; refresh_token: string; expires_in: number /* seconds */; user: Me }
// 401 'Email or password is wrong.'   423 'Too many attempts. Try again in 15 minutes.'

// POST /auth/refresh      req: { refresh_token: string }   res: { access_token: string; expires_in: number }
// POST /auth/logout       res: 204 no body
// GET  /me
type Me = { id: UUID; name: string; email: string; role: Role; division_scope: UUID[] /* empty means all */; employee_id: UUID | null };

### F.3 Masters

Every master has GET /<master> (filters q, is_active), POST /<master> (201), GET /<master>/{id}, PATCH /<master>/{id} (partial body, If-Match), POST /<master>/{id}/deactivate and /reactivate (return the row; deactivation of a row in use returns 422 in_use with the message of Section 14.1), and imports.

type Customer = Std & { code: string; name: string; city: string | null; priority_class: 'A'|'B'|'C'; payment_terms_days: number };
type Item = Std & { code: string; name: string; item_type: 'FG'|'SFG'|'RM'; division: Ref | null; product_family: string | null; uom: Uom; std_cost_paise: Money; lead_time_buffer_min: number; min_batch_qty: Qty | null; has_routing: boolean; has_bom: boolean };
type MachineGroup = Std & { code: string; name: string; division: Ref | null };
type Machine = Std & { code: string; name: string; machine_group: Ref; department: Ref; calendar: Ref; speed_factor: string; hourly_cost_paise: Money; status: 'available'|'under_maintenance'|'retired'; location: string | null };
type Department = Std & { code: string; name: string; division: Ref | null; supervisor: Ref | null; machines: number; employees: number };
type Skill = Std & { code: string; name: string };
type Employee = Std & { code: string; name: string; division: Ref | null; department: Ref | null; calendar: Ref; hourly_cost_paise: Money; phone: string | null; status: 'active'|'inactive'; is_supervisor: boolean; supervisor: Ref | null; skills: { skill: Ref; level: 1|2|3 }[] };
type Calendar = Std & { code: string; name: string; shifts: { weekday: 0|1|2|3|4|5|6; shift_code: string; start_time: string; end_time: string; break_start: string | null; break_end: string | null }[]; holidays: { date: DateOnly; name: string }[]; working_hours_per_week: number };
type StockBalance = Std & { item: Ref; store: string; on_hand_qty: Qty; as_of: Ts; avg_cost_paise: Money };
type ExpectedReceipt = Std & { item: Ref; po_no: string; supplier: string; qty: Qty; expected_date: DateOnly; status: 'open'|'received'|'cancelled' };

Create and update bodies contain the same fields without id, version, audit fields and derived fields, with Refs replaced by ids (for example machine_group_id).

// POST /<master>/import/check   multipart/form-data, field 'file' (.xlsx or .csv, at most 5 MB)
res: { upload_id: UUID; rows_total: number; rows_ok: number; rows: { row: number; status: 'ok'|'error'; message?: string }[] }
// POST /<master>/import/commit  req: { upload_id: UUID }  (valid rows only)
res: { created: number; updated: number; rejected: number; error_file_url: string | null }

### F.4 Orders

type Batch = { id: UUID; batch_code: string; batch_no: number; qty: Qty; due_date: DateOnly; status: BatchStatus;
  planned_release_date: Ts | null; planned_finish: Ts | null; buffer_pct: number | null; zone: Zone | null;
  despatched_qty: Qty; ready_qty: Qty; material_status: MaterialStatus; capital_blocked_paise: Money };
type OrderLine = { id: UUID; line_no: number; item: Ref & { uom: Uom }; qty: Qty; due_date: DateOnly; unit_price_paise: Money | null;
  status: string; delivery_mode: 'single'|'fixed_size'|'number_of_batches'|'custom';
  routing: { kind: 'standard'|'custom'|'none'; steps: number }; bom: { kind: 'standard'|'custom'|'none'; lines: number };
  job: { id: UUID; job_no: string; status: string } | null; batches: Batch[]; health: Health };
type OrderListItem = { id: UUID; order_no: string; customer: Ref; customer_po_no: string | null; division: Ref; order_type: 'regular'|'custom';
  order_date: DateOnly; confirmed_at: Ts | null; due_date: DateOnly; predicted_finish: Ts | null; days_to_due: number;
  lines_count: number; value_paise: Money | null; priority: Priority; status: OrderStatus; health: Health; buffer_zone: Zone | null; version: number };
type Order = OrderListItem & { advance_received_paise: Money; remarks: string | null; lines: OrderLine[];
  summary: { order_to_despatch_days: number; progress_pct: number; capital_blocked_paise: Money | null; stages: { confirmed: DateOnly | null; released: DateOnly | null; first_start: DateOnly | null; last_end: DateOnly | null; despatched: DateOnly | null } } };

// GET /orders   filters: status[], health, division, customer, priority, order_type, buffer_zone, order_date_from/to, due_from/to, q   res: Page<OrderListItem>
// POST /orders  req:
type OrderInput = { customer_id: UUID; customer_po_no?: string; order_date: DateOnly; division_id: UUID; order_type: 'regular'|'custom'; priority: Priority;
  advance_received_paise?: Money; remarks?: string;
  lines: { item_id: UUID; qty: Qty; due_date: DateOnly; unit_price_paise?: Money; delivery_mode?: string; batches?: { qty: Qty; due_date: DateOnly }[] }[] };
// res 201: Order (status 'draft', order_no assigned)
// GET /orders/{order_no}   res: Order      PATCH /orders/{order_no}   req: Partial<OrderInput> restricted by status (Section 10.2)   res: Order

Order transitions all return the updated Order unless stated. Errors use the messages of Section 8.6.

| Request | Body | Response |
| --- | --- | --- |
| POST /orders/{no}/confirm | {} | Order |
| POST /orders/{no}/release | {} | { order: Order; plan: PlanResult } |
| POST /orders/{no}/hold | { reason: string } (5 characters or more) | Order |
| POST /orders/{no}/resume | {} | Order |
| POST /orders/{no}/expedite | { reason: string } | { order: Order; impact: ImpactRow[] } |
| POST /orders/{no}/replan | {} | 202 { job_id: UUID } |
| POST /orders/{no}/cancel | { reason: string } | Order |
| POST /orders/{no}/close | {} | Order |

type ImpactRow = { order_no: string; operation_name: string; old_start: Ts; new_start: Ts; change_hours: number };

// POST /promise-date
req: { item_id: UUID; qty: Qty; order_type?: 'regular'|'custom'; routing?: RoutingInput; bom?: BomInput }
res: { earliest_finish: Ts; earliest_despatch: DateOnly; limiting_factor: 'machine_group'|'material'|'operators'|'none'; limiting_name: string | null }

Order View tabs: GET /orders/{no}/plan returns { now: Ts; lines: { line_id: UUID; operations: OperationView[]; links: OperationLinkView[] }[] }; /materials returns { rows: RequirementRow[]; totals: { required_value_paise: Money; issued_value_paise: Money } }; /people returns { rows: { operation: OperationView; assigned: Ref[]; skill: Ref; level: number; complete: boolean; short_by: number }[]; labour_hours: number; labour_cost_paise: Money }; /progress returns Page<ProgressRow>; /capital returns the CapitalSeries of F.9; /despatches returns Despatch[]; /history returns Page<AuditRow>.

type RequirementRow = { id: UUID; item: Ref; uom: Uom; line_no: number; batch_code: string; step_code: string; required: Qty; allocated: Qty; issued: Qty; short: Qty; needed_by: Ts; status: MaterialStatus; expected_receipt: DateOnly | null };
type ProgressRow = { at: Ts; operation_id: UUID; operation_name: string; event: 'started'|'paused'|'resumed'|'completed'|'quantity_update'; employee: Ref | null; qty_done: Qty | null; qty_scrap: Qty | null; note: string | null };

### F.5 Routing, BOM and batches of a line

type RoutingStepInput = { step_code: string; seq: number; name: string; machine_group_id: UUID; setup_min: number; repeat_setup_min: number;
  run_min_per_unit: string; skill_id: UUID; min_skill_level: 1|2|3; operators_needed: number; yield_pct: string; output_item_id?: UUID | null };
type RoutingLinkInput = { predecessor_step: string; successor_step: string; link_type: 'FS'|'SS'|'FF'|'OVERLAP'; lag_min: number; lag_basis: 'working'|'elapsed';
  transfer_mode?: 'after_units'|'after_percent'|'end_of_shift'; transfer_qty?: Qty; transfer_pct?: number; qty_ratio: string };
type RoutingInput = { steps: RoutingStepInput[]; links: RoutingLinkInput[] };
type RoutingMessage = { code: 'V1'|'V2'|'V3'|'V4'|'V5'|'V6'|'V7'|'V8'|'V9'|'V10'|'V11'; message: string; step_code?: string };

// GET /order-lines/{id}/routing   res: RoutingInput & { owner_type: 'item'|'order_line'|'template'; version: number }
// PUT /order-lines/{id}/routing   req: RoutingInput (+ If-Match)  res: same as GET   422 'routing_invalid' with details.messages: RoutingMessage[]
// POST /routings/validate         req: RoutingInput   res: { valid: boolean; messages: RoutingMessage[]; total_standard_minutes_per_unit: string; longest_chain: number }
// Item routings use GET and PUT /items/{id}/routing with the same shapes. Templates: GET and POST /routing-templates, GET and PATCH /routing-templates/{id}, body { code: string; name: string } & RoutingInput.

type BomLineInput = { step_code: string; material_item_id: UUID; qty_per_unit: string; scrap_pct: string; supply: 'stock'|'earlier_step'; from_step_code?: string; issue_timing: 'step_start'|'daily_lots' };
type BomInput = { lines: BomLineInput[] };
// GET and PUT /order-lines/{id}/bom and /items/{id}/bom   res: BomInput & { version: number; std_cost_per_unit_paise: Money; messages: { message: string; severity: 'error'|'info' }[] }

// POST /order-lines/{id}/batches/preview
req: { mode: 'single'|'fixed_size'|'number_of_batches'|'custom'; batch_size?: Qty; batch_count?: number; days_between: number; merge_small_last: boolean }
res: { batches: { batch_no: number; qty: Qty; due_date: DateOnly }[] }
// PUT /order-lines/{id}/batches   req: { batches: { batch_no: number; qty: Qty; due_date: DateOnly }[] }   res: Batch[]
// 422 'batch_sum': 'Batch quantities must add up to <M>. Now <N>.'   'batch_min': 'Batch <n> is smaller than the minimum batch <min>.'   'batch_dates': 'Due dates cannot go backwards.'
// POST /jobs/{id}/split   req: { batch_id: UUID; split_qty: Qty }   res: { batches: Batch[] }
// POST /jobs/{id}/merge   req: { batch_ids: [UUID, UUID] }          res: { batches: Batch[] }
// POST /batches/{id}/release   req: {}   res: Batch

### F.6 Operations

type MaterialLineView = { item: Ref; uom: Uom; required: Qty; available: Qty; short: Qty; needed_by: Ts; status: MaterialStatus; expected_receipt: DateOnly | null };
type OperationView = { id: UUID; version: number; order_id: UUID; order_no: string; customer: Ref; job_no: string; batch_id: UUID; batch_code: string; item: Ref;
  step_code: string; name: string; machine_group: Ref; machine: Ref | null; department: Ref | null;
  input_qty: Qty; output_qty: Qty; qty_done: Qty; qty_scrap: Qty;
  planned_start: Ts | null; planned_end: Ts | null; planned_minutes: number; setup_applied_min: number; waiting_min: number;
  actual_start: Ts | null; actual_end: Ts | null; status: OpStatus; locked: boolean; frozen: boolean; is_constraint: boolean;
  due_date: DateOnly; slack_hours: number | null; late: boolean; health: Health;
  operators_needed: number; operators: { employee: Ref; level: number }[];
  material: { status: MaterialStatus; lines: MaterialLineView[] }; buffer: { pct: number | null; zone: Zone | null } };
type OperationLinkView = { id: UUID; predecessor_id: UUID; successor_id: UUID; link_type: 'FS'|'SS'|'FF'|'OVERLAP'; lag_min: number; lag_basis: 'working'|'elapsed';
  transfer_mode: 'after_units'|'after_percent'|'end_of_shift' | null; transfer_qty: Qty | null; transfer_pct: number | null; qty_ratio: string; available_units: Qty | null };

// PATCH /operations/{id}/schedule
req: { scenario_id: UUID; machine_id: UUID; planned_start: Ts; force?: boolean; reason?: string /* 5+ characters, only for the frozen window override */ }
res: { operation: OperationView; changed: { operation_id: UUID; order_no: string; late: boolean; material_status: MaterialStatus; operators_short: boolean }[] }
// 409 ApiError with code 'R1a'|'R1b'|'R1c'|'R1d'|'R2'|'R3'|'R5'|'R7'|'R8'|'R9'|'R18'; soft rules (R7, R8) set soft: true and may be repeated with force: true

// POST /operations/{id}/lock | /unlock         req: { scenario_id: UUID }   res: OperationView
// POST /operations/{id}/unschedule              req: { scenario_id: UUID }   res: OperationView
// PUT  /operations/{id}/assignments             req: { scenario_id: UUID; employee_ids: UUID[]; force?: boolean }   res: OperationView   (409 'R7' with the messages of 7.5)

Progress events (Supervisor, Operator for their own operations). All return OperationView; errors carry the exact texts of Sections 16.2 and 23.5.

| Request | Body |
| --- | --- |
| POST /operations/{id}/start | { at?: Ts } |
| POST /operations/{id}/pause | `{ reason: 'breakdown' |
| POST /operations/{id}/resume | {} |
| POST /operations/{id}/progress | { event: 'quantity_update'; qty_done: Qty; qty_scrap?: Qty; note?: string } |
| POST /operations/{id}/complete | { qty_done: Qty; qty_scrap: Qty; note?: string; close_short?: boolean } |
| POST /operations/{id}/problem | `{ type: 'machine_breakdown' |

// GET /floor/my-jobs?range=today|next_shift
res: { employee: Ref; items: { operation: OperationView; available_input: Qty; can_start: boolean; blocked_reason: string | null; co_workers: Ref[] }[] }

### F.7 Machine View and downtime

type Downtime = { id: UUID; machine: Ref; start_at: Ts; end_at: Ts; reason: 'breakdown'|'planned_maintenance'|'power_cut'|'no_operator'|'other'; note: string | null; version: number };
type CalendarException = { id: UUID; machine: Ref | null; machine_group: Ref | null; date: DateOnly; start_time: string; end_time: string; type: 'extra_time'|'closed'; reason: string };

// GET /machines/{code}/view?from=<Ts>&to=<Ts>&scenario=<UUID>
res: { machine: Machine; range: { from: Ts; to: Ts };
  cards: { status: string; load_pct: number; booked_min: number; available_min: number; next_free_slot: Ts | null; in_queue: number; late: number; downtime_min: number; oee_pct: number | null };
  calendar: { working: { start: Ts; end: Ts }[]; downtime: Downtime[]; exceptions: CalendarException[] };
  operations: OperationView[]; links: OperationLinkView[];
  groupmates: { machine: Ref; load_pct: number; next_free_slot: Ts | null }[] }

// POST /machines/{id}/downtime   req: { reason: Downtime['reason']; start_at: Ts; end_at: Ts; note?: string }   res 201: { downtime: Downtime; affected_operations: number }
// PATCH /downtimes/{id}   req: Partial of the same body   res: Downtime      DELETE /downtimes/{id}   res: 204
// POST /calendar-exceptions   req: { machine_id?: UUID; machine_group_id?: UUID /* exactly one */; date: DateOnly; start_time: string; end_time: string; type: 'extra_time'|'closed'; reason: string }   res 201: CalendarException
// DELETE /calendar-exceptions/{id}   res: 204

### F.8 Schedule, planning jobs and scenarios

// GET /schedule?from=<Ts>&to=<Ts>&scenario=<UUID>&group_by=machine|department|operator|supervisor
//   filters: division, department, supervisor, machine_group, customer, order, status, late_only, material_short_only, constraint_only
type ScheduleRow = { id: UUID; type: 'machine'|'employee'|'no_operator'|'no_supervisor'; name: string; load_pct: number; operations: OperationView[];
  background: { kind: 'non_working'|'leave'|'downtime'; start: Ts; end: Ts; label?: string }[] };
type ScheduleGroup = { id: UUID | null; type: 'machine_group'|'department'|'supervisor'; name: string; load_by_day: { date: DateOnly; pct: number }[]; rows: ScheduleRow[] };
res: { scenario: Ref; range: { from: Ts; to: Ts }; groups: ScheduleGroup[]; unscheduled: OperationView[]; links: OperationLinkView[] }

// GET /schedule/day-plan?from=<DateOnly>&days=1|3|7&group_by=...&<same filters>
res: { days: DateOnly[]; rows: { id: UUID; type: string; name: string;
  cells: { date: DateOnly; load_pct: number; booked_min: number; available_min: number;
    operations: { operation_id: UUID; start: Ts; end: Ts; order_no: string; batch_code: string; operation_name: string; day_target_qty: Qty }[] }[] }[] }

// GET /schedule/shift-plan?date=<DateOnly>&shift=<code|all>&department=<UUID>&supervisor=<UUID>&constraint_only=<bool>   (format=pdf returns application/pdf)
res: { date: DateOnly; shift: string; window: { start: Ts; end: Ts };
  tiles: { machines_in_use: number; operations: number; run_hours: number; operators_needed: number; operators_available: number; material_short: number; constraint_operations: number };
  departments: { department: Ref; machines: { machine: Ref; status: string; downtime: Downtime | null;
    operations: { operation_id: UUID; shift_start: Ts; shift_end: Ts; order_no: string; batch_code: string; item: Ref; operation_name: string; shift_target_qty: Qty; operators: Ref[]; material: MaterialStatus; setup_min: number; notes: string[] }[] }[] }[] }
// POST /schedule/shift-plan/email   req: { date: DateOnly; shift: string; department_ids?: UUID[]; supervisor_ids?: UUID[] }
//                                   res: { sent: { supervisor: Ref; email: string }[]; skipped: { supervisor: Ref; reason: 'No email' }[] }

// POST /schedule/auto-plan   res 202: { job_id: UUID }
req: { scenario_id: UUID; scope: { type: 'all'|'late_only'|'machine'|'machine_group'|'orders'|'operations'; ids?: UUID[] }; allow_other_machines?: boolean }
// GET /jobs/{job_id}
type Kpis = { late_ops: number; short_material_ops: number; short_operator_ops: number; avg_machine_load_pct: number; last_finish: Ts | null };
type PlanResult = { mode: 'optimal'|'time_limit'|'quick_plan'; before: Kpis; after: Kpis;
  moved: { operation_id: UUID; old_machine: Ref | null; old_start: Ts | null; new_machine: Ref; new_start: Ts }[];
  impact_outside_scope: ImpactRow[]; constraint: { resource: Ref | null; load_pct: number | null } };
res: { id: UUID; kind: 'auto_plan'|'replan'|'recompute_history'|'constraint_replan'; state: 'queued'|'running'|'done'|'failed'|'cancelled'; progress_pct: number; elapsed_s: number; result?: PlanResult; error?: string }
// POST /jobs/{job_id}/cancel   res: the Job above     POST /schedule/apply/{job_id}   res: { applied: number }

// Scenarios
type Scenario = { id: UUID; name: string; is_live: boolean; based_on: Ref | null; note: string | null; published_at: Ts | null };
// GET /scenarios  res: Scenario[]     POST /scenarios  req: { name: string; based_on_id: UUID; note?: string }  res 201: Scenario   (422 'You already have 5 scenarios. Discard one first.')
// DELETE /scenarios/{id}  res: 204 (Live cannot be deleted)
// GET /scenarios/{id}/compare
res: { rows: { metric: string; live: number | string; scenario: number | string; change: number | string }[];
  differing: { operation_id: UUID; order_no: string; operation_name: string; live: { machine: Ref | null; start: Ts | null }; scenario: { machine: Ref | null; start: Ts | null } }[] }
// POST /scenarios/{id}/publish   req: { on_conflict: 'keep_live'|'overwrite' }   res: { published: number; skipped: number }

### F.9 Materials, purchases and capital

type MaterialRow = { item: Ref; uom: Uom; on_hand: Qty; reserved: Qty; available: Qty; incoming: Qty; required_7d: Qty; required_28d: Qty; projected_28d: Qty;
  first_shortage_date: DateOnly | null; days_of_cover: number | null; status: 'ok'|'at_risk'|'short' };
// GET /materials/overview?status&division&q   res: Page<MaterialRow>
// GET /materials/{item_id}/projection?days=28
res: { rows: { date: DateOnly; opening: Qty; receipts: Qty; requirements: Qty; closing: Qty }[];
  demand: { order_no: string; batch_code: string; job_no: string; step_code: string; needed_by: Ts; qty: Qty; status: MaterialStatus }[];
  supply: { stock: { store: string; qty: Qty }[]; receipts: { id: UUID; po_no: string; supplier: string; qty: Qty; expected_date: DateOnly }[] } }
type ShortageRow = { requirement_id: UUID; needed_by: Ts; item: Ref; short_qty: Qty; order_no: string; batch_code: string; step_name: string; customer: Ref; due_date: DateOnly; expected_receipt: DateOnly | null; open_request: Ref | null };
// GET /materials/shortages   res: Page<ShortageRow>
type IssueRow = { requirement_id: UUID; job_no: string; order_no: string; batch_code: string; step_code: string; item: Ref; required: Qty; issued: Qty; to_issue: Qty; needed_by: Ts; stores: { store: string; on_hand: Qty }[] };
// GET /materials/issue-queue   res: Page<IssueRow>

// POST /material-issues   (positive qty issues, negative qty returns)
req: { requirement_id: UUID; store: string; qty: Qty; reason?: string; note?: string }
res 201: { issue: { id: UUID; qty: Qty; cost_paise: Money }; requirement: { issued_qty: Qty; status: MaterialStatus } }
// 422 'stock_insufficient': 'Not enough stock in <store>: <on_hand> available.'   'reason_required': 'A reason of at least 5 characters is needed.'

// POST /stock-adjustments   req: { item_id: UUID; store: string; type: 'count_correction'|'receipt'; qty: Qty; unit_cost_paise?: Money; reason: string }
//                           res 201: { on_hand: Qty; avg_cost_paise: Money }
// POST /stock/import/check and /stock/import/commit   as F.3 (templates of Section 11.5)

type PurchaseRequest = { id: UUID; request_no: string; item: Ref; qty: Qty; need_by: DateOnly; reason: string | null; status: 'open'|'ordered'|'cancelled'; po_no: string | null; supplier: string | null; expected_date: DateOnly | null; requested_by: Ref };
// GET /purchase-requests?status  res: Page<PurchaseRequest>     POST /purchase-requests  req: { item_id: UUID; qty: Qty; need_by: DateOnly; reason?: string }  res 201: PurchaseRequest
// POST /purchase-requests/{id}/order   req: { po_no: string; supplier: string; qty_ordered: Qty; expected_date: DateOnly }   res: PurchaseRequest
// POST /purchase-requests/{id}/cancel  req: {}   res: PurchaseRequest

type CapitalDay = { date: DateOnly; rm_paise: Money; conv_paise: Money; despatched_paise: Money; blocked_paise: Money; fg_waiting_paise: Money; wip_paise: Money; idle_rm_paise: Money; advance_paise: Money; net_paise: Money };
type CapitalSeries = { summary: { avg_blocked_paise: Money; peak_paise: Money; peak_date: DateOnly; capital_days: number; cost_of_capital_paise: Money; days_blocked: number }; daily: CapitalDay[] };

### F.10 People

// GET /people/roster?from&to&department&skill&only_free   res: { rows: ScheduleRow[] }   (rows of type 'employee')
// GET /people/load?from&to&department&skill   res: Page<{ employee: Ref; department: Ref | null; available_h: number; booked_h: number; load_pct: number; overtime_h: number; skills: string[] }>
// PUT /employees/{id}/skills   req: { skills: { skill_id: UUID; level: 0|1|2|3 /* 0 removes */ }[] }   res: Employee
type Leave = { id: UUID; employee: Ref; from_date: DateOnly; to_date: DateOnly; type: 'planned'|'sick'|'absent'; note: string | null; affected_operations: number; version: number };
// GET /leaves?employee&from&to   res: Page<Leave>
// POST /leaves   req: { employee_id: UUID; from_date: DateOnly; to_date: DateOnly; type: Leave['type']; note?: string }
//                res 201: { leave: Leave; affected: { operation_id: UUID; operation_name: string; machine: Ref; start: Ts; end: Ts }[] }
// PATCH /leaves/{id}   res: Leave      DELETE /leaves/{id}   res: 204
// POST /leaves/{id}/find-replacements   req: {}   res: { rows: { operation_id: UUID; machine: Ref; start: Ts; replacement: Ref | null }[] }
// POST /leaves/replacements/apply       req: { rows: { operation_id: UUID; employee_id: UUID }[] }   res: { applied: number }

### F.11 Despatch

type Despatch = { id: UUID; despatch_no: string; order_no: string; despatch_date: DateOnly; vehicle_no: string | null; note: string | null; lines: { batch_id: UUID; batch_code: string; item: Ref; qty: Qty }[]; version: number };
// POST /orders/{no}/despatches   req: { despatch_date: DateOnly /* not in the future */; vehicle_no?: string; note?: string; lines: { batch_id: UUID; qty: Qty }[] }   res 201: Despatch
// 422 'despatch_over': 'This despatch cannot be more than <ready>.'   'despatch_empty': 'Enter a quantity for at least one batch.'
// GET /orders/{no}/despatches   res: Despatch[]
// PATCH /despatches/{id} and DELETE /despatches/{id}   Admin only; req adds { reason: string }; res: Despatch or 204

### F.12 Dashboard and metrics

All metrics endpoints take from, to (dates), division, customer, family, group and compare (boolean; when true each summary also carries previous).

// GET /dashboard?period=7d|30d|90d|month|fy
res: { tiles: { open_orders: number; late_orders: number; at_risk_orders: number; material_short_jobs: number; machine_load_7d_pct: number;
    avg_otd_days: number | null; avg_capital_blocked_paise: Money | null /* null when the role has no access */; on_time_pct: number | null };
  late_list: { order_no: string; customer: Ref; due_date: DateOnly; predicted_finish: Ts | null; reason: string; health: Health }[];
  machine_load: { machine: Ref; load_pct: number }[]; shortages: ShortageRow[];
  despatch_due: { order_no: string; batch_code: string; item: Ref; ready_qty: Qty; planned_despatch: DateOnly }[];
  people: { on_leave_today: number; operations_without_operators_3d: number }; alerts: Alert[] }

// GET /metrics/lead-time
type OtdRow = { order_no: string; customer: Ref; division: Ref; confirmed: DateOnly; released: DateOnly | null; first_start: DateOnly | null; last_op_end: DateOnly | null; last_despatch: DateOnly;
  s1: number | null; s2: number | null; s3: number | null; s4: number | null; otd_days: number; target_days: number; delay_days: number; first_batch_otd: number; last_batch_otd: number };
res: { summary: { avg_otd_days: number; weighted_otd_days: number | null; median: number; p90: number; min: number; max: number; orders_counted: number };
  orders: Page<OtdRow>; monthly_trend: { month: string; avg_otd_days: number }[]; stage_avg_by_division: { division: Ref; s1: number; s2: number; s3: number; s4: number }[];
  ageing: { bucket: '0-7'|'8-14'|'15-30'|'31-60'|'60+'; open_orders: number }[]; batches: Page<{ batch_code: string; order_no: string; due_date: DateOnly; despatched: DateOnly | null; otd_days: number | null }> }

// GET /metrics/capital   (also GET /orders/{no}/capital returning only a CapitalSeries)
res: { series: CapitalSeries; idle_issued_material_paise: Money;
  by_division: CapitalSplit[]; by_customer: CapitalSplit[]; by_family: CapitalSplit[];
  by_order: (CapitalSplit & { order_no: string; first_issue_date: DateOnly; end_date: DateOnly; days_blocked: number; idle_rm_paise: Money })[];
  ageing: { bucket: string; orders: number; blocked_paise: Money }[] }
type CapitalSplit = { name: string; avg_blocked_paise: Money; peak_paise: Money; capital_days: number; cost_of_capital_paise: Money; share_pct: number };

GET /metrics/delivery returns { on_time_pct: number; late_batches: number; avg_delay_days: number | null; late: { order_no: string; batch_code: string; item: Ref; due: DateOnly; despatched: DateOnly | null; delay_days: number; reason: string }[]; monthly: { month: string; on_time_pct: number }[] }. GET /metrics/machines returns rows { machine: Ref; utilisation_pct: number; availability_pct: number; performance_pct: number | null; quality_pct: number | null; oee_pct: number | null; downtime_h: number; downtime_by_reason: Record<string, number>; late_operations: number }. GET /metrics/people returns rows { employee: Ref; booked_h: number; utilisation_pct: number; operations_done: number; qty_done: Qty }. GET /metrics/materials returns rows { item: Ref; shortage_days: number; orders_delayed: number; avg_days_of_cover: number | null; idle_issued_paise: Money }. GET /metrics/constraint returns the measures of Section 26.9: { throughput_paise: Money; throughput_per_day_paise: Money; inventory_paise: Money; operating_expense_paise: Money; throughput_less_oe_paise: Money; utilisation_pct: number | null; idle_minutes: Record<'waiting_for_material'|'waiting_for_upstream'|'no_operator'|'not_started'|'no_work_planned', number>; zone_mix: { date: DateOnly; green: number; yellow: number; red: number }[]; by_batch: { batch_code: string; throughput_paise: Money; constraint_minutes: number; per_constraint_hour_paise: Money | null }[] }.

### F.13 Constraint and buffers

type DrumRow = { seq: number; machine: Ref; start: Ts; end: Ts; order_no: string; batch_code: string; item: Ref; qty: Qty; setup_applied_min: number; buffer_pct: number; zone: Zone;
  upstream_status: 'ready' | { waiting_for: string }; material: MaterialStatus; throughput_per_constraint_hour_paise: Money | null };
// GET /constraint
res: { mode: 'auto'|'pinned'; constraint: (Ref & { type: 'machine_group'|'skill' }) | null; load_pct: number | null; checked_at: Ts;
  resources: { resource: Ref; type: 'machine_group'|'skill'; available_h: number; required_h: number; load_pct: number; status: 'constraint'|'near_constraint'|'ok'; machines: number; downtime_h: number }[];
  drum: DrumRow[]; idle_forecast_3d_h: number; overloaded_by_h: number | null }
// POST /constraint/recheck   req: {}   res: as GET /constraint
// POST /constraint/pin       req: { resource_type: 'machine_group'|'skill'; resource_id: UUID }   res: as GET /constraint
// POST /constraint/unpin     req: {}   res: as GET /constraint
// POST /constraint/replan    req: {}   res 202: { job_id: UUID }

type BufferRow = { order_no: string; batch_code: string; customer: Ref; due_date: DateOnly; constraint_pct: number; shipping_pct: number; zone: Zone;
  current_step: { name: string; machine: Ref | null }; reason: 'material'|'upstream_late'|'no_operator'|'machine_down' | null };
// GET /buffers?zone   res: Page<BufferRow> & { counts: { green: number; yellow: number; red: number } }
type ReleaseRow = { batch_id: UUID; order_no: string; batch_code: string; planned_release_date: Ts; material: MaterialStatus; std_material_cost_paise: Money };
// GET /release-queue   res: Page<ReleaseRow>     POST /release-queue/release-due   req: {}   res: { released: number }

### F.14 Alerts, settings, users, audit, views, departments

type Alert = { id: UUID; code: string /* 'A01' to 'A20' */; severity: 'info'|'warning'|'critical'; message: string; raised_at: Ts;
  acknowledged_by: Ref | null; acknowledged_at: Ts | null; snoozed_until: Ts | null; resolved_at: Ts | null;
  link: { screen: 'order'|'machine'|'material'|'constraint'|'people'|'admin'; id: string } };
// GET /alerts?tab=open|critical|acknowledged&type&severity   res: Page<Alert> & { counts: { critical: number; warning: number } }
// POST /alerts/{id}/acknowledge   req: {}    res: Alert      POST /alerts/{id}/snooze   req: { hours: 4 }   res: Alert
// POST /alerts/acknowledge-all    req: {}    res: { acknowledged: number }

// GET /settings   res: { settings: { key: string; label: string; help: string; type: 'int'|'bool'|'enum'|'text'; value: number | boolean | string; min?: number; max?: number; options?: string[] }[] }
// PUT /settings   req: { values: Record<string, number | boolean | string> }   res: as GET   (422 'Value of <key> must be between <min> and <max>.')
// POST /settings/recompute-history   req: { from: DateOnly; to: DateOnly }   res 202: { job_id: UUID }

type User = Std & { name: string; email: string; role: Role; division_scope: Ref[]; employee: Ref | null; status: 'active'|'inactive'; last_login_at: Ts | null };
// GET /users   res: Page<User>      POST /users   req: { name: string; email: string; role: Role; division_scope: UUID[]; employee_id?: UUID }   res 201: { user: User; invitation_sent: boolean }
// PATCH /users/{id}   res: User      POST /users/{id}/reset-password and /users/{id}/resend-invitation   req: {}   res: 204

type AuditRow = { id: UUID; at: Ts; user: Ref; entity: string; entity_id: UUID; action: 'create'|'update'|'delete'|'schedule'|'login'|'export'; before: Record<string, unknown> | null; after: Record<string, unknown> | null };
// GET /audit?from&to&user&entity&action   res: Page<AuditRow>

// GET /saved-views   res: { id: UUID; name: string; definition: { view: 'gantt'|'day'|'shift'; group_by: string; filters: Record<string, unknown>; range: string } }[]
// POST /saved-views  req: { name: string; definition: object }  res 201: the saved view (422 after 10 views)      DELETE /saved-views/{id}   res: 204
// Departments: GET and POST /departments, GET and PATCH /departments/{id}, shape Department (F.3).

### F.15 Real-time messages

The client opens GET /ws?token=<access_token>. The server sends { type: 'schedule.changed'|'order.changed'|'material.changed'|'alert.raised'|'job.finished'; scenario_id?: UUID; ids: UUID[]; at: Ts }. The client sends { type: 'ping' } every 30 seconds and the server answers { type: 'pong' }. A connection with no ping for 90 seconds is closed. After a reconnect the client reloads the data of the open screen once.

### F.16 Error codes

| HTTP | error.code | When |
| --- | --- | --- |
| 400 | validation | A field is missing or out of range; field names it and message is the text shown next to the field |
| 401 | unauthorized | Not signed in or token expired |
| 403 | forbidden | Role or division scope does not allow the call; message 'You do not have access.' |
| 404 | not_found | Unknown id or number |
| 409 | version_conflict | If-Match is older than the row; message 'This record was changed by <user> at <time>. Reload to see the latest.' |
| 409 | R1a, R1b, R1c, R1d, R2, R3, R5, R9, R18 | Hard planning rule broken (texts in Sections 7.5 and 22.3) |
| 409 | R7, R8 | Soft planning rules; soft: true; repeat with force: true to override |
| 422 | order_transition | 'This order cannot move from <current> to <requested>.' |
| 422 | routing_invalid | details.messages holds V1 to V11 |
| 422 | batch_sum, batch_min, batch_dates | Messages of F.5 |
| 422 | despatch_over, despatch_empty | Messages of F.11 |
| 422 | stock_insufficient, reason_required | Messages of F.9 |
| 422 | in_use | A master row cannot be deactivated (Section 14.1) |
| 422 | scenario_limit | 'You already have 5 scenarios. Discard one first.' |
| 422 | job_running | 'A plan is already running. Wait or cancel it.' |
| 423 | account_locked | Five wrong passwords |
| 429 | rate_limited | More than 120 requests a minute for one user |
| 500 | server_error | Unexpected failure; the message is generic and a request_id is returned in details |

### F.17 Crew, split, pool and engine additions

New and changed shapes, in the notation of this appendix.

type Crew = { skill_id: Uuid; role: 'Operator'|'Helper'; count: number; min_skill_level?: 1|2|3 };

type RoutingStepV13 = RoutingStep & { setup_family: string | null; crew: Crew[] };

type RoutingLinkV13 = RoutingLink & { link_type: 'FS'|'SS'|'FF'|'OVERLAP'|'SS_FF'; ff_lag_min: number | null; release_set_qty: number | null };

type PoolCell = { calendar_id: Uuid; shift_code: string; weekday: number | null; skill_id: Uuid; headcount: number };

type PoolAdjustment = { id: Uuid; date: DateOnly; shift_code: string; skill_id: Uuid; reduce_by: number; reason: string | null };

type CommittedLoad = { id: Uuid; machine_group_id: Uuid; from_date: DateOnly; to_date: DateOnly; hours: number; note: string | null };

type SplitPart = { part_no: number; machine_id: Uuid; qty: number; start: Ts; end: Ts };

POST /operations/{id}/split/suggest -> { suggested: boolean; ends_earlier_min: number | null; parts: SplitPart[] };

POST /operations/{id}/split  body { scenario_id: Uuid; parts: { machine_id: Uuid; qty: number }[] } -> { split_group_id: Uuid; operations: OperationRef[] };

GET /batches/{id}/material-split-suggestion -> { suggested: boolean; qty_now: number; good_qty_now: number; qty_rest: number; rest_start: Ts | null };

type PlanRun = { id: Uuid; at: Ts; engine_version: string; input_hash: string; seed: number; fallback: boolean; gate_failed: 'G1'|'G2'|'G3'|'G4'|null };

PUT /me/language  body { language: 'en'|'hi'|'bn' } -> { language: string };

1 / 1
