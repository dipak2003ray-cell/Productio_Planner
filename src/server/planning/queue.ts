import { query } from '../db/pool.js';
import { getNumberSetting, HttpError } from '../orders/service.js';
import { executeAutoPlanComputation, generateProposalInDb } from './service.js';
import { computeAndPersistCapitalDailyRange } from '../stage6/service.js';

export type PlanningJobType = 'auto_plan' | 'proposal' | 'recompute_history';

const DEFAULT_STUCK_JOB_TIMEOUT_MINUTES = 10;
const HEARTBEAT_INTERVAL_MS = 30_000;

export function formatReadableJobError(err: unknown, jobType?: PlanningJobType): string {
  if (err instanceof HttpError) {
    return err.message;
  }
  const pgCode = typeof err === 'object' && err && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
  const jobLabel = jobType === 'proposal' ? 'Proposal generation' : jobType === 'recompute_history' ? 'History recompute' : 'Auto-plan';
  if (/^(42|22|23|08|57|53)/.test(pgCode)) {
    return `${jobLabel} failed due to a database error. Check your plant/schedule data and try again.`;
  }
  const raw = err instanceof Error ? err.message : String(err || '');
  const firstLine = raw.split(/\r?\n/)[0]?.trim() || '';
  if (!firstLine) {
    return `${jobLabel} failed due to an unexpected engine error.`;
  }
  return firstLine.length > 240 ? `${firstLine.slice(0, 237)}...` : firstLine;
}

/**
 * Mark any running job that has had no progress heartbeat for longer than
 * `job_stuck_timeout_minutes` (default 10) as failed so stopped/restarted servers
 * never leave scenarios permanently blocked.
 */
export async function recoverStuckJobs(
  timeoutMinutesOverride?: number,
  options?: { silent?: boolean },
): Promise<number> {
  const rawMinutes = timeoutMinutesOverride !== undefined
    ? timeoutMinutesOverride
    : await getNumberSetting({ query }, 'job_stuck_timeout_minutes', DEFAULT_STUCK_JOB_TIMEOUT_MINUTES);
  const timeoutMinutes = Math.max(1, Math.floor(Number.isFinite(rawMinutes) ? rawMinutes : DEFAULT_STUCK_JOB_TIMEOUT_MINUTES));

  const res = await query<{ id: string; job_type: string }>(
    `UPDATE jobs_queue
        SET status = 'failed',
            error_message = $2,
            finished_at = now(),
            updated_at = now()
      WHERE status = 'running'
        AND is_active = true
        AND updated_at < now() - ($1::int * interval '1 minute')
      RETURNING id, job_type`,
    [
      timeoutMinutes,
      `Job stopped making progress for more than ${timeoutMinutes} minute${timeoutMinutes === 1 ? '' : 's'} and was marked failed. Please run it again.`,
    ],
  );
  const count = res.rowCount ?? res.rows.length;
  if (count > 0 && !options?.silent) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        msg: `Recovered ${count} stuck planning job(s)`,
        timeoutMinutes,
        jobs: res.rows.map((r) => ({ id: r.id, job_type: r.job_type })),
      }),
    );
  }
  return count;
}

/**
 * Enqueue an auto_plan or proposal job in PostgreSQL `jobs_queue`.
 * Recovers stuck running jobs first, then refuses with exact spec message if
 * an active job is already running for the same scenario (Section 15.1).
 */
