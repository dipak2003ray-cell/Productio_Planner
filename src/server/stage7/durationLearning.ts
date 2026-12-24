import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { writeAuditLog } from '../audit.js';
import { HttpError } from '../orders/service.js';

export const DURATION_LEARNING_WINDOW_DAYS = 90;
export const DURATION_LEARNING_MIN_COMPLETED = 5;

export interface DurationSampleInput {
  machine_id: string;
  step_code: string;
  routing_step_name: string;
  actual_minutes: number;
  planned_minutes_before_speed: number;
  current_speed_factor: number;
}

export interface ComputedDurationSuggestion {
  machine_id: string;
  step_code: string;
  routing_step_name: string;
  completed_count: number;
  median_ratio: number;
  current_speed_factor: number;
  suggested_speed_factor: number;
  apply_allowed: boolean;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function round4(n: number): number {
  return Math.round(n * 10000) / 10000;
}

/**
 * Pure median calculation matching Section 15.3.
 */
export function computeMedianRatio(ratios: number[]): number {
  const valid = ratios.filter((r) => Number.isFinite(r) && r > 0).sort((a, b) => a - b);
  if (valid.length === 0) return 0;
  const mid = Math.floor(valid.length / 2);
  if (valid.length % 2 === 1) return round4(valid[mid]);
  return round4((valid[mid - 1] + valid[mid]) / 2);
}

/**
 * Section 15.3 formula:
 * suggested speed factor = current speed factor / median ratio, rounded to 2 decimal places.
 * Clamped safely inside DB NUMERIC(4,2) positive range [0.10, 9.99].
 */
export function computeSuggestedSpeedFactor(currentSpeedFactor: number, medianRatio: number): number {
  if (!Number.isFinite(currentSpeedFactor) || currentSpeedFactor <= 0) return 1;
  if (!Number.isFinite(medianRatio) || medianRatio <= 0) return round2(currentSpeedFactor);
  const raw = currentSpeedFactor / medianRatio;
  const clamped = Math.max(0.1, Math.min(9.99, raw));
  return round2(clamped);
}

/**
 * Pure aggregation helper shared by tests and the nightly 01:00 IST job (Section 15.3).
 * Keeps only (machine_id, step_code) pairs with >= 5 completed operations.
 * Sets apply_allowed = true ONLY on the row with the highest completed_count per machine.
 */
export function computeDurationSuggestionsFromSamples(
  samples: DurationSampleInput[],
): ComputedDurationSuggestion[] {
  interface Bucket {
    machine_id: string;
    step_code: string;
    routing_step_name: string;
    current_speed_factor: number;
    ratios: number[];
  }
  const buckets = new Map<string, Bucket>();
  for (const s of samples) {
    if (
      !Number.isFinite(s.actual_minutes) || s.actual_minutes <= 0 ||
      !Number.isFinite(s.planned_minutes_before_speed) || s.planned_minutes_before_speed <= 0
    ) {
      continue;
    }
    const key = `${s.machine_id}::${s.step_code.toUpperCase()}`;
    let b = buckets.get(key);
    if (!b) {
      b = {
        machine_id: s.machine_id,
        step_code: s.step_code,
        routing_step_name: s.routing_step_name,
        current_speed_factor: s.current_speed_factor > 0 ? s.current_speed_factor : 1,
        ratios: [],
      };
      buckets.set(key, b);
    }
    b.ratios.push(s.actual_minutes / s.planned_minutes_before_speed);
  }

  const byMachine = new Map<string, ComputedDurationSuggestion[]>();
  for (const b of buckets.values()) {
    if (b.ratios.length < DURATION_LEARNING_MIN_COMPLETED) continue;
    const medianRatio = computeMedianRatio(b.ratios);
    const suggested = computeSuggestedSpeedFactor(b.current_speed_factor, medianRatio);
    const row: ComputedDurationSuggestion = {
      machine_id: b.machine_id,
      step_code: b.step_code,
      routing_step_name: b.routing_step_name,
      completed_count: b.ratios.length,
      median_ratio: medianRatio,
      current_speed_factor: round2(b.current_speed_factor),
      suggested_speed_factor: suggested,
      apply_allowed: false,
    };
    const arr = byMachine.get(b.machine_id) || [];
    arr.push(row);
    byMachine.set(b.machine_id, arr);
  }

  const results: ComputedDurationSuggestion[] = [];
  for (const rows of byMachine.values()) {
    // Deterministic tie-break: most completed operations, then step_code ascending.
    rows.sort((a, b) => b.completed_count - a.completed_count || a.step_code.localeCompare(b.step_code));
    if (rows.length > 0) {
      rows[0].apply_allowed = true;
    }
    results.push(...rows);
  }
  return results;
}

/**
 * Mark `apply_allowed` strictly on the row with the most completed operations for a single machine.
 */
export function markTopApplyRow<T extends { completed_count: number; step_code: string }>(
  rows: T[],
): Array<T & { apply_allowed: boolean }> {
  if (rows.length === 0) return [];
  const sorted = [...rows].sort((a, b) => b.completed_count - a.completed_count || a.step_code.localeCompare(b.step_code));
  const topKey = `${sorted[0].step_code.toUpperCase()}::${sorted[0].completed_count}`;
  let marked = false;
  return sorted.map((r) => {
    const isTop = !marked && `${r.step_code.toUpperCase()}::${r.completed_count}` === topKey;
    if (isTop) marked = true;
    return { ...r, apply_allowed: isTop };
  });
}

/**
 * Nightly job (01:00 IST): evaluates completed operations in the last 90 days across all machines
 * and writes duration_suggestions idempotently. Never modifies machines.speed_factor automatically.
 */
export async function runDurationLearningJob(
  now: Date = new Date(),
): Promise<{ pairs_evaluated: number; suggestions_saved: number; window_days: number }> {
  const since = new Date(now.getTime() - DURATION_LEARNING_WINDOW_DAYS * 86_400_000);
  return withTransaction(async (client) => {
    const sampleRes = await client.query<{
      machine_id: string;
      step_code: string;
      routing_step_name: string;
      actual_minutes: string;
      planned_minutes: string;
      current_speed_factor: string;
    }>(
      `SELECT os.machine_id,
              op.step_code,
              op.name AS routing_step_name,
              op.actual_minutes::text AS actual_minutes,
              op.planned_minutes::text AS planned_minutes,
              m.speed_factor::text AS current_speed_factor
         FROM operations op
         JOIN operation_schedules os
           ON os.operation_id = op.id AND os.is_active = true
         JOIN scenarios s
           ON s.id = os.scenario_id AND s.is_live = true AND s.is_active = true
         JOIN machines m
           ON m.id = os.machine_id AND m.is_active = true
        WHERE op.is_active = true
          AND op.status = 'Completed'
          AND op.actual_end IS NOT NULL
          AND op.actual_end >= $1::timestamptz
          AND op.actual_end <= $2::timestamptz
          AND op.actual_minutes IS NOT NULL
          AND op.actual_minutes > 0
          AND op.planned_minutes IS NOT NULL
          AND op.planned_minutes > 0`,
      [since.toISOString(), now.toISOString()],
    );

    const samples: DurationSampleInput[] = sampleRes.rows.map((r) => {
      const sf = Number(r.current_speed_factor) || 1;
      // planned_minutes on operations may reflect machine speed_factor when scheduled;
      // convert back to base planned duration before speed factor per Section 15.3.
      const plannedBeforeSpeed = Number(r.planned_minutes) * sf;
      return {
        machine_id: r.machine_id,
        step_code: r.step_code,
        routing_step_name: r.routing_step_name,
        actual_minutes: Number(r.actual_minutes),
        planned_minutes_before_speed: plannedBeforeSpeed,
        current_speed_factor: sf,
      };
    });

    const suggestions = computeDurationSuggestionsFromSamples(samples);

    // Replace active suggestions atomically so reruns are completely idempotent.
    await client.query(`DELETE FROM duration_suggestions WHERE is_active = true`);

    for (const s of suggestions) {
      await client.query(
        `INSERT INTO duration_suggestions
           (machine_id, step_code, routing_step_name, completed_count, median_ratio,
            current_speed_factor, suggested_speed_factor, computed_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8::timestamptz)`,
        [
          s.machine_id,
          s.step_code,
          s.routing_step_name,
          s.completed_count,
          s.median_ratio,
          s.current_speed_factor,
          s.suggested_speed_factor,
          now.toISOString(),
        ],
      );
    }

    return {
      pairs_evaluated: sampleRes.rows.length,
      suggestions_saved: suggestions.length,
      window_days: DURATION_LEARNING_WINDOW_DAYS,
    };
  });
}

export async function getMachineDurationSuggestions(machineId: string): Promise<{
  machine_id: string;
  current_speed_factor: number;
  note: string;
  items: Array<{
    id: string;
    step_code: string;
    routing_step_name: string;
    completed_count: number;
    median_ratio: number;
    current_speed_factor: number;
    suggested_speed_factor: number;
    apply_allowed: boolean;
    computed_at: string;
    applied_at: string | null;
  }>;
}> {
  const mRes = await query<{ id: string; speed_factor: string }>(
    `SELECT id, speed_factor::text FROM machines WHERE id = $1 AND is_active = true`,
    [machineId],
  );
  if (!mRes.rows[0]) throw new HttpError(404, 'not_found', 'Machine not found.');
  const currentSf = Number(mRes.rows[0].speed_factor) || 1;

  const sRes = await query<{
    id: string;
    step_code: string;
    routing_step_name: string;
    completed_count: number;
    median_ratio: string;
    current_speed_factor: string;
    suggested_speed_factor: string;
    computed_at: Date;
    applied_at: Date | null;
  }>(
    `SELECT id, step_code, routing_step_name, completed_count,
            median_ratio::text, current_speed_factor::text, suggested_speed_factor::text,
            computed_at, applied_at
       FROM duration_suggestions
      WHERE machine_id = $1 AND is_active = true
      ORDER BY completed_count DESC, step_code ASC`,
    [machineId],
  );

  const items = markTopApplyRow(
    sRes.rows.map((r) => ({
      id: r.id,
      step_code: r.step_code,
      routing_step_name: r.routing_step_name,
      completed_count: Number(r.completed_count),
      median_ratio: Number(r.median_ratio),
      current_speed_factor: Number(r.current_speed_factor),
      suggested_speed_factor: Number(r.suggested_speed_factor),
      computed_at: r.computed_at.toISOString(),
      applied_at: r.applied_at ? r.applied_at.toISOString() : null,
    })),
  );

  return {
    machine_id: machineId,
    current_speed_factor: round2(currentSf),
    note: 'Applying changes the machine speed factor for all routing steps on this machine. Suggestions are never applied automatically.',
    items,
  };
}

/**
 * Planner/Admin explicit action (Section 15.3):
 * Allows applying ONLY the suggestion with the most completed operations for this machine.
 */
export async function applyMachineSpeedFactorTx(
  client: pg.PoolClient,
  machineId: string,
  suggestionId: string,
  userId: string,
): Promise<{
  machine_id: string;
  machine_code: string;
  previous_speed_factor: number;
  new_speed_factor: number;
  step_code: string;
}> {
  const mRes = await client.query<{ id: string; code: string; speed_factor: string }>(
    `SELECT id, code, speed_factor::text FROM machines WHERE id = $1 AND is_active = true FOR UPDATE`,
    [machineId],
  );
  const machine = mRes.rows[0];
  if (!machine) throw new HttpError(404, 'not_found', 'Machine not found.');

  const allRes = await client.query<{
    id: string;
    step_code: string;
    completed_count: number;
    suggested_speed_factor: string;
  }>(
    `SELECT id, step_code, completed_count, suggested_speed_factor::text
       FROM duration_suggestions
      WHERE machine_id = $1 AND is_active = true
      ORDER BY completed_count DESC, step_code ASC`,
    [machineId],
  );
  const target = allRes.rows.find((r) => r.id === suggestionId);
  if (!target) throw new HttpError(404, 'not_found', 'Duration suggestion not found.');
  if (allRes.rows[0]?.id !== suggestionId) {
    throw new HttpError(
      422,
      'only_top_suggestion_allowed',
      'Only the routing step with the most completed operations can be applied to this machine.',
    );
  }

  const previousSf = round2(Number(machine.speed_factor) || 1);
  const newSf = round2(Number(target.suggested_speed_factor));
  if (!Number.isFinite(newSf) || newSf < 0.1 || newSf > 9.99) {
    throw new HttpError(422, 'invalid_speed_factor', 'Suggested speed factor must be between 0.10 and 9.99.');
  }

  await client.query(
    `UPDATE machines
        SET speed_factor = $2, updated_at = now(), updated_by = $3
      WHERE id = $1`,
    [machineId, newSf, userId],
  );
  await client.query(
    `UPDATE duration_suggestions
        SET applied_at = now(), applied_by = $2, updated_at = now(), updated_by = $2
      WHERE id = $1`,
    [suggestionId, userId],
  );

  await writeAuditLog(
    {
      userId,
      entity: 'machine',
      entityId: machineId,
      action: 'Update',
      before: { code: machine.code, speed_factor: previousSf },
      after: {
        code: machine.code,
        speed_factor: newSf,
        source: 'duration_learning',
        step_code: target.step_code,
        completed_count: target.completed_count,
        note: 'Applied suggested speed factor for all routing steps on this machine.',
      },
    },
    client,
  );

  return {
    machine_id: machineId,
    machine_code: machine.code,
    previous_speed_factor: previousSf,
    new_speed_factor: newSf,
    step_code: target.step_code,
  };
}
