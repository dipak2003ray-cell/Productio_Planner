# Screen Text Reference (As Built)

Reference listing of actual screen titles, navigation labels, primary buttons, and key messages implemented across roles in the Production Planner application.

## Global Shell (All Authenticated Screens)

- **Top bar**: `Production Planner`, search placeholder `Search orders, jobs, machines, items`, scenario badge `Live`, bell button `Alerts`, help button `Keyboard shortcuts`, user menu (`Change password`, `Sign out`).
- **Sidebar links**: `Dashboard`, `My Jobs (Floor)`, `Planning`, `Schedule Board`, `Machine View`, `Order View`, `Materials`, `People`, `Constraint & Buffers`, `Metrics`, `Campaigns`, `Import & Templates`.
- **Masters submenu**: `Divisions`, `Departments`, `Calendars`, `Machines`, `Employees & Skills`, `Customers`, `Items & BOMs`, `Routings`, `Routing templates`, `Stock & Purchases`.
- **Admin submenu**: `Users & roles`, `Settings`, `Audit Log`.
- **Ask assistant button (bottom right)**: `Ask` — opens `400 px` panel titled `Ask` (`Read-only plan data assistant`), buttons `Clear conversation`, `Send`, placeholder `Ask about orders, machines, alerts, or stock...`.
  - Missing key notice: `Ask assistant is not configured. Set GEMINI_API_KEY in Secrets to enable it.`
  - Missing data reply: `I could not find that in the plan data.`
  - Capital refusal reply: `You do not have access to capital figures.`

## Operator Floor (`/floor`) — Roles: Operator, Supervisor, Planner, Admin

Supports English (`EN`), Hindi (`हिन्दी`), and Bengali (`বাংলা`) at `360 px` width.

- **Status / actions (English)**: `Start`, `Pause`, `Resume`, `Finish`, `Update quantity`, `Report problem`, `Cancel`, `Save`.
- **Quantity dialog**: `Quantity done so far`, `Scrap quantity`, `Note (optional)`.
- **Pause dialog**: `Reason` dropdown, `Note (optional)`, `Pause`.
- **Problem types**: `Machine breakdown`, `Material missing`, `Quality issue`, `Need help` (server accepts legacy aliases mapped to these 4 canonical values).
- **Toasts**: `Operation started.`, `Operation paused.`, `Operation resumed.`, `Quantity updated.`, `Problem reported to Supervisor and Planner.`, `Step completed. Final step ready for despatch.`

## Machine View (`/machines`, `/machines/:machineCode`) — Admin, Planner, Supervisor, Store (V), Mgmt (V)

- **Controls**: `Auto-plan`, `Record downtime`, `Lock` / `Unlock`.
- **Downtime drawer**: `Reason` (`Breakdown`, `Planned maintenance`, `Power cut`, `No operator`, `Other`), `Start time`, `End time`, `Note (optional)`, `Cancel`, `Save downtime`.
- **Frozen window drawer**: `Frozen window approval`, `Approval reason (Supervisor only)`, `Cancel`, `Approve move`.
- **Suggested speed factor table (Stage 7)**: Columns `Routing step`, `Completed`, `Median ratio`, `Current speed factor`, `Suggested speed factor`, `Action`. Button `Apply` visible to Planner/Admin **only** on the row with the most completed operations. Explanatory note: `Applying changes the machine speed factor for all routing steps on this machine. Suggestions are never applied automatically. Only the row with the most completed operations shows Apply.`

## Order View & Despatch (`/orders/list`, `/orders/:orderNo`)

- **Despatch modal headers**: `Item`, `Batch`, `Due`, `Batch qty`, `Already desp.`, `Ready`, `This despatch`.
- **Despatch modal fields**: `Despatch date`, `Vehicle number`, `Note`.
- **Despatch modal buttons**: `Cancel`, `Save despatch`.
- **Despatch validation messages**:
  - `Quantities must be zero or positive.`
  - `Enter a quantity for at least one batch.`
  - `This despatch cannot be more than <maxAllowed>.`
  - `Despatch date cannot be in the future.`

## Materials (`/materials`) — Store (E), Purchase (E), Admin/Planner/Supervisor/Finance/Mgmt (V)

- **Issue queue columns**: `Order / Job`, `Batch`, `Step`, `Item`, `Required`, `Issued`, `To issue`, `Needed by`, `On hand`, `Actions` (`Store` selected in Issue dialog).
- **Purchase requests columns**: `PR no`, `Item`, `Qty`, `Needed by`, `Status`, `PO / Supplier`, `Actions`.
- **Mark ordered drawer**: Title `Mark purchase request ordered`, submit button `Save PO`.

## Dashboard & Metrics (`/`, `/metrics`)

- Shows order-to-despatch cycle time by stage, on-time delivery, OEE, aggregates, and portfolio average.
- Capital blocked figures (in rupees, stored in integer paise) are shown **only** to `Admin`, `Finance`, and `Mgmt`.

## Alerts Drawer (Top Bar Bell)

- Uses exact Section 18.1 Alert IDs (`A01`–`A23`) and role-filtered visibility:
  - `A01`: Late predicted finish (`Planner`, `Sales`)
  - `A02`: At risk order (`Planner`)
  - `A03`: Material shortage (`Planner`, `Purchase`, `Store`)
  - `A04`: Operator shortage (`Planner`, `Supervisor`)
  - `A05`: Machine down (`Planner`, `Supervisor`)
  - `A06`: Late start (`Supervisor`)
  - `A07`: Operation running over 130% of plan (`Supervisor`, `Planner`)
  - `A08`: Forced rule override (`Planner`)
  - `A09`: Frozen-window override (`Planner`)
  - `A10`: Line waiting for despatch > 2 days (`Store`, `Planner`)
  - `A11`: Material issued for unstarted batch > 3 days (`Store`, `Planner`, `Finance`)
  - `A12`: Low material cover (`Purchase`, `Store`)
  - `A13`: Import rows rejected (importing user)
  - `A14`: ERP sync failure (`Admin`)
  - `A15`: Floor problem reported (`Supervisor`, `Planner`)
  - `A16`: Constraint idle (`Planner`, `Supervisor`)
  - `A17`: Batch in red buffer zone (`Planner`, `Sales`)
  - `A18`: Constraint overloaded (`Planner`)
  - `A19`: Constraint moved (`Planner`, `Mgmt`)
  - `A20`: Missing end-of-shift quantity update (`Supervisor`)
  - `A21`: Order hold ended (`Planner`, `Sales`)
  - `A22`: Order hold ending tomorrow (`Planner`, `Sales`)
  - `A23`: Order line waiting for BOM/route (`Planner`, `Sales`)
