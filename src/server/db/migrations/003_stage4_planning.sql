-- Stage 4 migration: Proposals, planning saves (undo), scenario publish metadata, and performance indexes.
-- Zero business seed rows.

ALTER TABLE scenarios
  ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS live_snapshot_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS live_snapshot_hash TEXT;

CREATE TABLE IF NOT EXISTS proposals (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  scenario_id UUID NOT NULL REFERENCES scenarios(id),
  user_id UUID NOT NULL REFERENCES users(id),
  mode TEXT NOT NULL CHECK (mode IN ('machine', 'division', 'order')),
  machine_id UUID REFERENCES machines(id),
  window_from DATE NOT NULL,
  window_to DATE NOT NULL,
  status TEXT NOT NULL DEFAULT 'ready' CHECK (status IN ('running', 'ready', 'saved', 'expired', 'cancelled')),
  expires_at TIMESTAMPTZ NOT NULL,
  options JSONB NOT NULL DEFAULT '{}'::jsonb,
  summary JSONB NOT NULL DEFAULT '{}'::jsonb,
  load_by_group JSONB NOT NULL DEFAULT '[]'::jsonb,
  not_placed JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE TABLE IF NOT EXISTS proposal_items (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id UUID NOT NULL REFERENCES proposals(id) ON DELETE CASCADE,
  operation_id UUID NOT NULL REFERENCES operations(id),
  order_no VARCHAR(30) NOT NULL,
  batch_code VARCHAR(40) NOT NULL,
  machine_id UUID NOT NULL REFERENCES machines(id),
  planned_start TIMESTAMPTZ NOT NULL,
  planned_end TIMESTAMPTZ NOT NULL,
  operator_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  why_text TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT 'suggested' CHECK (source IN ('suggested', 'manual')),
  included BOOLEAN NOT NULL DEFAULT true,
  sequence INTEGER NOT NULL DEFAULT 1,
  late BOOLEAN NOT NULL DEFAULT false,
  zone TEXT,
  warnings JSONB NOT NULL DEFAULT '[]'::jsonb,
  op_updated_at TIMESTAMPTZ,
  start_no_earlier_than TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ix_proposal_items_proposal ON proposal_items (proposal_id, sequence);

CREATE TABLE IF NOT EXISTS planning_saves (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  proposal_id UUID REFERENCES proposals(id),
  scenario_id UUID NOT NULL REFERENCES scenarios(id),
  user_id UUID NOT NULL REFERENCES users(id),
  machine_id UUID REFERENCES machines(id),
  saved_operation_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  previous_state JSONB NOT NULL DEFAULT '[]'::jsonb,
  undone_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS ix_planning_saves_user_created ON planning_saves (user_id, created_at DESC) WHERE is_active = true AND undone_at IS NULL;

-- Performance indexes for 5,000+ operations on Gantt, Machine View, Order View & Schedule Board (Section 17.4)
CREATE INDEX IF NOT EXISTS ix_op_sched_scen_mach_time
  ON operation_schedules (scenario_id, machine_id, planned_start, planned_end)
  WHERE is_active = true;
CREATE INDEX IF NOT EXISTS ix_op_sched_scen_time
  ON operation_schedules (scenario_id, planned_start, planned_end)
  WHERE is_active = true;
CREATE INDEX IF NOT EXISTS ix_operations_status_group
  ON operations (status, machine_group_id)
  WHERE is_active = true;
CREATE INDEX IF NOT EXISTS ix_operations_batch
  ON operations (batch_id)
  WHERE is_active = true;
CREATE INDEX IF NOT EXISTS ix_assignments_scen_op
  ON assignments (scenario_id, operation_id)
  WHERE is_active = true;
CREATE INDEX IF NOT EXISTS ix_assignments_scen_emp
  ON assignments (scenario_id, employee_id)
  WHERE is_active = true AND employee_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_jobs_queue_status_created
  ON jobs_queue (status, job_type, created_at DESC);

INSERT INTO schema_migrations (version)
VALUES ('003_stage4_planning')
ON CONFLICT (version) DO NOTHING;
