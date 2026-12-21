import type { Role } from './constants.js';

export type AccessLevel = 'E' | 'V' | '-';

export type Capability =
  | 'dashboard'
  | 'capital'
  | 'machine_view'
  | 'order_view'
  | 'schedule_board'
  | 'orders_edit'
  | 'order_confirm'
  | 'order_control'
  | 'record_despatch'
  | 'close_order'
  | 'materials'
  | 'stock_adjust'
  | 'purchase_request'
  | 'purchase_process'
  | 'people'
  | 'leave_entry'
  | 'metrics'
  | 'masters_commercial' // Customers, Items, BOMs, Routings
  | 'masters_plant'      // Machines, Calendars, Employees, Skills, Divisions
  | 'masters_templates'  // Routing templates, Departments
  | 'alerts'
  | 'settings_users'
  | 'audit_log'
  | 'operator_floor'
  | 'constraint_view'
  | 'constraint_edit'
  | 'custom_routing_bom'
  | 'plan_batches'
  | 'shift_plan'
  | 'day_plan'
  | 'quantity_update'
  | 'metrics_constraint'
  | 'planning_workspace'
  | 'planning_actions'
  | 'flags_bom_route'
  | 'flags_material'
  | 'hold_resume';

/**
 * Exact Section 16.1 matrix.
 * E = view and edit, V = view only, - = hidden / 403 Forbidden.
 */
export const PERMISSION_MATRIX: Record<Capability, Record<Role, AccessLevel>> = {
  dashboard:            { Admin: 'V', Planner: 'V', Supervisor: 'V', Operator: '-', Store: 'V', Purchase: 'V', Sales: 'V', Finance: 'V', Mgmt: 'V' },
  capital:              { Admin: 'V', Planner: '-', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: 'V', Mgmt: 'V' },
  machine_view:         { Admin: 'E', Planner: 'E', Supervisor: 'E', Operator: '-', Store: 'V', Purchase: '-', Sales: '-', Finance: '-', Mgmt: 'V' },
  order_view:           { Admin: 'E', Planner: 'E', Supervisor: 'V', Operator: '-', Store: 'V', Purchase: 'V', Sales: 'E', Finance: 'V', Mgmt: 'V' },
  schedule_board:       { Admin: 'E', Planner: 'E', Supervisor: 'V', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: 'V' },
  orders_edit:          { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: 'E', Finance: '-', Mgmt: '-' },
  order_confirm:        { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: 'E', Finance: '-', Mgmt: '-' },
  order_control:        { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  record_despatch:      { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: 'E', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  close_order:          { Admin: 'E', Planner: '-', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: 'E', Mgmt: '-' },
  materials:            { Admin: 'V', Planner: 'V', Supervisor: 'V', Operator: '-', Store: 'E', Purchase: 'E', Sales: '-', Finance: 'V', Mgmt: 'V' },
  stock_adjust:         { Admin: 'E', Planner: '-', Supervisor: '-', Operator: '-', Store: 'E', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  purchase_request:     { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: 'E', Purchase: 'E', Sales: '-', Finance: '-', Mgmt: '-' },
  purchase_process:     { Admin: 'E', Planner: '-', Supervisor: '-', Operator: '-', Store: '-', Purchase: 'E', Sales: '-', Finance: '-', Mgmt: '-' },
  people:               { Admin: 'E', Planner: 'E', Supervisor: 'V', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: 'V' },
  leave_entry:          { Admin: 'E', Planner: 'E', Supervisor: 'E', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  metrics:              { Admin: 'V', Planner: 'V', Supervisor: 'V', Operator: '-', Store: '-', Purchase: '-', Sales: 'V', Finance: 'V', Mgmt: 'V' },
  masters_commercial:   { Admin: 'E', Planner: 'E', Supervisor: 'V', Operator: '-', Store: 'V', Purchase: 'V', Sales: 'V', Finance: 'V', Mgmt: 'V' },
  masters_plant:        { Admin: 'E', Planner: 'E', Supervisor: 'V', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: 'V' },
  masters_templates:    { Admin: 'E', Planner: 'E', Supervisor: 'V', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: 'V' },
  alerts:               { Admin: 'E', Planner: 'E', Supervisor: 'E', Operator: '-', Store: 'E', Purchase: 'E', Sales: 'E', Finance: 'V', Mgmt: 'V' },
  settings_users:       { Admin: 'E', Planner: '-', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  audit_log:            { Admin: 'V', Planner: '-', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: 'V', Mgmt: '-' },
  operator_floor:       { Admin: 'E', Planner: 'E', Supervisor: 'E', Operator: 'E', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  constraint_view:      { Admin: 'V', Planner: 'V', Supervisor: 'V', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: 'V' },
  constraint_edit:      { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  custom_routing_bom:   { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: 'V', Finance: '-', Mgmt: '-' },
  plan_batches:         { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  shift_plan:           { Admin: 'E', Planner: 'E', Supervisor: 'E', Operator: '-', Store: 'V', Purchase: '-', Sales: '-', Finance: '-', Mgmt: 'V' },
  day_plan:             { Admin: 'E', Planner: 'E', Supervisor: 'E', Operator: '-', Store: 'V', Purchase: '-', Sales: '-', Finance: '-', Mgmt: 'V' },
  quantity_update:      { Admin: 'E', Planner: 'E', Supervisor: 'E', Operator: 'E', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  metrics_constraint:   { Admin: 'V', Planner: 'V', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: 'V', Mgmt: 'V' },
  planning_workspace:   { Admin: 'E', Planner: 'E', Supervisor: 'V', Operator: '-', Store: 'V', Purchase: 'V', Sales: 'V', Finance: '-', Mgmt: 'V' },
  planning_actions:     { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: '-', Finance: '-', Mgmt: '-' },
  flags_bom_route:      { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: 'E', Finance: '-', Mgmt: '-' },
  flags_material:       { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: 'E', Sales: '-', Finance: '-', Mgmt: '-' },
  hold_resume:          { Admin: 'E', Planner: 'E', Supervisor: '-', Operator: '-', Store: '-', Purchase: '-', Sales: 'E', Finance: '-', Mgmt: '-' },
};

export function getAccess(role: Role, capability: Capability): AccessLevel {
  return PERMISSION_MATRIX[capability]?.[role] ?? '-';
}

export function canView(role: Role, capability: Capability): boolean {
  const level = getAccess(role, capability);
  return level === 'V' || level === 'E';
}

export function canEdit(role: Role, capability: Capability): boolean {
  return getAccess(role, capability) === 'E';
}