export async function enqueuePlanningJob(params: {
  jobType: PlanningJobType;
  scenarioId: string;
  userId: string;
  payload: Record<string, unknown>;
  runImmediately?: boolean;
}): Promise<{ id: string; job_id: string; status: string }> {
  await recoverStuckJobs();

  const existing = await query<{ id: string }>(
    `SELECT id FROM jobs_queue
      WHERE job_type = $1
        AND status IN ('queued', 'running')
        AND payload->>'scenarioId' = $2
        AND is_active = true
      LIMIT 1`,
    [params.jobType, params.scenarioId],
  );
  if (existing.rows[0]) {
    throw new HttpError(409, 'job_already_running', 'A plan is already running. Wait or cancel it.');
  }

  const inserted = await query<{ id: string }>(
    `INSERT INTO jobs_queue (job_type, status, payload, created_by, updated_by)
     VALUES ($1, 'queued', $2::jsonb, $3, $3)
     RETURNING id`,
    [params.jobType, JSON.stringify({ ...params.payload, scenarioId: params.scenarioId, userId: params.userId }), params.userId],
  );
  const jobId = inserted.rows[0].id;

  if (params.runImmediately !== false) {
    setImmediate(() => {
      void processPlanningJob(jobId).catch(() => {});
    });
  }
  return { id: jobId, job_id: jobId, status: 'queued' };
}

/**
 * Execute a queued job from `jobs_queue` (callable both by the background worker and directly).
 * Periodically refreshes `updated_at` as a progress heartbeat so stuck-job recovery
 * only triggers on jobs whose execution actually stalled or lost its server process.
 */
