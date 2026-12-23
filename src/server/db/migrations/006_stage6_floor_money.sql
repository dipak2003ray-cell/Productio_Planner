-- Stage 6 migration: Shop Floor, Despatch Counters & Versioning, Daily Capital Snapshots.
-- Zero business seed rows.

-- 1. Despatches optimistic locking & atomic yearly numbering DSP-YYYY-NNNN (Section 10.6, F.11)
ALTER TABLE despatches
  ADD COLUMN IF NOT EXISTS version INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS despatch_number_counters (
  year INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. Progress logs additions (pause reason & batch index for operator flow / capital)
ALTER TABLE progress_logs
  ADD COLUMN IF NOT EXISTS pause_reason VARCHAR(60),
  ADD COLUMN IF NOT EXISTS batch_id UUID REFERENCES batches(id);

CREATE INDEX IF NOT EXISTS ix_progress_logs_op_at
  ON progress_logs (operation_id, at ASC) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS ix_despatch_lines_batch
  ON despatch_lines (batch_id) WHERE is_active = true;

-- 3. Operator problem reports log (Section 16.2, links to Alert A15 & optional Breakdown downtime)
CREATE TABLE IF NOT EXISTS floor_problem_reports (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  operation_id UUID NOT NULL REFERENCES operations(id),
  machine_id UUID REFERENCES machines(id),
  employee_id UUID REFERENCES employees(id),
  problem_type TEXT NOT NULL CHECK (problem_type IN ('Machine breakdown', 'Material missing', 'Quality issue', 'Need help')),
  machine_stopped BOOLEAN NOT NULL DEFAULT false,
  downtime_id UUID REFERENCES machine_downtime(id),
  note TEXT,
  reported_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE INDEX IF NOT EXISTS ix_floor_problem_reports_op
  ON floor_problem_reports (operation_id, reported_at DESC) WHERE is_active = true;

-- 4. Daily capital snapshot table (Section 13.3, 00:30 IST job + Admin Recompute history)
CREATE TABLE IF NOT EXISTS capital_daily (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id UUID NOT NULL REFERENCES orders(id),
  snap_date DATE NOT NULL,
  rm_paise BIGINT NOT NULL DEFAULT 0,
  conv_paise BIGINT NOT NULL DEFAULT 0,
  despatched_paise BIGINT NOT NULL DEFAULT 0,
  blocked_paise BIGINT NOT NULL DEFAULT 0,
  fg_waiting_paise BIGINT NOT NULL DEFAULT 0,
  wip_paise BIGINT NOT NULL DEFAULT 0,
  idle_rm_paise BIGINT NOT NULL DEFAULT 0,
  advance_paise BIGINT NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_capital_daily_order_date_active
  ON capital_daily (order_id, snap_date) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS ix_capital_daily_date
  ON capital_daily (snap_date) WHERE is_active = true;

INSERT INTO schema_migrations (version)
VALUES ('006_stage6_floor_money')
ON CONFLICT (version) DO NOTHING;
