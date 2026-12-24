import crypto from 'node:crypto';
import { query, withTransaction } from '../db/pool.js';
import { runHoldAutoExpiryJob, runHoldEndingSoonAlertJob } from '../orders/service.js';
import { releaseAllDueBatchesTx, runAlertEvaluator } from '../stage5/service.js';
import { runDailyCapitalSnapshotJob } from '../stage6/service.js';
import { recoverStuckJobs } from '../planning/queue.js';
import { sendCriticalAlertEmailsForNewAlerts, sendWarningsDigestEmails } from '../email/service.js';
import { redactSecrets, runAskRetentionJob } from './askService.js';
import { runDurationLearningJob } from './durationLearning.js';

export const SCHEDULED_JOB_NAMES = [
  'hold-expiry',
  'hold-ending-soon',
  'release-due-batches',
  'alert-evaluate',
  'alert-digest',
  'capital-snapshot',
  'duration-learning',
  'recover-stuck-jobs',
  'retention-cleanup',
] as const;

export type ScheduledJobName = (typeof SCHEDULED_JOB_NAMES)[number];

export function isValidScheduledJobName(name: string): name is ScheduledJobName {
  return (SCHEDULED_JOB_NAMES as readonly string[]).includes(name);
}

/**
 * Constant-time check for SCHEDULER_SECRET protecting internal job endpoints.
 * Fails closed when SCHEDULER_SECRET is unset.
 */
export function verifySchedulerSecret(provided: string | undefined | null): {
  ok: boolean;
  status: 200 | 401 | 503;
  message?: string;
} {
  const configured = (process.env.SCHEDULER_SECRET || '').trim();
  if (!configured) {
    return { ok: false, status: 503, message: 'Scheduler endpoint is not configured.' };
  }
  const candidate = (provided || '').trim();
  if (!candidate) {
    return { ok: false, status: 401, message: 'Missing scheduler secret.' };
  }
  const a = Buffer.from(configured, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return { ok: false, status: 401, message: 'Invalid scheduler secret.' };
  }
  return { ok: true, status: 200 };
}

/**
 * Retention cleanup (Section 15.5, 19):
 * - Ask messages older than 30 days
 * - Resolved alerts older than 1 year (365 days)
 */
export async function runRetentionCleanupJob(now: Date = new Date()) {
  const ask = await runAskRetentionJob(now);
  const alertCutoff = new Date(now.getTime() - 365 * 86_400_000);
  const alertRes = await query(
    `DELETE FROM alerts WHERE resolved_at IS NOT NULL AND resolved_at < $1::timestamptz`,
    [alertCutoff.toISOString()],
  );
  return {
    ask_messages_deleted: ask.messages_deleted,
    ask_conversations_deleted: ask.conversations_deleted,
    resolved_alerts_deleted: alertRes.rowCount ?? 0,
  };
}

/**
 * Daily 08:00 IST warnings digest (Section 18.3).
 * Sends one email per active user scoped by role and division when SMTP and alert_email_enabled are active.
 */
export async function runAlertDigestJob(now: Date = new Date()) {
  const res = await query<{ severity: string; alert_type: string; cnt: string }>(
    `SELECT severity, alert_type, COUNT(*)::text AS cnt
       FROM alerts
      WHERE is_active = true AND resolved_at IS NULL
      GROUP BY severity, alert_type
      ORDER BY severity, alert_type`,
  );
  const totalOpen = res.rows.reduce((sum, r) => sum + Number(r.cnt), 0);
  const mailResult = await sendWarningsDigestEmails(now);

  return {
    generated_at: now.toISOString(),
    delivery: mailResult.skipped ? `skipped:${mailResult.skipped}` : 'smtp',
    emails_sent: mailResult.sent,
    email_recipients: mailResult.recipients,
    email_failed: mailResult.failed,
    total_warnings: mailResult.total_warnings,
    total_open_alerts: totalOpen,
    by_type: res.rows.map((r) => ({ severity: r.severity, alert_type: r.alert_type, count: Number(r.cnt) })),
  };
}

