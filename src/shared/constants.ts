export const ROLES = [
  'Admin',
  'Planner',
  'Supervisor',
  'Operator',
  'Store',
  'Purchase',
  'Sales',
  'Finance',
  'Mgmt',
] as const;

export type Role = (typeof ROLES)[number];

export const ITEM_TYPES = ['FG', 'SFG', 'RM'] as const;
export const UOMS = ['kg', 'nos', 'm', 'sqm', 'set', 'ltr'] as const;
export const PRIORITY_CLASSES = ['A', 'B', 'C'] as const;
export const MACHINE_STATUSES = ['Available', 'Under maintenance', 'Retired'] as const;
export const EMPLOYEE_STATUSES = ['Active', 'Inactive'] as const;
export const DOWNTIME_REASONS = [
  'Breakdown',
  'Planned maintenance',
  'Power cut',
  'No operator',
  'Other',
] as const;
export const LEAVE_TYPES = ['Planned leave', 'Sick', 'Absent'] as const;
export const PO_STATUSES = ['Open', 'Received', 'Cancelled'] as const;
export const ORDER_PRIORITIES = ['Urgent', 'High', 'Normal', 'Low'] as const;
export const ORDER_TYPES = ['Regular', 'Custom'] as const;
export const DELIVERY_MODES = [
  'Single',
  'Fixed batch size',
  'Number of batches',
  'Custom schedule',
] as const;
export const HOLD_REASONS = [
  'customer_request',
  'payment_pending',
  'drawing_awaited',
  'material_awaited',
  'other',
] as const;
export const LINK_TYPES = ['FS', 'SS', 'FF', 'OVERLAP', 'SS_FF'] as const;
export const LAG_BASES = ['Working', 'Elapsed'] as const;
export const TRANSFER_MODES = [
  'After units',
  'After percent',
  'End of each shift',
] as const;
export const CREW_ROLES = ['Operator', 'Helper'] as const;
export const BOM_SUPPLIES = ['Stock', 'Earlier step'] as const;
export const ISSUE_TIMINGS = ['At step start', 'In daily lots'] as const;
export const CALENDAR_EXCEPTION_TYPES = ['Extra time', 'Closed'] as const;
export const AUDIT_ACTIONS = [
  'Create',
  'Update',
  'Delete',
  'Schedule',
  'Login',
  'Export',
] as const;
export const OPERATOR_LANGUAGES = ['en', 'hi', 'bn'] as const;
export const ALERT_SEVERITIES = ['Info', 'Warning', 'Critical'] as const;

export const ORDER_STATUSES = [
  'Draft',
  'Confirmed',
  'On hold',
  'Released',
  'In production',
  'Completed',
  'Partly despatched',
  'Despatched',
  'Closed',
  'Cancelled',
] as const;

export const BATCH_STATUSES = [
  'Planned',
  'Released',
  'In progress',
  'Completed',
  'Partly despatched',
  'Despatched',
  'Cancelled',
] as const;

export const OPERATION_STATUSES = [
  'Unscheduled',
  'Scheduled',
  'Ready',
  'Running',
  'Paused',
  'Completed',
  'Cancelled',
] as const;

export const ALERT_TYPES = [
  'A01', 'A02', 'A03', 'A04', 'A05', 'A06', 'A07', 'A08', 'A09', 'A10',
  'A11', 'A12', 'A13', 'A14', 'A15', 'A16', 'A17', 'A18', 'A19', 'A20',
  'A21', 'A22', 'A23',
] as const;

export interface SettingDefinition {
  key: string;
  label: string;
  type: 'number' | 'boolean' | 'string' | 'select' | 'json';
  defaultValue: unknown;
  help: string;
  options?: string[];
  min?: number;
  max?: number;
  group: string;
}

/**
 * Section 14.5 settings defaults.
 * Override recorded: solver_enabled defaults to false (CP-SAT is not built).
 */
