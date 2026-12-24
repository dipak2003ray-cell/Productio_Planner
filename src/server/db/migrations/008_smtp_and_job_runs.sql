-- Stage 8 addendum migration:
-- 1. Track scheduled job last run time, status, summary, duration, and error (shown in Settings to Admin).
-- 2. Track when a Critical alert email was sent so each Critical alert is emailed once (Section 18.3).
-- Zero business seed rows.

CREATE TABLE IF NOT EXISTS scheduled_job_runs (
  job_name TEXT PRIMARY KEY,
  last_run_at TIMESTAMPTZ NOT NULL,
  last_status TEXT NOT NULL CHECK (last_status IN ('ok', 'error', 'skipped')),
  last_summary JSONB,
  last_error TEXT,
  duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE alerts
  ADD COLUMN IF NOT EXISTS critical_email_sent_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS ix_alerts_critical_unsent
  ON alerts (raised_at)
  WHERE is_active = true AND resolved_at IS NULL AND severity = 'Critical' AND critical_email_sent_at IS NULL;

INSERT INTO schema_migrations (version)
VALUES ('008_smtp_and_job_runs')
ON CONFLICT (version) DO NOTHING;
