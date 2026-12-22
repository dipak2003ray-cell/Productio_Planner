import { query } from '../db/pool.js';
import { HttpError } from '../orders/service.js';
import { executeAutoPlanComputation, generateProposalInDb } from './service.js';

export type PlanningJobType = 'auto_plan' | 'proposal';

/**
 * Enqueue an auto_plan or proposal job in PostgreSQL `jobs_queue`.
 * Refuses with exact spec message if a job is already running for the same scenario (Section 15.1).
 */
export async function enqueuePlanningJob(params: {
  jobType: PlanningJobType;
  scenarioId: string;
  userId: string;
  payload: Record<string, unknown>;
  runImmediately?: boolean;
}): Promise<{ id: string; job_id: string; status: string }> {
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
 * Execute a queued job from `jobs_queue` (callable both by background runner and directly in tests).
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
    } else {
      throw new Error(`Unsupported job type: ${job.job_type}`);
    }

    // Only write succeeded if job wasn't cancelled while running
    const fin = await query<{ status: string; result: unknown }>(
      `UPDATE jobs_queue
          SET status = 'succeeded', result = $2::jsonb, finished_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'running'
        RETURNING status, result`,
      [jobId, JSON.stringify(result)],
    );
    return fin.rows[0] || { status: 'cancelled', result: null };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await query(
      `UPDATE jobs_queue
          SET status = 'failed', error_message = $2, finished_at = now(), updated_at = now()
        WHERE id = $1 AND status = 'running'`,
      [jobId, msg],
    );
    return { status: 'failed', result: { error: msg } };
  }
}

export async function getPlanningJob(jobId: string) {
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
