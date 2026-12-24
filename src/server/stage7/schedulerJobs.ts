import crypto from 'node:crypto';
import { query, withTransaction } from '../db/pool.js';
import { runHoldAutoExpiryJob, runHoldEndingSoonAlertJob } from '../orders/service.js';
import { releaseAllDueBatchesTx, runAlertEvaluator } from '../stage5/service.js';
import { runDailyCapitalSnapshotJob } from '../stage6/service.js';
import { recoverStuckJobs } from '../planning/queue.js';
import { runDurationLearningJob } from './durationLearning.js';
import { runAskRetentionJob } from './askService.js';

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
 * Daily 08:00 IST Alert Digest summary builder (no live SMTP in Stage 7; returns structured digest).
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
  return {
    generated_at: now.toISOString(),
    delivery: 'stub_no_smtp',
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

export async function executeScheduledJob(name: ScheduledJobName, now: Date = new Date()): Promise<Record<string, unknown>> {
  switch (name) {
    case 'hold-expiry':
      return await runHoldAutoExpiryJob(now);
    case 'hold-ending-soon':
      return await runHoldEndingSoonAlertJob(now);
    case 'release-due-batches': {
      const adminId = await getSystemAdminUserId();
      if (!adminId) return { count: 0, released: [], skipped: 'no_admin_user' };
      return await withTransaction((client) => releaseAllDueBatchesTx(client, adminId, now));
    }
    case 'alert-evaluate':
      return await runAlertEvaluator({ query }, now);
    case 'alert-digest':
      return await runAlertDigestJob(now);
    case 'capital-snapshot':
      return await runDailyCapitalSnapshotJob();
    case 'duration-learning':
      return await runDurationLearningJob(now);
    case 'recover-stuck-jobs': {
      const recovered = await recoverStuckJobs(undefined, { silent: true });
      return { recovered };
    }
    case 'retention-cleanup':
      return await runRetentionCleanupJob(now);
  }
}
