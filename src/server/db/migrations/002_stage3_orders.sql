-- Stage 3 migration: Orders, order numbering, hold/flag metadata, material requirement supply fields.
-- Zero business seed rows.

CREATE TABLE IF NOT EXISTS order_number_counters (
  year INTEGER PRIMARY KEY,
  last_seq INTEGER NOT NULL DEFAULT 0 CHECK (last_seq >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Extend orders table for Section 30.3 / 30.4.4 / 10.2
ALTER TABLE orders
  ADD COLUMN IF NOT EXISTS status_before_hold TEXT,
  ADD COLUMN IF NOT EXISTS hold_keeps_slots BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS held_by UUID REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS held_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS earliest_possible_finish DATE,
  ADD COLUMN IF NOT EXISTS earliest_limiting TEXT,
  ADD COLUMN IF NOT EXISTS earliest_checked_at TIMESTAMPTZ;

-- Allow 'Ready to despatch' alongside existing statuses (Section 5.1 & 30.3)
ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check;
ALTER TABLE orders ADD CONSTRAINT orders_status_check
  CHECK (status IN (
    'Draft', 'Confirmed', 'On hold', 'Released', 'In production',
    'Ready to despatch', 'Completed', 'Partly despatched',
    'Despatched', 'Closed', 'Cancelled'
  ));

-- Extend order_lines for Section 30.4 flags
ALTER TABLE order_lines
  ADD COLUMN IF NOT EXISTS bom_pending_since TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS route_pending_since TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS material_shortage_expected_date DATE;

-- Extend material_requirements for Section 24.3 'Earlier step' supply lines
ALTER TABLE material_requirements
  ADD COLUMN IF NOT EXISTS supply TEXT NOT NULL DEFAULT 'Stock' CHECK (supply IN ('Stock', 'Earlier step')),
  ADD COLUMN IF NOT EXISTS from_step_code VARCHAR(10);

ALTER TABLE material_requirements DROP CONSTRAINT IF EXISTS material_requirements_status_check;
ALTER TABLE material_requirements ADD CONSTRAINT material_requirements_status_check
  CHECK (status IN ('Covered', 'Covered by incoming', 'Short', 'Issued', 'From step'));

INSERT INTO schema_migrations (version)
VALUES ('002_stage3_orders')
ON CONFLICT (version) DO NOTHING;
