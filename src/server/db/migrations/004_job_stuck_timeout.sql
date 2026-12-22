-- Additive setting for stuck background planning job recovery (default 10 minutes).
INSERT INTO settings (key, value)
VALUES ('job_stuck_timeout_minutes', '10'::jsonb)
ON CONFLICT (key) DO NOTHING;

INSERT INTO schema_migrations (version)
VALUES ('004_job_stuck_timeout')
ON CONFLICT (version) DO NOTHING;