export const SETTINGS_DEFINITIONS: SettingDefinition[] = [
  { key: 'snap_minutes', label: 'Snap minutes', type: 'select', defaultValue: 15, help: 'Drag snap on all timelines. Allowed: 5, 15, 30, 60.', options: ['5', '15', '30', '60'], group: 'Planning' },
  { key: 'planning_horizon_days', label: 'Planning horizon (days)', type: 'number', defaultValue: 28, help: 'How far ahead the scheduler plans (7 to 90).', min: 7, max: 90, group: 'Planning' },
  { key: 'frozen_window_hours', label: 'Frozen window (hours)', type: 'number', defaultValue: 24, help: 'Rule R9 frozen window (0 to 72).', min: 0, max: 72, group: 'Planning' },
  { key: 'at_risk_buffer_hours', label: 'At-risk buffer (hours)', type: 'number', defaultValue: 8, help: 'Rule R13 threshold for At risk status.', min: 0, group: 'Planning' },
  { key: 'despatch_prep_days', label: 'Despatch prep (working days)', type: 'number', defaultValue: 1, help: 'Working days between last operation and despatch (D39).', min: 0, group: 'Planning' },
  { key: 'hold_keeps_slots', label: 'Hold keeps slots', type: 'boolean', defaultValue: false, help: 'Whether a held order keeps its machine time.', group: 'Planning' },
  { key: 'issue_lookahead_hours', label: 'Issue look-ahead (hours)', type: 'number', defaultValue: 24, help: 'Store issue queue look-ahead window.', min: 1, group: 'Materials' },
  { key: 'low_cover_days', label: 'Low cover (days)', type: 'number', defaultValue: 7, help: 'Days of cover below which a material is At risk.', min: 1, group: 'Materials' },
  { key: 'capital_cost_rate_pct', label: 'Capital cost rate (%)', type: 'number', defaultValue: 12, help: 'Annual cost of capital in percent.', min: 0, max: 100, group: 'Finance' },
  { key: 'fiscal_year_start_month', label: 'Fiscal year start month', type: 'number', defaultValue: 4, help: 'Month number (4 = April).', min: 1, max: 12, group: 'Finance' },
  { key: 'otif_tolerance_days', label: 'OTIF tolerance (days)', type: 'number', defaultValue: 0, help: 'Days of grace for on-time delivery.', min: 0, group: 'Metrics' },
  { key: 'schedule_adherence_minutes', label: 'Schedule adherence (min)', type: 'number', defaultValue: 60, help: 'Tolerance in minutes for schedule adherence.', min: 0, group: 'Metrics' },
  { key: 'w_late', label: 'Weight: late', type: 'number', defaultValue: 1000, help: 'Optimiser weight (R16).', min: 0, group: 'Optimiser' },
  { key: 'w_material', label: 'Weight: material', type: 'number', defaultValue: 500, help: 'Optimiser weight (R16).', min: 0, group: 'Optimiser' },
  { key: 'w_operators', label: 'Weight: operators', type: 'number', defaultValue: 500, help: 'Optimiser weight (R16).', min: 0, group: 'Optimiser' },
  { key: 'w_machine_change', label: 'Weight: machine change', type: 'number', defaultValue: 20, help: 'Optimiser weight (R16).', min: 0, group: 'Optimiser' },
  { key: 'w_idle', label: 'Weight: idle', type: 'number', defaultValue: 5, help: 'Optimiser weight (R16).', min: 0, group: 'Optimiser' },
  { key: 'w_makespan', label: 'Weight: makespan', type: 'number', defaultValue: 1, help: 'Optimiser weight (R16).', min: 0, group: 'Optimiser' },
  { key: 'w_setup', label: 'Weight: setup', type: 'number', defaultValue: 10, help: 'Optimiser setup weight (25.4).', min: 0, group: 'Optimiser' },
  { key: 'w_constraint_idle', label: 'Weight: constraint idle', type: 'number', defaultValue: 200, help: 'Penalty per idle hour on constraint (26.4).', min: 0, group: 'Optimiser' },
  { key: 'w_wait_constraint', label: 'Weight: wait on constraint', type: 'number', defaultValue: 10, help: 'Penalty per waiting hour on constraint (D42).', min: 0, group: 'Optimiser' },
  { key: 'w_wait', label: 'Weight: wait elsewhere', type: 'number', defaultValue: 2, help: 'Penalty per waiting hour elsewhere (D42).', min: 0, group: 'Optimiser' },
  { key: 'optimiser_time_limit_sec', label: 'Optimiser time limit (sec)', type: 'number', defaultValue: 30, help: 'Maximum time for one optimiser run.', min: 1, group: 'Optimiser' },
  { key: 'job_stuck_timeout_minutes', label: 'Stuck job timeout (min)', type: 'number', defaultValue: 10, help: 'Minutes without progress before a running background planning job is marked failed.', min: 1, max: 120, group: 'Optimiser' },
  { key: 'solver_enabled', label: 'CP-SAT solver enabled', type: 'boolean', defaultValue: false, help: 'Override: false by default. CP-SAT stage is not built; heuristic + local search runs instead.', group: 'Optimiser' },
  { key: 'solver_deterministic', label: 'Deterministic solver limit', type: 'boolean', defaultValue: true, help: 'Repeatable deterministic run limit (31.5).', group: 'Optimiser' },
  { key: 'solver_random_seed', label: 'Solver random seed', type: 'number', defaultValue: 1, help: 'Fixed seed for repeatable plans (31.5).', min: 0, group: 'Optimiser' },
  { key: 'solver_workers', label: 'Solver workers', type: 'number', defaultValue: 1, help: 'Fixed worker count (31.5).', min: 1, group: 'Optimiser' },
  { key: 'solver_tick_min', label: 'Solver tick (minutes)', type: 'number', defaultValue: 15, help: 'Tick size in minutes (D40).', min: 1, group: 'Optimiser' },
  { key: 'session_timeout_hours', label: 'Session timeout (hours)', type: 'number', defaultValue: 12, help: 'Idle logout duration.', min: 1, max: 168, group: 'Security' },
  { key: 'alert_email_enabled', label: 'Alert email enabled', type: 'boolean', defaultValue: true, help: 'Send Critical alerts by email.', group: 'Alerts' },
  { key: 'constraint_mode', label: 'Constraint mode', type: 'select', defaultValue: 'Auto', help: 'Auto detects constraint; Pinned uses pinned resource.', options: ['Auto', 'Pinned'], group: 'Constraint' },
  { key: 'constraint_pinned_resource', label: 'Pinned constraint resource', type: 'string', defaultValue: '', help: 'Resource code when constraint_mode is Pinned.', group: 'Constraint' },
  { key: 'constraint_load_threshold_pct', label: 'Constraint load threshold (%)', type: 'number', defaultValue: 90, help: 'Minimum load % for Auto to name a constraint.', min: 1, max: 100, group: 'Constraint' },
  { key: 'near_constraint_load_pct', label: 'Near-constraint load (%)', type: 'number', defaultValue: 80, help: 'Load % at or above which a resource is Near-constraint.', min: 1, max: 100, group: 'Constraint' },
  { key: 'constraint_buffer_hours', label: 'Constraint buffer (hours)', type: 'number', defaultValue: 16, help: 'Constraint buffer (26.3).', min: 0, group: 'Constraint' },
  { key: 'shipping_buffer_hours', label: 'Shipping buffer (hours)', type: 'number', defaultValue: 16, help: 'Shipping buffer (26.3).', min: 0, group: 'Constraint' },
  { key: 'assembly_buffer_hours', label: 'Assembly buffer (hours)', type: 'number', defaultValue: 8, help: 'Assembly buffer (26.3).', min: 0, group: 'Constraint' },
  { key: 'material_buffer_hours', label: 'Material buffer (hours)', type: 'number', defaultValue: 4, help: 'Material lead for non-constraint steps.', min: 0, group: 'Constraint' },
  { key: 'buffer_yellow_pct', label: 'Buffer yellow (%)', type: 'number', defaultValue: 33, help: 'Buffer penetration yellow threshold (26.6).', min: 1, max: 99, group: 'Constraint' },
  { key: 'buffer_red_pct', label: 'Buffer red (%)', type: 'number', defaultValue: 67, help: 'Buffer penetration red threshold (26.6).', min: 1, max: 100, group: 'Constraint' },
  { key: 'release_lead_working_days', label: 'Release lead (working days)', type: 'number', defaultValue: 1, help: 'Rope lead in working days (D37).', min: 0, group: 'Batches & Rope' },
  { key: 'release_lookahead_days', label: 'Release look-ahead (days)', type: 'number', defaultValue: 2, help: 'Batches due for release within this window.', min: 0, group: 'Batches & Rope' },
  { key: 'auto_release_batches', label: 'Auto-release batches', type: 'boolean', defaultValue: true, help: 'Daily 06:00 IST batch release.', group: 'Batches & Rope' },
  { key: 'campaign_window_days', label: 'Campaign window (days)', type: 'number', defaultValue: 3, help: 'How far ahead a batch may join a campaign (25.4).', min: 0, group: 'Batches & Rope' },
  { key: 'constraint_priority_rule', label: 'Constraint priority rule', type: 'select', defaultValue: 'Due date', help: 'Rule R24 tie/priority rule on overloaded constraint.', options: ['Due date', 'Throughput per constraint hour', 'Customer priority'], group: 'Constraint' },
  { key: 'constraint_runs_through_breaks', label: 'Constraint runs through breaks', type: 'boolean', defaultValue: false, help: 'Rule R21(d).', group: 'Constraint' },
  { key: 'min_transfer_qty', label: 'Min transfer qty', type: 'number', defaultValue: 1, help: 'Smallest output opening an End of each shift transfer.', min: 1, group: 'Batches & Rope' },
  { key: 'proposal_horizon_days', label: 'Proposal horizon (days)', type: 'number', defaultValue: 14, help: 'Default planning workspace window.', min: 1, group: 'Workspace' },
  { key: 'proposal_expiry_minutes', label: 'Proposal expiry (min)', type: 'number', defaultValue: 60, help: 'Proposal lifetime in minutes (D18).', min: 5, group: 'Workspace' },
  { key: 'proposal_time_limit_sec', label: 'Proposal time limit (sec)', type: 'number', defaultValue: 10, help: 'Solver time for one machine suggestion (R28).', min: 1, group: 'Workspace' },
  { key: 'pending_alert_days', label: 'Pending alert (days)', type: 'number', defaultValue: 3, help: 'Days before alert A23 triggers.', min: 1, group: 'Alerts' },
  { key: 'machine_queue_order', label: 'Machine queue order', type: 'select', defaultValue: 'constraint_first', help: 'Default order of machine queue in Planning Workspace.', options: ['constraint_first', 'process', 'az', 'most_work'], group: 'Workspace' },
  { key: 'operator_mode', label: 'Operator mode', type: 'select', defaultValue: 'Pool', help: 'Pool (headcount per shift) or Named (employees) (D24).', options: ['Pool', 'Named'], group: 'People' },
  { key: 'min_split_lot_qty', label: 'Min split lot qty', type: 'number', defaultValue: 25, help: 'Smallest part of a split (D35).', min: 1, group: 'Splits' },
  { key: 'split_lot_by_family', label: 'Split lot by family (JSON)', type: 'json', defaultValue: {}, help: 'JSON mapping product family to minimum split lot.', group: 'Splits' },
  { key: 'split_min_gain_min', label: 'Split min gain (min)', type: 'number', defaultValue: 15, help: 'Suggest split only when finishing this many minutes earlier.', min: 0, group: 'Splits' },
  { key: 'split_show_gain_min', label: 'Split workspace gain threshold (min)', type: 'number', defaultValue: 60, help: 'Show in Workspace if late/at-risk or gain >= threshold (D74).', min: 0, group: 'Splits' },
  { key: 'default_operator_language', label: 'Default operator language', type: 'select', defaultValue: 'en', help: 'Language assigned to new users (16.2).', options: ['en', 'hi', 'bn'], group: 'People' },
  { key: 'setup_by_family_groups', label: 'Setup-by-family groups (import ref)', type: 'string', defaultValue: '', help: 'Optional comma-separated group codes for dataset import.', group: 'Import' },
];