async function getSystemAdminUserId(): Promise<string | null> {
  const res = await query<{ id: string }>(
    `SELECT id FROM users WHERE role = 'Admin' AND is_active = true ORDER BY created_at ASC LIMIT 1`,
  );
  return res.rows[0]?.id ?? null;
}

async function recordScheduledJobRun(params: {
  jobName: ScheduledJobName;
  status: 'ok' | 'error' | 'skipped';
  summary?: Record<string, unknown> | null;
  error?: string | null;
  durationMs: number;
  runAt: Date;
}): Promise<void> {
  try {
    await query(
      `INSERT INTO scheduled_job_runs (job_name, last_run_at, last_status, last_summary, last_error, duration_ms, updated_at)
       VALUES ($1, $2, $3, $4::jsonb, $5, $6, now())
       ON CONFLICT (job_name) DO UPDATE
         SET last_run_at = EXCLUDED.last_run_at,
             last_status = EXCLUDED.last_status,
             last_summary = EXCLUDED.last_summary,
             last_error = EXCLUDED.last_error,
             duration_ms = EXCLUDED.duration_ms,
             updated_at = now()`,
      [
        params.jobName,
        params.runAt.toISOString(),
        params.status,
        params.summary ? JSON.stringify(params.summary) : null,
        params.error ? redactSecrets(params.error).slice(0, 500) : null,
        Math.max(0, Math.round(params.durationMs)),
      ],
    );
  } catch (err) {
    // Never mask original job outcome if run-history table is missing during partial bootstrap
    console.error(JSON.stringify({
      level: 'error',
      msg: 'Failed to record scheduled job run',
      job: params.jobName,
      detail: redactSecrets(err instanceof Error ? err.message : String(err)),
    }));
  }
}

export async function executeScheduledJob(name: ScheduledJobName, now: Date = new Date()): Promise<Record<string, unknown>> {
  const started = Date.now();
  try {
    let result: Record<string, unknown>;
    switch (name) {
      case 'hold-expiry':
        result = await runHoldAutoExpiryJob(now);
        break;
      case 'hold-ending-soon':
        result = await runHoldEndingSoonAlertJob(now);
        break;
      case 'release-due-batches': {
        const adminId = await getSystemAdminUserId();
        if (!adminId) {
          result = { count: 0, released: [], skipped: 'no_admin_user' };
          await recordScheduledJobRun({
            jobName: name,
            status: 'skipped',
            summary: result,
            durationMs: Date.now() - started,
            runAt: now,
          });
          return result;
        }
        result = await withTransaction((client) => releaseAllDueBatchesTx(client, adminId, now));
        break;
      }
      case 'alert-evaluate': {
        const evaluated = await runAlertEvaluator({ query }, now);
        const criticalEmail = await sendCriticalAlertEmailsForNewAlerts();
        result = { ...evaluated, critical_email: criticalEmail };
        break;
      }
      case 'alert-digest':
        result = await runAlertDigestJob(now);
        break;
      case 'capital-snapshot':
        result = await runDailyCapitalSnapshotJob();
        break;
      case 'duration-learning':
        result = await runDurationLearningJob(now);
        break;
      case 'recover-stuck-jobs': {
        const recovered = await recoverStuckJobs(undefined, { silent: true });
        result = { recovered };
        break;
      }
      case 'retention-cleanup':
        result = await runRetentionCleanupJob(now);
        break;
    }

    const status: 'ok' | 'skipped' =
      typeof result.delivery === 'string' && result.delivery.startsWith('skipped:')
        ? 'skipped'
        : 'ok';
    await recordScheduledJobRun({
      jobName: name,
      status,
      summary: result,
      durationMs: Date.now() - started,
      runAt: now,
    });
    return result;
  } catch (err) {
    const safeMsg = redactSecrets(err instanceof Error ? err.message : String(err));
    await recordScheduledJobRun({
      jobName: name,
      status: 'error',
      error: safeMsg,
      durationMs: Date.now() - started,
      runAt: now,
    });
    throw err;
  }
}
