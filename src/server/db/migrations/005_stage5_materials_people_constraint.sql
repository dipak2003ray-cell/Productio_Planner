-- Stage 5 migration: Purchase requests, material issue returns & traceability,
-- alert deduplication & per-user snoozes. Zero business seed rows.

-- 1. Purchase requests & annual numbering counter (Section 11.6)
CREATE TABLE IF NOT EXISTS purchase_request_counters (
  year INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS purchase_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  request_no VARCHAR(30) NOT NULL,
  item_id UUID NOT NULL REFERENCES items(id),
  qty NUMERIC(14,3) NOT NULL CHECK (qty > 0),
  need_by DATE NOT NULL,
  reason VARCHAR(200),
  requested_by UUID REFERENCES users(id),
  status TEXT NOT NULL DEFAULT 'Open' CHECK (status IN ('Open', 'Ordered', 'Cancelled')),
  po_no VARCHAR(30),
  supplier VARCHAR(100),
  ordered_qty NUMERIC(14,3),
  expected_date DATE,
  expected_receipt_id UUID REFERENCES purchase_receipts_expected(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by UUID,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_by UUID,
  is_active BOOLEAN NOT NULL DEFAULT true
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_purchase_requests_no_active
  ON purchase_requests (UPPER(request_no)) WHERE is_active = true;
CREATE INDEX IF NOT EXISTS ix_purchase_requests_item_status
  ON purchase_requests (item_id, status) WHERE is_active = true;

-- 2. Material issues: allow negative qty for returns (Section 11.4), store/step/requirement link
ALTER TABLE material_issues DROP CONSTRAINT IF EXISTS material_issues_qty_check;
ALTER TABLE material_issues ADD CONSTRAINT ck_material_issues_qty_nonzero CHECK (qty <> 0);

ALTER TABLE material_issues
  ADD COLUMN IF NOT EXISTS store VARCHAR(40),
  ADD COLUMN IF NOT EXISTS step_code VARCHAR(10),
  ADD COLUMN IF NOT EXISTS material_requirement_id UUID REFERENCES material_requirements(id),
  ADD COLUMN IF NOT EXISTS reason VARCHAR(200),
  ADD COLUMN IF NOT EXISTS note VARCHAR(200),
  ADD COLUMN IF NOT EXISTS is_return BOOLEAN NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS ix_material_issues_req
  ON material_issues (material_requirement_id) WHERE is_active = true;
CREATE INDEX IF NOT EXISTS ix_material_requirements_needed_by
  ON material_requirements (rm_item_id, needed_by) WHERE is_active = true;

-- 3. Alerts deduplication per (alert_type, entity_key) while unresolved & per-user snooze (Section 18)
ALTER TABLE alerts
  ADD COLUMN IF NOT EXISTS entity_key TEXT,
  ADD COLUMN IF NOT EXISTS item_id UUID REFERENCES items(id),
  ADD COLUMN IF NOT EXISTS batch_id UUID REFERENCES batches(id),
  ADD COLUMN IF NOT EXISTS operation_id UUID REFERENCES operations(id);

CREATE UNIQUE INDEX IF NOT EXISTS ux_alerts_active_type_entity
  ON alerts (alert_type, entity_key)
  WHERE is_active = true AND resolved_at IS NULL AND entity_key IS NOT NULL;

CREATE TABLE IF NOT EXISTS alert_snoozes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  alert_id UUID NOT NULL REFERENCES alerts(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  snoozed_until TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_alert_snoozes_alert_user
  ON alert_snoozes (alert_id, user_id);

-- 4. People / leave / pool indexes for Stage 5 views
CREATE INDEX IF NOT EXISTS ix_leaves_employee_dates
  ON leaves (employee_id, from_date, to_date) WHERE is_active = true;
CREATE INDEX IF NOT EXISTS ix_pool_adjustments_date_skill
  ON pool_adjustments (adj_date, skill_id) WHERE is_active = true;

INSERT INTO schema_migrations (version)
VALUES ('005_stage5_materials_people_constraint')
ON CONFLICT (version) DO NOTHING;
