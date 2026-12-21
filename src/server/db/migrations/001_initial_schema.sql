-- Production Planner Schema Migration 001 (Specification v1.3, Section 4 + 22/24/26/27/30/31)
-- Overrides recorded:
--   - PostgreSQL via DATABASE_URL; no Redis (jobs_queue table instead).
--   - solver_enabled default is false (CP-SAT is not built).
--   - Section 4.13 duplicate rows resolved using each table's defining section (22.2, 22.5, 22.6, 22.9, 24.1, 26.7, 27.1, 30.13, 31.5).
--   - STRICT ZERO SEED DATA: only fixed schema, the Live scenario pointer, and Section 14.5 Setting defaults are inserted.

CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS btree_gist;

-- Migration tracking
CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ============================================================
-- 1. Core organisation & calendars (4.6, 27.1, 26.7)
-- ============================================================
CREATE TABLE IF NOT EXISTS divisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_divisions_code_active ON divisions (UPPER(code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS shift_calendars (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_shift_calendars_code_active ON shift_calendars (UPPER(code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS shifts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  calendar_id UUID NOT NULL REFERENCES shift_calendars(id),
  shift_code VARCHAR(5) NOT NULL,
  weekday SMALLINT NOT NULL CHECK (weekday BETWEEN 0 AND 6),
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_shifts_cal_day_code_active ON shifts (calendar_id, weekday, UPPER(shift_code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS shift_breaks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  shift_id UUID NOT NULL REFERENCES shifts(id) ON DELETE CASCADE,
  break_start TIME NOT NULL,
  break_end TIME NOT NULL,
  paid BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS holidays (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  calendar_id UUID NOT NULL REFERENCES shift_calendars(id) ON DELETE CASCADE,
  holiday_date DATE NOT NULL,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_holidays_cal_date_active ON holidays (calendar_id, holiday_date) WHERE is_active = true;

-- ============================================================
-- 2. Skills, departments, employees, users & auth (4.7, 14.4, 27.1)
-- ============================================================
CREATE TABLE IF NOT EXISTS skills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_skills_code_active ON skills (UPPER(code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS departments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  division_id UUID REFERENCES divisions(id),
  supervisor_employee_id UUID,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_departments_code_active ON departments (UPPER(code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS employees (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  division_id UUID REFERENCES divisions(id),
  department_id UUID REFERENCES departments(id),
  calendar_id UUID NOT NULL REFERENCES shift_calendars(id),
  hourly_cost_paise INTEGER NOT NULL DEFAULT 0 CHECK (hourly_cost_paise >= 0),
  phone VARCHAR(15),
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive')),
  is_supervisor BOOLEAN NOT NULL DEFAULT false,
  supervisor_id UUID REFERENCES employees(id),
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_employees_code_active ON employees (UPPER(code)) WHERE is_active = true;

ALTER TABLE departments
  DROP CONSTRAINT IF EXISTS fk_departments_supervisor;
ALTER TABLE departments
  ADD CONSTRAINT fk_departments_supervisor
  FOREIGN KEY (supervisor_employee_id) REFERENCES employees(id);

CREATE TABLE IF NOT EXISTS employee_skills (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NOT NULL REFERENCES employees(id),
  skill_id UUID NOT NULL REFERENCES skills(id),
  level SMALLINT NOT NULL CHECK (level BETWEEN 1 AND 3),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_employee_skills_active ON employee_skills (employee_id, skill_id) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS leaves (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  employee_id UUID NOT NULL REFERENCES employees(id),
  from_date DATE NOT NULL,
  to_date DATE NOT NULL CHECK (to_date >= from_date),
  leave_type TEXT NOT NULL CHECK (leave_type IN ('Planned leave', 'Sick', 'Absent')),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS skill_pool_headcounts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  calendar_id UUID NOT NULL REFERENCES shift_calendars(id),
  shift_code VARCHAR(5) NOT NULL,
  weekday SMALLINT CHECK (weekday IS NULL OR weekday BETWEEN 0 AND 6),
  skill_id UUID NOT NULL REFERENCES skills(id),
  headcount INTEGER NOT NULL CHECK (headcount >= 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_pool_headcount_active
  ON skill_pool_headcounts (calendar_id, UPPER(shift_code), COALESCE(weekday, -1), skill_id)
  WHERE is_active = true;

CREATE TABLE IF NOT EXISTS pool_adjustments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  adj_date DATE NOT NULL,
  shift_code VARCHAR(5) NOT NULL,
  skill_id UUID NOT NULL REFERENCES skills(id),
  reduce_by INTEGER NOT NULL CHECK (reduce_by >= 0),
  reason VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  email TEXT NOT NULL,
  password_hash TEXT,
  role TEXT NOT NULL CHECK (role IN ('Admin', 'Planner', 'Supervisor', 'Operator', 'Store', 'Purchase', 'Sales', 'Finance', 'Mgmt')),
  division_scope UUID[] NOT NULL DEFAULT '{}',
  employee_id UUID REFERENCES employees(id),
  operator_language VARCHAR(5) NOT NULL DEFAULT 'en' CHECK (operator_language IN ('en', 'hi', 'bn')),
  status TEXT NOT NULL DEFAULT 'Active' CHECK (status IN ('Active', 'Inactive')),
  failed_login_attempts INTEGER NOT NULL DEFAULT 0,
  locked_until TIMESTAMPTZ,
  last_login_at TIMESTAMPTZ,
  menu_collapsed BOOLEAN NOT NULL DEFAULT false,
  invite_token_hash TEXT,
  invite_expires_at TIMESTAMPTZ,
  reset_token_hash TEXT,
  reset_expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_users_email_active ON users (LOWER(email)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_activity_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS ix_sessions_user ON sessions (user_id) WHERE revoked_at IS NULL;

-- ============================================================
-- 3. Customers, items & price lists (4.1, 4.2, 17.7)
-- ============================================================
CREATE TABLE IF NOT EXISTS customers (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(20) NOT NULL,
  name VARCHAR(120) NOT NULL,
  city VARCHAR(60),
  priority_class CHAR(1) NOT NULL DEFAULT 'B' CHECK (priority_class IN ('A', 'B', 'C')),
  payment_terms_days INTEGER NOT NULL DEFAULT 30 CHECK (payment_terms_days BETWEEN 0 AND 365),
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_customers_code_active ON customers (UPPER(code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(30) NOT NULL,
  name VARCHAR(150) NOT NULL,
  item_type TEXT NOT NULL CHECK (item_type IN ('FG', 'SFG', 'RM')),
  division_id UUID REFERENCES divisions(id),
  product_family VARCHAR(60),
  uom TEXT NOT NULL CHECK (uom IN ('kg', 'nos', 'm', 'sqm', 'set', 'ltr')),
  std_cost_paise BIGINT NOT NULL DEFAULT 0 CHECK (std_cost_paise >= 0),
  lead_time_buffer_min INTEGER NOT NULL DEFAULT 0 CHECK (lead_time_buffer_min >= 0),
  min_batch_qty NUMERIC(14,3) CHECK (min_batch_qty IS NULL OR min_batch_qty > 0),
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT ck_items_fg_division CHECK (item_type = 'RM' OR division_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_items_code_active ON items (UPPER(code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS price_lists (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  customer_id UUID REFERENCES customers(id),
  item_id UUID NOT NULL REFERENCES items(id),
  unit_price_paise BIGINT NOT NULL CHECK (unit_price_paise >= 0),
  valid_from DATE,
  valid_to DATE,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

-- ============================================================
-- 4. Machine groups, machines, downtime, calendar exceptions, committed load (4.5, 26.7)
-- ============================================================
CREATE TABLE IF NOT EXISTS machine_groups (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code TEXT NOT NULL,
  name TEXT NOT NULL,
  division_id UUID REFERENCES divisions(id),
  setup_by_family BOOLEAN NOT NULL DEFAULT false,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_machine_groups_code_active ON machine_groups (UPPER(code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS machines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(20) NOT NULL,
  name VARCHAR(80) NOT NULL,
  machine_group_id UUID NOT NULL REFERENCES machine_groups(id),
  department_id UUID NOT NULL REFERENCES departments(id),
  calendar_id UUID NOT NULL REFERENCES shift_calendars(id),
  speed_factor NUMERIC(4,2) NOT NULL DEFAULT 1.00 CHECK (speed_factor > 0),
  oee_pct NUMERIC(5,2) NOT NULL DEFAULT 100.00 CHECK (oee_pct > 0 AND oee_pct <= 100),
  info_skill_id UUID REFERENCES skills(id),
  hourly_cost_paise INTEGER NOT NULL DEFAULT 0 CHECK (hourly_cost_paise >= 0),
  status TEXT NOT NULL DEFAULT 'Available' CHECK (status IN ('Available', 'Under maintenance', 'Retired')),
  location VARCHAR(60),
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_machines_code_active ON machines (UPPER(code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS machine_downtime (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  machine_id UUID NOT NULL REFERENCES machines(id),
  start_at TIMESTAMPTZ NOT NULL,
  end_at TIMESTAMPTZ NOT NULL CHECK (end_at > start_at),
  reason TEXT NOT NULL CHECK (reason IN ('Breakdown', 'Planned maintenance', 'Power cut', 'No operator', 'Other')),
  note VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS committed_loads (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  machine_group_id UUID NOT NULL REFERENCES machine_groups(id),
  from_date DATE NOT NULL,
  to_date DATE NOT NULL CHECK (to_date >= from_date),
  hours NUMERIC(10,2) NOT NULL CHECK (hours > 0),
  note VARCHAR(200),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS calendar_exceptions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  machine_id UUID REFERENCES machines(id),
  machine_group_id UUID REFERENCES machine_groups(id),
  exception_date DATE NOT NULL,
  start_time TIME NOT NULL,
  end_time TIME NOT NULL,
  exception_type TEXT NOT NULL CHECK (exception_type IN ('Extra time', 'Closed')),
  reason VARCHAR(100) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT ck_cal_exc_one_target CHECK ((machine_id IS NOT NULL) <> (machine_group_id IS NOT NULL))
);

-- ============================================================
-- 5. Routings, routing templates, step crew & stage-wise BOM (22.2, 22.5, 22.9, 24.1)
-- ============================================================
CREATE TABLE IF NOT EXISTS routing_templates (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  code VARCHAR(30) NOT NULL,
  name VARCHAR(120) NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_routing_templates_code_active ON routing_templates (UPPER(code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS routing_steps (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type TEXT NOT NULL CHECK (owner_type IN ('Item', 'OrderLine', 'Template')),
  owner_id UUID NOT NULL,
  step_code VARCHAR(10) NOT NULL,
  seq INTEGER NOT NULL,
  name VARCHAR(60) NOT NULL,
  machine_group_id UUID NOT NULL REFERENCES machine_groups(id),
  setup_min INTEGER NOT NULL DEFAULT 0 CHECK (setup_min >= 0),
  repeat_setup_min INTEGER NOT NULL DEFAULT 0 CHECK (repeat_setup_min >= 0 AND repeat_setup_min <= setup_min),
  setup_family VARCHAR(30),
  run_min_per_unit NUMERIC(10,3) NOT NULL CHECK (run_min_per_unit > 0),
  skill_id UUID REFERENCES skills(id),
  min_skill_level SMALLINT NOT NULL DEFAULT 1 CHECK (min_skill_level BETWEEN 1 AND 3),
  operators_needed INTEGER NOT NULL DEFAULT 1 CHECK (operators_needed >= 1),
  yield_pct NUMERIC(5,2) NOT NULL DEFAULT 100.00 CHECK (yield_pct > 0 AND yield_pct <= 100),
  output_item_id UUID REFERENCES items(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_routing_steps_owner_code_active
  ON routing_steps (owner_type, owner_id, UPPER(step_code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS routing_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type TEXT NOT NULL CHECK (owner_type IN ('Item', 'OrderLine', 'Template')),
  owner_id UUID NOT NULL,
  predecessor_step VARCHAR(10) NOT NULL,
  successor_step VARCHAR(10) NOT NULL CHECK (successor_step <> predecessor_step),
  link_type TEXT NOT NULL DEFAULT 'FS' CHECK (link_type IN ('FS', 'SS', 'FF', 'OVERLAP', 'SS_FF')),
  lag_min INTEGER NOT NULL DEFAULT 0 CHECK (lag_min >= 0),
  lag_basis TEXT NOT NULL DEFAULT 'Working' CHECK (lag_basis IN ('Working', 'Elapsed')),
  transfer_mode TEXT CHECK (transfer_mode IS NULL OR transfer_mode IN ('After units', 'After percent', 'End of each shift')),
  transfer_qty NUMERIC(14,3) CHECK (transfer_qty IS NULL OR transfer_qty > 0),
  transfer_pct NUMERIC(5,2) CHECK (transfer_pct IS NULL OR (transfer_pct >= 1 AND transfer_pct <= 99)),
  ff_lag_min NUMERIC(8,2) CHECK (ff_lag_min IS NULL OR ff_lag_min >= 0),
  release_set_qty NUMERIC(14,3) CHECK (release_set_qty IS NULL OR release_set_qty > 0),
  qty_ratio NUMERIC(8,4) NOT NULL DEFAULT 1.0000 CHECK (qty_ratio > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_routing_links_pair_active
  ON routing_links (owner_type, owner_id, UPPER(predecessor_step), UPPER(successor_step)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS step_crew (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type TEXT NOT NULL CHECK (owner_type IN ('Item', 'OrderLine', 'Template')),
  owner_id UUID NOT NULL,
  step_code VARCHAR(10) NOT NULL,
  skill_id UUID NOT NULL REFERENCES skills(id),
  role TEXT NOT NULL CHECK (role IN ('Operator', 'Helper')),
  count INTEGER NOT NULL CHECK (count >= 1),
  min_skill_level SMALLINT NOT NULL DEFAULT 1 CHECK (min_skill_level BETWEEN 1 AND 3),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_step_crew_unique_active
  ON step_crew (owner_type, owner_id, UPPER(step_code), skill_id, role) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS bom_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_type TEXT NOT NULL CHECK (owner_type IN ('Item', 'OrderLine')),
  owner_id UUID NOT NULL,
  step_code VARCHAR(10) NOT NULL,
  material_item_id UUID NOT NULL REFERENCES items(id),
  qty_per_unit NUMERIC(14,4) NOT NULL CHECK (qty_per_unit > 0),
  scrap_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00 CHECK (scrap_pct >= 0),
  supply TEXT NOT NULL DEFAULT 'Stock' CHECK (supply IN ('Stock', 'Earlier step')),
  from_step_code VARCHAR(10),
  issue_timing TEXT NOT NULL DEFAULT 'At step start' CHECK (issue_timing IN ('At step start', 'In daily lots')),
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_bom_lines_unique_active
  ON bom_lines (owner_type, owner_id, UPPER(step_code), material_item_id) WHERE is_active = true;

-- ============================================================
-- 6. Stock & expected purchases (4.8)
-- ============================================================
CREATE TABLE IF NOT EXISTS stock_balances (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id UUID NOT NULL REFERENCES items(id),
  store VARCHAR(40) NOT NULL,
  on_hand_qty NUMERIC(14,3) NOT NULL DEFAULT 0 CHECK (on_hand_qty >= 0),
  as_of TIMESTAMPTZ NOT NULL DEFAULT now(),
  avg_cost_paise BIGINT NOT NULL DEFAULT 0 CHECK (avg_cost_paise >= 0),
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_stock_balances_item_store_active
  ON stock_balances (item_id, UPPER(store)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS purchase_receipts_expected (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id UUID NOT NULL REFERENCES items(id),
  po_no VARCHAR(30) NOT NULL,
  supplier VARCHAR(100) NOT NULL,
  qty NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  expected_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Received', 'Cancelled')),
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

-- ============================================================
-- 7. Scenarios, orders, jobs, batches, operations & exclusion constraint (4.9-4.12, 22.6, 30.13)
-- ============================================================
CREATE TABLE IF NOT EXISTS scenarios (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name VARCHAR(40) NOT NULL,
  is_live BOOLEAN NOT NULL DEFAULT false,
  based_on_scenario_id UUID REFERENCES scenarios(id),
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_scenarios_name_active ON scenarios (LOWER(name)) WHERE is_active = true;
CREATE UNIQUE INDEX IF NOT EXISTS ux_scenarios_single_live ON scenarios (is_live) WHERE is_live = true AND is_active = true;

CREATE TABLE IF NOT EXISTS orders (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_no VARCHAR(30) NOT NULL,
  customer_id UUID NOT NULL REFERENCES customers(id),
  customer_po_no VARCHAR(40),
  order_date DATE NOT NULL,
  confirmed_at TIMESTAMPTZ,
  division_id UUID NOT NULL REFERENCES divisions(id),
  priority TEXT NOT NULL DEFAULT 'Normal' CHECK (priority IN ('Urgent', 'High', 'Normal', 'Low')),
  status TEXT NOT NULL DEFAULT 'Draft' CHECK (status IN ('Draft', 'Confirmed', 'On hold', 'Released', 'In production', 'Completed', 'Partly despatched', 'Despatched', 'Closed', 'Cancelled')),
  advance_received_paise BIGINT NOT NULL DEFAULT 0 CHECK (advance_received_paise >= 0),
  remarks VARCHAR(500),
  order_type TEXT NOT NULL DEFAULT 'Regular' CHECK (order_type IN ('Regular', 'Custom')),
  hold_reason TEXT CHECK (hold_reason IS NULL OR hold_reason IN ('customer_request', 'payment_pending', 'drawing_awaited', 'material_awaited', 'other')),
  hold_note VARCHAR(200),
  hold_until TIMESTAMPTZ,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_orders_no_active ON orders (UPPER(order_no)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS order_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id),
  line_no INTEGER NOT NULL CHECK (line_no >= 1),
  item_id UUID NOT NULL REFERENCES items(id),
  qty NUMERIC(12,3) NOT NULL CHECK (qty > 0),
  uom TEXT NOT NULL CHECK (uom IN ('kg', 'nos', 'm', 'sqm', 'set', 'ltr')),
  due_date DATE NOT NULL,
  unit_price_paise BIGINT CHECK (unit_price_paise IS NULL OR unit_price_paise >= 0),
  status TEXT NOT NULL DEFAULT 'Draft',
  delivery_mode TEXT NOT NULL DEFAULT 'Single' CHECK (delivery_mode IN ('Single', 'Fixed batch size', 'Number of batches', 'Custom schedule')),
  batch_size NUMERIC(12,3),
  batch_count INTEGER,
  bom_pending BOOLEAN NOT NULL DEFAULT false,
  bom_pending_source TEXT CHECK (bom_pending_source IS NULL OR bom_pending_source IN ('auto', 'manual')),
  bom_pending_note VARCHAR(200),
  bom_expected_date DATE,
  route_pending BOOLEAN NOT NULL DEFAULT false,
  route_pending_source TEXT CHECK (route_pending_source IS NULL OR route_pending_source IN ('auto', 'manual')),
  route_pending_note VARCHAR(200),
  route_expected_date DATE,
  material_shortage_manual BOOLEAN NOT NULL DEFAULT false,
  material_shortage_note VARCHAR(200),
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_order_lines_active ON order_lines (order_id, line_no) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS order_flag_events (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id),
  order_line_id UUID REFERENCES order_lines(id),
  flag TEXT NOT NULL,
  source TEXT NOT NULL CHECK (source IN ('auto', 'manual')),
  set_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  set_by UUID REFERENCES users(id),
  cleared_at TIMESTAMPTZ,
  end_reason TEXT,
  note VARCHAR(200),
  expected_date DATE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS jobs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_no VARCHAR(30) NOT NULL,
  order_line_id UUID NOT NULL REFERENCES order_lines(id),
  qty NUMERIC(12,3) NOT NULL CHECK (qty > 0),
  status TEXT NOT NULL DEFAULT 'Planned',
  released_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ,
  due_date DATE NOT NULL,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_jobs_no_active ON jobs (UPPER(job_no)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS job_routing_steps_snapshot (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES jobs(id),
  step_code VARCHAR(10) NOT NULL,
  seq INTEGER NOT NULL,
  name VARCHAR(60) NOT NULL,
  machine_group_id UUID NOT NULL REFERENCES machine_groups(id),
  setup_min INTEGER NOT NULL DEFAULT 0,
  repeat_setup_min INTEGER NOT NULL DEFAULT 0,
  setup_family VARCHAR(30),
  run_min_per_unit NUMERIC(10,3) NOT NULL,
  yield_pct NUMERIC(5,2) NOT NULL DEFAULT 100.00,
  output_item_id UUID REFERENCES items(id),
  crew_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS job_routing_links_snapshot (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES jobs(id),
  predecessor_step VARCHAR(10) NOT NULL,
  successor_step VARCHAR(10) NOT NULL,
  link_type TEXT NOT NULL,
  lag_min INTEGER NOT NULL DEFAULT 0,
  lag_basis TEXT NOT NULL DEFAULT 'Working',
  transfer_mode TEXT,
  transfer_qty NUMERIC(14,3),
  transfer_pct NUMERIC(5,2),
  ff_lag_min NUMERIC(8,2),
  release_set_qty NUMERIC(14,3),
  qty_ratio NUMERIC(8,4) NOT NULL DEFAULT 1.0000,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS job_bom_snapshot (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES jobs(id),
  step_code VARCHAR(10) NOT NULL,
  material_item_id UUID NOT NULL REFERENCES items(id),
  qty_per_unit NUMERIC(14,4) NOT NULL,
  scrap_pct NUMERIC(5,2) NOT NULL DEFAULT 0.00,
  supply TEXT NOT NULL,
  from_step_code VARCHAR(10),
  issue_timing TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS batches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES jobs(id),
  batch_no INTEGER NOT NULL CHECK (batch_no >= 1),
  batch_code VARCHAR(40) NOT NULL,
  qty NUMERIC(12,3) NOT NULL CHECK (qty > 0),
  due_date DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'Planned' CHECK (status IN ('Planned', 'Released', 'In progress', 'Completed', 'Partly despatched', 'Despatched', 'Cancelled')),
  planned_release_date TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_batches_job_no_active ON batches (job_id, batch_no) WHERE is_active = true;
CREATE UNIQUE INDEX IF NOT EXISTS ux_batches_code_active ON batches (UPPER(batch_code)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS operations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES batches(id),
  step_code VARCHAR(10) NOT NULL,
  routing_seq INTEGER NOT NULL,
  name VARCHAR(60) NOT NULL,
  machine_group_id UUID NOT NULL REFERENCES machine_groups(id),
  department_id UUID REFERENCES departments(id),
  planned_minutes INTEGER NOT NULL DEFAULT 0 CHECK (planned_minutes >= 0),
  input_qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  output_qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  setup_family VARCHAR(30),
  setup_applied_min INTEGER NOT NULL DEFAULT 0,
  waiting_min INTEGER NOT NULL DEFAULT 0,
  operators_needed INTEGER NOT NULL DEFAULT 1,
  crew_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  actual_start TIMESTAMPTZ,
  actual_end TIMESTAMPTZ,
  actual_minutes INTEGER,
  qty_done NUMERIC(14,3) NOT NULL DEFAULT 0,
  qty_scrap NUMERIC(14,3) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Unscheduled' CHECK (status IN ('Unscheduled', 'Scheduled', 'Ready', 'Running', 'Paused', 'Completed', 'Cancelled')),
  split_group_id UUID,
  part_no INTEGER,
  plan_source TEXT CHECK (plan_source IS NULL OR plan_source IN ('suggested', 'manual', 'auto_plan', 'release')),
  planned_by UUID REFERENCES users(id),
  planned_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

-- Per-scenario schedule row WITH machine time-range exclusion constraint (Section 4.9, 19)
CREATE TABLE IF NOT EXISTS operation_schedules (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL REFERENCES operations(id),
  scenario_id UUID NOT NULL REFERENCES scenarios(id),
  machine_id UUID REFERENCES machines(id),
  planned_start TIMESTAMPTZ,
  planned_end TIMESTAMPTZ,
  locked BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true,
  CONSTRAINT ck_op_sched_range CHECK (planned_start IS NULL OR planned_end IS NULL OR planned_end > planned_start),
  CONSTRAINT ex_op_sched_no_machine_overlap
    EXCLUDE USING gist (
      scenario_id WITH =,
      machine_id WITH =,
      tstzrange(planned_start, planned_end, '[)') WITH &&
    )
    WHERE (is_active = true AND machine_id IS NOT NULL AND planned_start IS NOT NULL AND planned_end IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_op_sched_op_scen_active ON operation_schedules (operation_id, scenario_id) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS operation_links (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id UUID NOT NULL REFERENCES batches(id),
  predecessor_operation_id UUID NOT NULL REFERENCES operations(id),
  successor_operation_id UUID NOT NULL REFERENCES operations(id),
  link_type TEXT NOT NULL CHECK (link_type IN ('FS', 'SS', 'FF', 'OVERLAP', 'SS_FF')),
  lag_min INTEGER NOT NULL DEFAULT 0,
  lag_basis TEXT NOT NULL DEFAULT 'Working',
  transfer_mode TEXT,
  transfer_qty NUMERIC(14,3),
  transfer_pct NUMERIC(5,2),
  ff_lag_min NUMERIC(8,2),
  release_set_qty NUMERIC(14,3),
  qty_ratio NUMERIC(8,4) NOT NULL DEFAULT 1.0000,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL REFERENCES operations(id),
  scenario_id UUID NOT NULL REFERENCES scenarios(id),
  skill_id UUID NOT NULL REFERENCES skills(id),
  role TEXT NOT NULL CHECK (role IN ('Operator', 'Helper')),
  headcount INTEGER NOT NULL DEFAULT 1 CHECK (headcount >= 1),
  shift_code VARCHAR(5),
  employee_id UUID REFERENCES employees(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

-- ============================================================
-- 8. Material requirements, issues, progress & despatch (4.10, 4.11)
-- ============================================================
CREATE TABLE IF NOT EXISTS material_requirements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES jobs(id),
  batch_id UUID NOT NULL REFERENCES batches(id),
  step_code VARCHAR(10) NOT NULL,
  rm_item_id UUID NOT NULL REFERENCES items(id),
  required_qty NUMERIC(14,3) NOT NULL CHECK (required_qty >= 0),
  needed_by TIMESTAMPTZ,
  issue_timing TEXT NOT NULL DEFAULT 'At step start' CHECK (issue_timing IN ('At step start', 'In daily lots')),
  allocated_qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  issued_qty NUMERIC(14,3) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'Short' CHECK (status IN ('Covered', 'Covered by incoming', 'Short', 'Issued')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS material_issues (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_id UUID NOT NULL REFERENCES jobs(id),
  batch_id UUID NOT NULL REFERENCES batches(id),
  rm_item_id UUID NOT NULL REFERENCES items(id),
  qty NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  issued_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  issued_by UUID REFERENCES users(id),
  cost_paise BIGINT NOT NULL DEFAULT 0,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS progress_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL REFERENCES operations(id),
  event TEXT NOT NULL CHECK (event IN ('Started', 'Paused', 'Resumed', 'Completed', 'Quantity update')),
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  employee_id UUID REFERENCES employees(id),
  qty_done NUMERIC(14,3) NOT NULL DEFAULT 0,
  qty_scrap NUMERIC(14,3) NOT NULL DEFAULT 0,
  note TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS despatches (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id),
  despatch_no VARCHAR(30) NOT NULL,
  despatch_date DATE NOT NULL,
  vehicle_no VARCHAR(20),
  note TEXT,
  external_system TEXT,
  external_id TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_despatches_no_active ON despatches (UPPER(despatch_no)) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS despatch_lines (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  despatch_id UUID NOT NULL REFERENCES despatches(id),
  order_line_id UUID NOT NULL REFERENCES order_lines(id),
  batch_id UUID NOT NULL REFERENCES batches(id),
  qty NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

-- ============================================================
-- 9. Alerts, audit log (append-only), settings, saved views, plan runs, planning sessions, jobs queue
-- ============================================================
CREATE TABLE IF NOT EXISTS alerts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_type VARCHAR(5) NOT NULL,
  severity TEXT NOT NULL CHECK (severity IN ('Info', 'Warning', 'Critical')),
  order_id UUID REFERENCES orders(id),
  job_id UUID REFERENCES jobs(id),
  machine_id UUID REFERENCES machines(id),
  message TEXT NOT NULL,
  raised_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  acknowledged_by UUID REFERENCES users(id),
  acknowledged_at TIMESTAMPTZ,
  resolved_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID REFERENCES users(id),
  at TIMESTAMPTZ NOT NULL DEFAULT now(),
  entity TEXT NOT NULL,
  entity_id TEXT,
  action TEXT NOT NULL CHECK (action IN ('Create', 'Update', 'Delete', 'Schedule', 'Login', 'Export')),
  before_json JSONB,
  after_json JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS ix_audit_logs_at ON audit_logs (at DESC);
CREATE INDEX IF NOT EXISTS ix_audit_logs_entity ON audit_logs (entity, at DESC);

-- Append-only enforcement on audit_logs (Section 19)
CREATE OR REPLACE FUNCTION prevent_audit_log_mutation()
RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'audit_logs is append-only and cannot be modified or deleted.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_logs_no_update ON audit_logs;
CREATE TRIGGER trg_audit_logs_no_update
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();

CREATE TABLE IF NOT EXISTS settings (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  key TEXT NOT NULL UNIQUE,
  value JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS saved_views (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  name VARCHAR(80) NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('schedule', 'planning_filter')),
  definition JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS plan_runs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  engine_version TEXT NOT NULL,
  input_hash TEXT NOT NULL,
  seed INTEGER NOT NULL DEFAULT 1,
  parameters JSONB NOT NULL DEFAULT '{}'::jsonb,
  gates JSONB NOT NULL DEFAULT '{}'::jsonb,
  fallback_used TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS planning_sessions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  scenario_id UUID NOT NULL REFERENCES scenarios(id),
  marks JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_planning_sessions_user_scen_active
  ON planning_sessions (user_id, scenario_id) WHERE is_active = true;

-- Database-backed background jobs queue (replaces Redis per MASTER_PROMPT override)
CREATE TABLE IF NOT EXISTS jobs_queue (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  job_type TEXT NOT NULL,
  idempotency_key TEXT UNIQUE,
  status TEXT NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
  payload JSONB NOT NULL DEFAULT '{}'::jsonb,
  result JSONB,
  error_message TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

-- ============================================================
-- 10. Minimal non-business system rows (Live scenario + 14.5 Settings defaults)
-- ============================================================
INSERT INTO scenarios (name, is_live, note)
SELECT 'Live', true, 'Live shop-floor schedule'
WHERE NOT EXISTS (SELECT 1 FROM scenarios WHERE is_live = true AND is_active = true);

INSERT INTO settings (key, value) VALUES
  ('snap_minutes', '15'::jsonb),
  ('planning_horizon_days', '28'::jsonb),
  ('frozen_window_hours', '24'::jsonb),
  ('at_risk_buffer_hours', '8'::jsonb),
  ('despatch_prep_days', '1'::jsonb),
  ('hold_keeps_slots', 'false'::jsonb),
  ('issue_lookahead_hours', '24'::jsonb),
  ('capital_cost_rate_pct', '12'::jsonb),
  ('fiscal_year_start_month', '4'::jsonb),
  ('otif_tolerance_days', '0'::jsonb),
  ('schedule_adherence_minutes', '60'::jsonb),
  ('low_cover_days', '7'::jsonb),
  ('w_late', '1000'::jsonb),
  ('w_material', '500'::jsonb),
  ('w_operators', '500'::jsonb),
  ('w_machine_change', '20'::jsonb),
  ('w_idle', '5'::jsonb),
  ('w_makespan', '1'::jsonb),
  ('optimiser_time_limit_sec', '30'::jsonb),
  ('session_timeout_hours', '12'::jsonb),
  ('alert_email_enabled', 'true'::jsonb),
  ('constraint_mode', '"Auto"'::jsonb),
  ('constraint_pinned_resource', '""'::jsonb),
  ('constraint_load_threshold_pct', '90'::jsonb),
  ('near_constraint_load_pct', '80'::jsonb),
  ('constraint_buffer_hours', '16'::jsonb),
  ('shipping_buffer_hours', '16'::jsonb),
  ('assembly_buffer_hours', '8'::jsonb),
  ('material_buffer_hours', '4'::jsonb),
  ('buffer_yellow_pct', '33'::jsonb),
  ('buffer_red_pct', '67'::jsonb),
  ('release_lead_working_days', '1'::jsonb),
  ('release_lookahead_days', '2'::jsonb),
  ('auto_release_batches', 'true'::jsonb),
  ('campaign_window_days', '3'::jsonb),
  ('constraint_priority_rule', '"Due date"'::jsonb),
  ('constraint_runs_through_breaks', 'false'::jsonb),
  ('min_transfer_qty', '1'::jsonb),
  ('w_setup', '10'::jsonb),
  ('w_constraint_idle', '200'::jsonb),
  ('proposal_horizon_days', '14'::jsonb),
  ('proposal_expiry_minutes', '60'::jsonb),
  ('proposal_time_limit_sec', '10'::jsonb),
  ('pending_alert_days', '3'::jsonb),
  ('machine_queue_order', '"constraint_first"'::jsonb),
  ('operator_mode', '"Pool"'::jsonb),
  ('min_split_lot_qty', '25'::jsonb),
  ('split_lot_by_family', '{}'::jsonb),
  ('split_min_gain_min', '15'::jsonb),
  ('split_show_gain_min', '60'::jsonb),
  ('w_wait_constraint', '10'::jsonb),
  ('w_wait', '2'::jsonb),
  ('solver_enabled', 'false'::jsonb),
  ('solver_deterministic', 'true'::jsonb),
  ('solver_random_seed', '1'::jsonb),
  ('solver_workers', '1'::jsonb),
  ('default_operator_language', '"en"'::jsonb),
  ('solver_tick_min', '15'::jsonb),
  ('setup_by_family_groups', '""'::jsonb)
ON CONFLICT (key) DO NOTHING;

INSERT INTO schema_migrations (version)
VALUES ('001_initial_schema')
ON CONFLICT (version) DO NOTHING;
