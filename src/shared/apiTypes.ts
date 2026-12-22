/**
 * Shared TypeScript API request/response contracts across Stages 1–5.
 * Both server routes and client pages import these types to prevent drift.
 */

export interface ApiErrorEnvelope {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

// ---------- Planning Workspace & Jobs ----------
export interface ProposalOptions {
  suggest_operators?: boolean;
  respect_material?: boolean;
  include_planned?: boolean;
  include_unplanned_predecessors?: boolean;
  method?: 'all_at_once' | 'machine_by_machine';
  backward?: boolean;
}

export interface CreateProposalRequest {
  scenario_id?: string;
  mode: 'machine' | 'division' | 'order';
  machine_id?: string;
  operation_ids?: string[];
  order_nos?: string[];
  division_ids?: string[];
  from: string;
  to: string;
  options?: ProposalOptions;
}

export interface JobEnqueueResponse {
  id: string;
  job_id: string;
  status: string;
}

export interface JobStatusResponse {
  id: string;
  job_type: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  elapsed_sec: number;
  elapsed_seconds: number;
  progress_text: string | null;
  progress_label: string | null;
  result: unknown;
  error_message: string | null;
}

export interface MoveOperationRequest {
  scenario_id?: string;
  machine_id: string;
  planned_start: string;
  force?: boolean;
  override_frozen_reason?: string;
  expected_updated_at?: string | null;
}

export interface MoveOperationResponse {
  ok: true;
  operation_id: string;
  machine_id: string;
  planned_start: string;
  planned_end: string;
  warnings: Array<{ code: string; message: string; soft: boolean }>;
  downstream_violations: string[];
}

// ---------- Materials (Section 11 & 24.3–24.6) ----------
export type MaterialRowStatus = 'Covered' | 'Covered by incoming' | 'Short' | 'Issued' | string;
export type MaterialHealthStatus = 'Short' | 'At risk' | 'OK';

export interface MaterialOverviewRow {
  item_id: string;
  code: string;
  name: string;
  uom: string;
  item_type: string;
  on_hand: number;
  reserved: number;
  available: number;
  incoming: number;
  required_next_7: number;
  required_next_28: number;
  projected_28d: number;
  first_shortage_date: string | null;
  days_of_cover: number | null;
  status: MaterialHealthStatus;
}

export interface MaterialProjectionDay {
  date: string;
  opening: number;
  receipts: number;
  requirements: number;
  closing: number;
}

export interface MaterialDemandRow {
  id: string;
  order_no: string;
  job_no: string;
  batch_code: string;
  step_code: string;
  operation_name: string | null;
  needed_by: string | null;
  required_qty: number;
  issued_qty: number;
  allocated_qty: number;
  status: MaterialRowStatus;
  short_qty: number;
}

export interface MaterialSupplyReceipt {
  id: string;
  po_no: string;
  supplier: string;
  qty: number;
  expected_date: string;
  status: string;
}

export interface MaterialShortageRow {
  requirement_id: string;
  item_id: string;
  item_code: string;
  item_name: string;
  uom: string;
  needed_by: string | null;
  short_qty: number;
  required_qty: number;
  status: string;
  order_no: string;
  batch_no: number;
  batch_code: string;
  step_code: string;
  step_name: string;
  customer_name: string;
  due_date: string;
  expected_receipt: { po_no: string; qty: number; expected_date: string } | null;
  covered_by_open_pr: string | null;
  message: string;
}

export interface IssueQueueRow {
  requirement_id: string;
  job_id: string;
  job_no: string;
  order_no: string;
  batch_id: string;
  batch_code: string;
  step_code: string;
  step_name: string;
  rm_item_id: string;
  item_code: string;
  item_name: string;
  uom: string;
  required_qty: number;
  issued_qty: number;
  to_issue: number;
  needed_by: string | null;
  planned_release_date: string | null;
  store: string | null;
  on_hand: number;
  stores: Array<{ store: string; on_hand_qty: number; avg_cost_paise: number }>;
}

export interface MaterialIssueRequest {
  requirement_id: string;
  store: string;
  qty: number;
  reason?: string;
  note?: string;
}

export interface StockAdjustmentRequest {
  item_id: string;
  store: string;
  type: 'Count correction' | 'Receipt';
  qty: number;
  unit_cost?: number;
  reason: string;
}

export interface PurchaseRequestItem {
  id: string;
  request_no: string;
  item_id: string;
  item_code: string;
  item_name: string;
  uom: string;
  qty: number;
  need_by: string;
  reason: string | null;
  requested_by_name: string | null;
  status: 'Open' | 'Ordered' | 'Cancelled';
  po_no: string | null;
  supplier: string | null;
  ordered_qty: number | null;
  expected_date: string | null;
  created_at: string;
}

export interface CreatePurchaseRequestBody {
  item_id: string;
  qty: number;
  need_by: string;
  reason?: string;
}

export interface MarkPurchaseOrderedBody {
  po_no: string;
  supplier: string;
  ordered_qty: number;
  expected_date: string;
}

// ---------- People (Section 12) ----------
export interface PeopleRosterResponse {
  mode: 'Pool' | 'Named';
  employees: Array<{
    id: string;
    code: string;
    name: string;
    division_id: string | null;
    division_name: string | null;
    calendar_id: string;
    skills: Array<{ skill_id: string; code: string; name: string; level: number }>;
    free_hours: number;
    leaves: Array<{ id: string; from_date: string; to_date: string; leave_type: string; note: string | null }>;
    assignments: Array<{
      assignment_id: string;
      operation_id: string;
      order_no: string;
      batch_code: string;
      op_name: string;
      machine_name: string | null;
      status: string;
      planned_start: string;
      planned_end: string;
    }>;
  }>;
}

export interface PeopleLoadRow {
  employee_id: string;
  name: string;
  division_name: string | null;
  available_hours: number;
  booked_hours: number;
  productive_hours: number;
  waiting_hours: number;
  waiting_share_pct: number;
  load_pct: number;
  overtime_hours: number;
  skills: string;
}

export interface PoolHeadcountCell {
  skill_id: string;
  skill_code: string;
  skill_name: string;
  calendar_id: string;
  calendar_name: string;
  shift_code: string;
  headcount: number;
}

export interface PoolAdjustmentRow {
  id: string;
  adj_date: string;
  shift_code: string;
  skill_id: string;
  skill_code: string;
  reduce_by: number;
  reason: string;
}

export interface LeaveRecordRow {
  id: string;
  employee_id: string;
  employee_name: string;
  from_date: string;
  to_date: string;
  leave_type: 'Planned leave' | 'Sick' | 'Absent';
  note: string | null;
  affected_ops: number;
}

// ---------- Constraint, Buffers, Rope & Campaigns (Sections 25.4 & 26) ----------
export interface ConstraintLoadRow {
  resource_key: string;
  resource_name: string;
  resource_type: 'Machine group' | 'Skill';
  available_hours: number;
  effective_hours: number;
  required_hours: number;
  load_pct: number;
  status: 'Constraint' | 'Near-constraint' | 'OK';
  machine_count: number;
  downtime_hours: number;
  group_id?: string;
}

export interface ConstraintDrumRow {
  seq: number;
  operation_id: string;
  machine_id: string | null;
  machine_name: string;
  planned_start: string | null;
  planned_end: string | null;
  order_no: string;
  batch_code: string;
  item_name: string;
  qty: number;
  setup_applied_min: number;
  buffer_pct: number;
  zone: 'Green' | 'Yellow' | 'Red';
  upstream_status: string;
  material_status: string;
  throughput_per_constraint_hour: number | null;
  idle_reason: string;
}

export interface ConstraintBufferRow {
  batch_id: string;
  order_no: string;
  batch_code: string;
  customer_name: string;
  due_date: string;
  constraint_penetration_pct: number;
  shipping_penetration_pct: number;
  penetration_pct: number;
  zone: 'Green' | 'Yellow' | 'Red';
  where_now: string;
  reason: string;
}

export interface ReleaseQueueRow {
  batch_id: string;
  order_no: string;
  batch_no: number;
  batch_code: string;
  due_date: string;
  planned_release_date: string | null;
  material_status: string;
  std_material_cost: number;
  due_for_release: boolean;
}

export interface ConstraintOverviewResponse {
  mode: 'Auto' | 'Pinned';
  pinned_resource: string;
  banner: string;
  constraint_resource_key: string | null;
  constraint_load_pct: number;
  overload_hours: number;
  horizon_days: number;
  idle_next_3_days_hours: number;
  idle_reasons_summary: Record<string, number>;
  zone_counts: { Green: number; Yellow: number; Red: number };
  load: ConstraintLoadRow[];
  drum: ConstraintDrumRow[];
  buffers: ConstraintBufferRow[];
  release_queue: ReleaseQueueRow[];
}

export interface CampaignGroupView {
  machine_group_id: string;
  code: string;
  name: string;
  setup_by_family: boolean;
  campaign_window_days: number;
  w_setup: number;
  operations: Array<{
    operation_id: string;
    order_no: string;
    batch_code: string;
    item_code: string;
    step_code: string;
    setup_family: string | null;
    setup_min: number;
    repeat_setup_min: number;
    setup_applied_min: number;
    machine_code: string | null;
    planned_start: string | null;
  }>;
  total_setup_min: number;
  saved_setup_min: number;
}

// ---------- Alerts (Section 18) ----------
export interface AlertItem {
  id: string;
  alert_type: string;
  severity: 'Info' | 'Warning' | 'Critical';
  order_id: string | null;
  order_no: string | null;
  job_id: string | null;
  machine_id: string | null;
  machine_code: string | null;
  item_id: string | null;
  batch_id: string | null;
  operation_id: string | null;
  message: string;
  raised_at: string;
  acknowledged_by: string | null;
  acknowledged_at: string | null;
  resolved_at: string | null;
  link_path: string;
}

export interface AlertsListResponse {
  items: AlertItem[];
  counts: { open: number; critical: number; acknowledged: number; warning: number; info: number };
}
