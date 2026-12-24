-- Stage 7 migration: Duration learning suggestions, Ask assistant conversations/messages,
-- and D11-scale performance indexes. Zero business seed rows.

-- 1. Duration learning suggestions (Section 15.3, nightly 01:00 IST)
CREATE TABLE IF NOT EXISTS duration_suggestions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  machine_id UUID NOT NULL REFERENCES machines(id),
  step_code TEXT NOT NULL,
  routing_step_name TEXT NOT NULL,
  completed_count INTEGER NOT NULL CHECK (completed_count >= 0),
  median_ratio NUMERIC(8,4) NOT NULL,
  current_speed_factor NUMERIC(4,2) NOT NULL,
  suggested_speed_factor NUMERIC(4,2) NOT NULL,
  computed_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  applied_at TIMESTAMPTZ,
  applied_by UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE UNIQUE INDEX IF NOT EXISTS ux_duration_suggestions_machine_step_active
  ON duration_suggestions (machine_id, UPPER(step_code)) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS ix_duration_suggestions_machine
  ON duration_suggestions (machine_id, completed_count DESC) WHERE is_active = true;

-- 2. Ask assistant conversations and messages (Section 15.5, 30-day retention per user)
CREATE TABLE IF NOT EXISTS ask_conversations (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE INDEX IF NOT EXISTS ix_ask_conversations_user
  ON ask_conversations (user_id, updated_at DESC) WHERE is_active = true;

CREATE TABLE IF NOT EXISTS ask_messages (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID NOT NULL REFERENCES ask_conversations(id),
  user_id UUID NOT NULL REFERENCES users(id),
  role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
  content TEXT NOT NULL,
  links_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);

CREATE INDEX IF NOT EXISTS ix_ask_messages_conv_created
  ON ask_messages (conversation_id, created_at ASC) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS ix_ask_messages_retention
  ON ask_messages (created_at) WHERE is_active = true;

-- 3. D11-scale performance indexes (Section 17.4 / D11)
-- Supports Machine View, Order View, Schedule Board (4w x 40m), R17 recalculation, and duration learning.
CREATE INDEX IF NOT EXISTS ix_operations_batch_status_active
  ON operations (batch_id, status) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS ix_operations_completed_learning
  ON operations (actual_end DESC, step_code) WHERE is_active = true AND status = 'Completed' AND actual_end IS NOT NULL;

CREATE INDEX IF NOT EXISTS ix_op_sched_scenario_machine_window
  ON operation_schedules (scenario_id, machine_id, planned_start, planned_end) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS ix_orders_division_status_active
  ON orders (division_id, status) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS ix_order_lines_order_item_active
  ON order_lines (order_id, item_id) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS ix_assignments_op_scenario_active
  ON assignments (operation_id, scenario_id) WHERE is_active = true;

CREATE INDEX IF NOT EXISTS ix_alerts_retention_resolved
  ON alerts (resolved_at) WHERE is_active = true AND resolved_at IS NOT NULL;

INSERT INTO schema_migrations (version)
VALUES ('007_stage7_intelligence')
ON CONFLICT (version) DO NOTHING;