export async function processPlanningJob(jobId: string): Promise<{ status: string; result: unknown }> {
  const claimed = await query<{
    id: string;
    job_type: PlanningJobType;
    payload: Record<string, unknown>;
    status: string;
  }>(
    `UPDATE jobs_queue
        SET status = 'running', attempts = attempts + 1, started_at = now(), updated_at = now()
      WHERE id = $1 AND status = 'queued' AND is_active = true
      RETURNING id, job_type, payload, status`,
    [jobId],
  );
  const job = claimed.rows[0];
  if (!job) {
    const cur = await query<{ status: string; result: unknown }>(`SELECT status, result FROM jobs_queue WHERE id = $1`, [jobId]);
    return { status: cur.rows[0]?.status || 'not_found', result: cur.rows[0]?.result || null };
  }

  const heartbeat = setInterval(() => {
    void query(
      `UPDATE jobs_queue SET updated_at = now() WHERE id = $1 AND status = 'running'`,
      [jobId],
    ).catch(() => {});
  }, HEARTBEAT_INTERVAL_MS);
  heartbeat.unref();

  try {
    let result: unknown;
    const p = job.payload;
    if (job.job_type === 'auto_plan') {
      result = await executeAutoPlanComputation(
        String(p.scenarioId),
        {
          scope: (p.scope as 'all' | 'late_only' | 'group' | 'machine' | 'order') || 'all',
          machineId: p.machineId ? String(p.machineId) : undefined,
          groupId: p.groupId ? String(p.groupId) : undefined,
          orderNo: p.orderNo ? String(p.orderNo) : undefined,
          allowMoveGroup: Boolean(p.allowMoveGroup),
          timeLimitSec: p.timeLimitSec ? Number(p.timeLimitSec) : undefined,
        },
        String(p.userId),
      );
    } else if (job.job_type === 'proposal') {
      result = await generateProposalInDb({
        scenarioId: String(p.scenarioId),
        userId: String(p.userId),
        mode: (p.mode as 'machine' | 'division' | 'order') || 'machine',
        machineId: p.machineId ? String(p.machineId) : undefined,
        operationIds: Array.isArray(p.operationIds) ? (p.operationIds as string[]) : undefined,
        orderNos: Array.isArray(p.orderNos) ? (p.orderNos as string[]) : undefined,
        divisionIds: Array.isArray(p.divisionIds) ? (p.divisionIds as string[]) : undefined,
        windowFrom: String(p.windowFrom),
        windowTo: String(p.windowTo),
        options: (p.options as Record<string, boolean>) || {},
      });
    } else if (job.job_type === 'recompute_history') {
      result = await computeAndPersistCapitalDailyRange(
        String(p.fromDate),
        String(p.toDate),
        p.userId ? String(p.userId) : null,
        Boolean(p.includeToday),
      );
    } else {
      throw new Error(`Unsupported job type: ${job.job_type}`);
    }

    // Only write succeeded if job wasn't cancelled or recovered while running
    const fin = await query<{ status: string; result: unknown }>(
      `UPDATE jobs_queue
          SET status = 'succeeded', result = $2::jsonb, finished_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'running'
        RETURNING status, result`,
      [jobId, JSON.stringify(result)],
    );
    return fin.rows[0] || { status: 'cancelled', result: null };
  } catch (err) {
    const readable = formatReadableJobError(err, job.job_type);
    console.error(
      JSON.stringify({
        level: 'error',
        msg: 'Planning job failed',
        jobId,
        jobType: job.job_type,
        detail: err instanceof Error ? err.message : String(err),
      }),
    );
    await query(
      `UPDATE jobs_queue
          SET status = 'failed', error_message = $2, finished_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'running'`,
      [jobId, readable],
    ).catch(() => {});
    return { status: 'failed', result: { error: readable } };
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * Recover stuck jobs and process any queued planning jobs sequentially.
 */
export async function drainQueuedPlanningJobs(limit = 5): Promise<number> {
  await recoverStuckJobs();
  const pending = await query<{ id: string }>(
    `SELECT id FROM jobs_queue
      WHERE status = 'queued' AND is_active = true
      ORDER BY created_at ASC
      LIMIT $1`,
    [Math.max(1, limit)],
  );
  let processed = 0;
  for (const row of pending.rows) {
    await processPlanningJob(row.id);
    processed += 1;
  }
  return processed;
}

/**
 * Starts the background planning job worker loop used by both the live server and tests.
 * Recovers stuck jobs and drains queued jobs left behind across restarts.
 * Returns an async stop function that waits for any in-flight tick to finish cleanly.
 */
export function startPlanningJobWorker(intervalMs = 2_000): () => Promise<void> {
  let stopped = false;
  let activeTick: Promise<void> | null = null;

  const runTick = () => {
    if (stopped || activeTick) return;
    activeTick = (async () => {
      try {
        await drainQueuedPlanningJobs(5);
      } catch (err) {
        console.error(
          JSON.stringify({
            level: 'error',
            msg: 'Planning job worker tick failed',
            detail: err instanceof Error ? err.message : String(err),
          }),
        );
      } finally {
        activeTick = null;
      }
    })();
  };

  runTick();
  const timer = setInterval(runTick, Math.max(100, intervalMs));
  timer.unref();

  return async () => {
    stopped = true;
    clearInterval(timer);
    if (activeTick) {
      await activeTick;
    }
  };
}

export async function getPlanningJob(jobId: string) {
  await recoverStuckJobs().catch(() => {});
  const r = await query<{
    id: string;
    job_type: string;
    status: string;
    result: unknown;
    error_message: string | null;
    started_at: Date | null;
    finished_at: Date | null;
    created_at: Date;
    payload: Record<string, unknown>;
  }>(
    `SELECT id, job_type, status, result, error_message, started_at, finished_at, created_at, payload
       FROM jobs_queue WHERE id = $1 AND is_active = true`,
    [jobId],
  );
  const row = r.rows[0];
  if (!row) return null;
  const refStart = row.started_at ? new Date(row.started_at).getTime() : new Date(row.created_at).getTime();
  const refEnd = row.finished_at ? new Date(row.finished_at).getTime() : Date.now();
  const elapsedSec = Math.max(0, Math.round((refEnd - refStart) / 1000));
  const progressText = row.status === 'running' || row.status === 'queued' ? `Planning... ${elapsedSec} seconds` : null;
  return {
    id: row.id,
    job_type: row.job_type,
    status: row.status,
    elapsed_sec: elapsedSec,
    elapsed_seconds: elapsedSec,
    progress_text: progressText,
    progress_label: progressText,
    result: row.result,
    error_message: row.error_message,
  };
}

export async function cancelPlanningJob(jobId: string) {
  await query(
    `UPDATE jobs_queue
        SET status = 'failed', error_message = 'Cancelled by user.', result = NULL, finished_at = now(), updated_at = now()
      WHERE id = $1 AND status IN ('queued', 'running')`,
    [jobId],
  );
}
