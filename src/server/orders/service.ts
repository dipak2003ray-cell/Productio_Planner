import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { writeAuditLog } from '../audit.js';
import {
  addDaysIso,
  canTransitionOrderStatus,
  computeMaterialRequirementQty,
  computeQuantityFlow,
  derivePlanState,
  formatIstShortDate,
  formatOrderNumber,
  toIstDateOnly,
  validateHoldRequest,
  type BatchDraft,
  type HoldReason,
  type PlanState,
} from '../../shared/orders.js';
import {
  plan,
  type BomLine,
  type CrewRequirement,
  type MachineInput,
  type OrderLineInput,
  type PriorityCode,
  type RoutingLink,
  type RoutingStepInput,
  type ScheduleInput,
  type SchedulerSettings,
  type ShiftDefinition,
  type SkillPoolInput,
  type StockItem,
} from '../../engine/index.js';

export class HttpError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

interface DbRunner {
  query: <T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: T[] }>;
}

function parseDateOnly(val: Date | string | null | undefined): string {
  if (!val) return toIstDateOnly(new Date());
  if (typeof val === 'string') return val.slice(0, 10);
  return toIstDateOnly(val);
}

function parseTimeToMin(val: string | null | undefined): number {
  if (!val) return 0;
  const parts = String(val).split(':');
  return Number(parts[0] || 0) * 60 + Number(parts[1] || 0);
}

function diffDaysIso(baseDate: string, targetDate: string): number {
  const b = Date.parse(`${baseDate}T00:00:00Z`);
  const t = Date.parse(`${targetDate}T00:00:00Z`);
  return Math.round((t - b) / 86_400_000);
}

function mapPriorityToEngine(p: string): PriorityCode {
  if (p === 'Urgent' || p === 'High') return 'A';
  if (p === 'Low') return 'C';
  return 'B';
}

export async function getBooleanSetting(runner: DbRunner, key: string, fallback: boolean): Promise<boolean> {
  const r = await runner.query<{ value: unknown }>(`SELECT value FROM settings WHERE key = $1 LIMIT 1`, [key]);
  const v = r.rows[0]?.value;
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return fallback;
}

export async function getNumberSetting(runner: DbRunner, key: string, fallback: number): Promise<number> {
  const r = await runner.query<{ value: unknown }>(`SELECT value FROM settings WHERE key = $1 LIMIT 1`, [key]);
  const n = Number(r.rows[0]?.value);
  return Number.isFinite(n) ? n : fallback;
}

export async function getLiveScenarioId(runner: DbRunner): Promise<string | null> {
  const r = await runner.query<{ id: string }>(
    `SELECT id FROM scenarios WHERE is_live = true AND is_active = true LIMIT 1`,
  );
  return r.rows[0]?.id ?? null;
}

/**
 * Atomic order numbering: ORD-<year>-<4-digit>. Numbers are never reused even after deleting a Draft.
 */
export async function allocateOrderNumber(client: pg.PoolClient, year: number): Promise<string> {
  const r = await client.query<{ last_seq: number }>(
    `INSERT INTO order_number_counters (year, last_seq, updated_at)
     VALUES ($1, 1, now())
     ON CONFLICT (year) DO UPDATE
       SET last_seq = order_number_counters.last_seq + 1,
           updated_at = now()
     RETURNING last_seq`,
    [year],
  );
  return formatOrderNumber(year, Number(r.rows[0].last_seq));
}

export async function resolveEffectiveRoutingOwner(
  runner: DbRunner,
  orderLineId: string,
  itemId: string,
  orderType: string,
): Promise<{ ownerType: 'OrderLine' | 'Item'; ownerId: string; stepCount: number }> {
  const ol = await runner.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM routing_steps WHERE owner_type = 'OrderLine' AND owner_id = $1 AND is_active = true`,
    [orderLineId],
  );
  if (Number(ol.rows[0]?.cnt || 0) > 0) {
    return { ownerType: 'OrderLine', ownerId: orderLineId, stepCount: Number(ol.rows[0].cnt) };
  }
  if (orderType === 'Custom') {
    return { ownerType: 'OrderLine', ownerId: orderLineId, stepCount: 0 };
  }
  const it = await runner.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM routing_steps WHERE owner_type = 'Item' AND owner_id = $1 AND is_active = true`,
    [itemId],
  );
  return { ownerType: 'Item', ownerId: itemId, stepCount: Number(it.rows[0]?.cnt || 0) };
}

export async function resolveEffectiveBomOwner(
  runner: DbRunner,
  orderLineId: string,
  itemId: string,
  orderType: string,
): Promise<{ ownerType: 'OrderLine' | 'Item'; ownerId: string; lineCount: number }> {
  const ol = await runner.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM bom_lines WHERE owner_type = 'OrderLine' AND owner_id = $1 AND is_active = true`,
    [orderLineId],
  );
  if (Number(ol.rows[0]?.cnt || 0) > 0) {
    return { ownerType: 'OrderLine', ownerId: orderLineId, lineCount: Number(ol.rows[0].cnt) };
  }
  if (orderType === 'Custom') {
    return { ownerType: 'OrderLine', ownerId: orderLineId, lineCount: 0 };
  }
  const it = await runner.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM bom_lines WHERE owner_type = 'Item' AND owner_id = $1 AND is_active = true`,
    [itemId],
  );
  return { ownerType: 'Item', ownerId: itemId, lineCount: Number(it.rows[0]?.cnt || 0) };
}

export async function lineHasStartedOperations(runner: DbRunner, orderLineId: string): Promise<boolean> {
  const r = await runner.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
      WHERE j.order_line_id = $1
        AND op.is_active = true
        AND (op.status IN ('Running', 'Paused', 'Completed') OR op.actual_start IS NOT NULL)`,
    [orderLineId],
  );
  return Number(r.rows[0]?.cnt || 0) > 0;
}

export async function computeOrderLinePlanState(
  runner: DbRunner,
  orderLineId: string,
  routePending: boolean,
): Promise<PlanState> {
  const liveId = await getLiveScenarioId(runner);
  const r = await runner.query<{ status: string; has_sched: boolean }>(
    `SELECT op.status,
            CASE WHEN os.id IS NOT NULL AND os.planned_start IS NOT NULL AND os.planned_end IS NOT NULL THEN true ELSE false END AS has_sched
       FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
      WHERE j.order_line_id = $1
        AND op.is_active = true
        AND b.is_active = true
        AND j.is_active = true`,
    [orderLineId, liveId],
  );
  return derivePlanState(
    routePending,
    r.rows.map((row) => ({ status: row.status, hasSchedule: row.has_sched })),
  );
}

/**
 * Copy routing (and optionally crew) from Item standard, Routing Template, or clear to blank.
 */
export async function copyRoutingToOrderLine(
  client: pg.PoolClient,
  orderLineId: string,
  source: 'item_standard' | 'template' | 'blank',
  templateId: string | null | undefined,
  userId: string,
): Promise<{ stepsCopied: number; linksCopied: number }> {
  const lineRes = await client.query<{ id: string; item_id: string; order_id: string; order_no: string }>(
    `SELECT ol.id, ol.item_id, ol.order_id, o.order_no
       FROM order_lines ol
       JOIN orders o ON o.id = ol.order_id
      WHERE ol.id = $1 AND ol.is_active = true`,
    [orderLineId],
  );
  const line = lineRes.rows[0];
  if (!line) throw new HttpError(404, 'not_found', 'Order line not found.');

  if (await lineHasStartedOperations(client, orderLineId)) {
    throw new HttpError(
      409,
      'routing_locked',
      'Cannot replace routing because production has already started on this line.',
    );
  }

  // Soft-clear existing OrderLine routing
  await client.query(`UPDATE routing_steps SET is_active = false, updated_at = now(), updated_by = $2 WHERE owner_type = 'OrderLine' AND owner_id = $1 AND is_active = true`, [orderLineId, userId]);
  await client.query(`UPDATE routing_links SET is_active = false, updated_at = now(), updated_by = $2 WHERE owner_type = 'OrderLine' AND owner_id = $1 AND is_active = true`, [orderLineId, userId]);
  await client.query(`UPDATE step_crew SET is_active = false, updated_at = now(), updated_by = $2 WHERE owner_type = 'OrderLine' AND owner_id = $1 AND is_active = true`, [orderLineId, userId]);

  if (source === 'blank') {
    await writeAuditLog({ userId, entity: 'routing', entityId: `OrderLine:${orderLineId}`, action: 'Update', after: { source: 'blank' } }, client);
    return { stepsCopied: 0, linksCopied: 0 };
  }

  const srcType = source === 'item_standard' ? 'Item' : 'Template';
  const srcId = source === 'item_standard' ? line.item_id : templateId;
  if (!srcId) {
    throw new HttpError(422, 'validation_error', 'Choose a routing template to copy from.');
  }

  const [steps, links, crew] = await Promise.all([
    client.query(`SELECT * FROM routing_steps WHERE owner_type = $1 AND owner_id = $2 AND is_active = true ORDER BY seq ASC, step_code ASC`, [srcType, srcId]),
    client.query(`SELECT * FROM routing_links WHERE owner_type = $1 AND owner_id = $2 AND is_active = true`, [srcType, srcId]),
    client.query(`SELECT * FROM step_crew WHERE owner_type = $1 AND owner_id = $2 AND is_active = true`, [srcType, srcId]),
  ]);

  for (const s of steps.rows) {
    await client.query(
      `INSERT INTO routing_steps (owner_type, owner_id, step_code, seq, name, machine_group_id, setup_min, repeat_setup_min, setup_family, run_min_per_unit, skill_id, min_skill_level, operators_needed, yield_pct, output_item_id, created_by, updated_by)
       VALUES ('OrderLine', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)`,
      [
        orderLineId, s.step_code, s.seq, s.name, s.machine_group_id,
        s.setup_min, s.repeat_setup_min, s.setup_family, s.run_min_per_unit,
        s.skill_id, s.min_skill_level, s.operators_needed, s.yield_pct, s.output_item_id, userId,
      ],
    );
  }
  for (const l of links.rows) {
    await client.query(
      `INSERT INTO routing_links (owner_type, owner_id, predecessor_step, successor_step, link_type, lag_min, lag_basis, transfer_mode, transfer_qty, transfer_pct, ff_lag_min, release_set_qty, qty_ratio, created_by, updated_by)
       VALUES ('OrderLine', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
      [
        orderLineId, l.predecessor_step, l.successor_step, l.link_type, l.lag_min, l.lag_basis,
        l.transfer_mode, l.transfer_qty, l.transfer_pct, l.ff_lag_min, l.release_set_qty, l.qty_ratio, userId,
      ],
    );
  }
  for (const c of crew.rows) {
    await client.query(
      `INSERT INTO step_crew (owner_type, owner_id, step_code, skill_id, role, count, min_skill_level, created_by, updated_by)
       VALUES ('OrderLine', $1, $2, $3, $4, $5, $6, $7, $7)`,
      [orderLineId, c.step_code, c.skill_id, c.role, c.count, c.min_skill_level, userId],
    );
  }

  await writeAuditLog(
    {
      userId,
      entity: 'routing',
      entityId: `OrderLine:${orderLineId}`,
      action: 'Update',
      after: { source, templateId: srcType === 'Template' ? srcId : null, stepsCopied: steps.rows.length, linksCopied: links.rows.length },
    },
    client,
  );

  if (steps.rows.length > 0) {
    await clearAutoRoutePendingIfValid(client, orderLineId, userId);
  }
  return { stepsCopied: steps.rows.length, linksCopied: links.rows.length };
}

/**
 * Copy BOM lines from Item standard into an OrderLine BOM (used by Custom orders & "Add from item BOM").
 */
export async function copyBomFromItemToOrderLine(
  client: pg.PoolClient,
  orderLineId: string,
  userId: string,
): Promise<{ linesCopied: number; skippedSteps: string[] }> {
  const lineRes = await client.query<{ id: string; item_id: string }>(
    `SELECT id, item_id FROM order_lines WHERE id = $1 AND is_active = true`,
    [orderLineId],
  );
  const line = lineRes.rows[0];
  if (!line) throw new HttpError(404, 'not_found', 'Order line not found.');

  const olSteps = await client.query<{ step_code: string }>(
    `SELECT step_code FROM routing_steps WHERE owner_type = 'OrderLine' AND owner_id = $1 AND is_active = true`,
    [orderLineId],
  );
  const validSteps = new Set(olSteps.rows.map((s) => s.step_code.toUpperCase()));

  const itemBom = await client.query(
    `SELECT * FROM bom_lines WHERE owner_type = 'Item' AND owner_id = $1 AND is_active = true ORDER BY step_code`,
    [line.item_id],
  );

  const skippedSteps: string[] = [];
  let linesCopied = 0;
  for (const b of itemBom.rows) {
    if (validSteps.size > 0 && !validSteps.has(String(b.step_code).toUpperCase())) {
      if (!skippedSteps.includes(b.step_code)) skippedSteps.push(b.step_code);
      continue;
    }
    await client.query(
      `INSERT INTO bom_lines (owner_type, owner_id, step_code, material_item_id, qty_per_unit, scrap_pct, supply, from_step_code, issue_timing, created_by, updated_by)
       VALUES ('OrderLine', $1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
       ON CONFLICT (owner_type, owner_id, UPPER(step_code), material_item_id) WHERE is_active = true
       DO UPDATE SET qty_per_unit = EXCLUDED.qty_per_unit, scrap_pct = EXCLUDED.scrap_pct, supply = EXCLUDED.supply, from_step_code = EXCLUDED.from_step_code, issue_timing = EXCLUDED.issue_timing, updated_at = now(), updated_by = $9`,
      [orderLineId, b.step_code, b.material_item_id, b.qty_per_unit, b.scrap_pct, b.supply, b.from_step_code, b.issue_timing, userId],
    );
    linesCopied++;
  }

  await writeAuditLog(
    { userId, entity: 'bom', entityId: `OrderLine:${orderLineId}`, action: 'Update', after: { source: 'item_standard', linesCopied, skippedSteps } },
    client,
  );
  if (linesCopied > 0) {
    await clearAutoBomPendingIfValid(client, orderLineId, userId);
  }
  return { linesCopied, skippedSteps };
}

/**
 * Ensure a Job and default batch B1 exist for an order line.
 */
export async function ensureJobAndBatches(
  client: pg.PoolClient,
  orderLineId: string,
  userId: string,
): Promise<{ jobId: string; jobNo: string; batches: { id: string; batch_no: number; batch_code: string; qty: number; due_date: string }[] }> {
  const lineRes = await client.query<{
    id: string;
    order_no: string;
    line_no: number;
    qty: string;
    due_date: Date | string;
    order_status: string;
  }>(
    `SELECT ol.id, o.order_no, ol.line_no, ol.qty, ol.due_date, o.status AS order_status
       FROM order_lines ol
       JOIN orders o ON o.id = ol.order_id
      WHERE ol.id = $1 AND ol.is_active = true`,
    [orderLineId],
  );
  const line = lineRes.rows[0];
  if (!line) throw new HttpError(404, 'not_found', 'Order line not found.');

  const jobNo = `${line.order_no}-L${line.line_no}`;
  let jobRes = await client.query<{ id: string; job_no: string }>(
    `SELECT id, job_no FROM jobs WHERE order_line_id = $1 AND is_active = true LIMIT 1`,
    [orderLineId],
  );
  if (!jobRes.rows[0]) {
    jobRes = await client.query<{ id: string; job_no: string }>(
      `INSERT INTO jobs (job_no, order_line_id, qty, status, due_date, created_by, updated_by)
       VALUES ($1, $2, $3, 'Planned', $4, $5, $5)
       RETURNING id, job_no`,
      [jobNo, orderLineId, Number(line.qty), parseDateOnly(line.due_date), userId],
    );
  } else {
    await client.query(
      `UPDATE jobs SET qty = $2, due_date = $3, updated_at = now(), updated_by = $4 WHERE id = $1`,
      [jobRes.rows[0].id, Number(line.qty), parseDateOnly(line.due_date), userId],
    );
  }
  const job = jobRes.rows[0];

  let batchRes = await client.query<{ id: string; batch_no: number; batch_code: string; qty: string; due_date: Date | string }>(
    `SELECT id, batch_no, batch_code, qty, due_date FROM batches WHERE job_id = $1 AND is_active = true ORDER BY batch_no ASC`,
    [job.id],
  );
  if (batchRes.rows.length === 0) {
    batchRes = await client.query<{ id: string; batch_no: number; batch_code: string; qty: string; due_date: Date | string }>(
      `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status, created_by, updated_by)
       VALUES ($1, 1, $2, $3, $4, 'Planned', $5, $5)
       RETURNING id, batch_no, batch_code, qty, due_date`,
      [job.id, `${job.job_no}-B1`, Number(line.qty), parseDateOnly(line.due_date), userId],
    );
  }

  return {
    jobId: job.id,
    jobNo: job.job_no,
    batches: batchRes.rows.map((b) => ({
      id: b.id,
      batch_no: Number(b.batch_no),
      batch_code: b.batch_code,
      qty: Number(b.qty),
      due_date: parseDateOnly(b.due_date),
    })),
  };
}

/**
 * Replace snapshots, unstarted operations, operation links, and material requirements for an order line.
 * Respects Section 22.1 (refuses if any op started when replacing routing) and Section 24.2/24.3 (D31 exact qty flow).
 */
export async function syncOrderLineArtifacts(
  client: pg.PoolClient,
  orderLineId: string,
  userId: string,
  options: { rebuildOperations?: boolean; rebuildMaterials?: boolean } = {},
): Promise<{ operationsCreated: number; materialRequirementsCreated: number }> {
  const rebuildOps = options.rebuildOperations !== false;
  const rebuildMats = options.rebuildMaterials !== false;

  const lineRes = await client.query<{
    id: string;
    order_id: string;
    order_type: string;
    order_status: string;
    item_id: string;
    uom: string;
    qty: string;
    due_date: Date | string;
    route_pending: boolean;
    bom_pending: boolean;
  }>(
    `SELECT ol.id, ol.order_id, o.order_type, o.status AS order_status, ol.item_id, ol.uom, ol.qty, ol.due_date,
            ol.route_pending, ol.bom_pending
       FROM order_lines ol
       JOIN orders o ON o.id = ol.order_id
      WHERE ol.id = $1 AND ol.is_active = true`,
    [orderLineId],
  );
  const line = lineRes.rows[0];
  if (!line) throw new HttpError(404, 'not_found', 'Order line not found.');

  const { jobId, batches } = await ensureJobAndBatches(client, orderLineId, userId);

  const routingOwner = await resolveEffectiveRoutingOwner(client, orderLineId, line.item_id, line.order_type);
  const bomOwner = await resolveEffectiveBomOwner(client, orderLineId, line.item_id, line.order_type);

  const [stepsRes, linksRes, crewRes, bomRes] = await Promise.all([
    routingOwner.stepCount > 0
      ? client.query(
          `SELECT rs.*, mg.id AS mg_id,
                  (SELECT m.department_id FROM machines m WHERE m.machine_group_id = mg.id AND m.is_active = true LIMIT 1) AS dept_id
             FROM routing_steps rs
             JOIN machine_groups mg ON mg.id = rs.machine_group_id
            WHERE rs.owner_type = $1 AND rs.owner_id = $2 AND rs.is_active = true
            ORDER BY rs.seq ASC, rs.step_code ASC`,
          [routingOwner.ownerType, routingOwner.ownerId],
        )
      : Promise.resolve({ rows: [] as pg.QueryResultRow[] }),
    routingOwner.stepCount > 0
      ? client.query(
          `SELECT * FROM routing_links WHERE owner_type = $1 AND owner_id = $2 AND is_active = true`,
          [routingOwner.ownerType, routingOwner.ownerId],
        )
      : Promise.resolve({ rows: [] as pg.QueryResultRow[] }),
    routingOwner.stepCount > 0
      ? client.query(
          `SELECT * FROM step_crew WHERE owner_type = $1 AND owner_id = $2 AND is_active = true`,
          [routingOwner.ownerType, routingOwner.ownerId],
        )
      : Promise.resolve({ rows: [] as pg.QueryResultRow[] }),
    bomOwner.lineCount > 0
      ? client.query(
          `SELECT b.*, i.uom AS material_uom
             FROM bom_lines b
             JOIN items i ON i.id = b.material_item_id
            WHERE b.owner_type = $1 AND b.owner_id = $2 AND b.is_active = true`,
          [bomOwner.ownerType, bomOwner.ownerId],
        )
      : Promise.resolve({ rows: [] as pg.QueryResultRow[] }),
  ]);

  let operationsCreated = 0;
  let materialRequirementsCreated = 0;

  if (rebuildOps && !line.route_pending && stepsRes.rows.length > 0) {
    if (await lineHasStartedOperations(client, orderLineId)) {
      throw new HttpError(
        409,
        'routing_locked',
        'Cannot update operations because production has already started on this line.',
      );
    }

    // Refresh routing snapshots
    await client.query(`UPDATE job_routing_steps_snapshot SET is_active = false WHERE job_id = $1`, [jobId]);
    await client.query(`UPDATE job_routing_links_snapshot SET is_active = false WHERE job_id = $1`, [jobId]);

    for (const s of stepsRes.rows) {
      const crewForStep = crewRes.rows
        .filter((c) => String(c.step_code).toUpperCase() === String(s.step_code).toUpperCase())
        .map((c) => ({ skill_id: c.skill_id, role: c.role, count: Number(c.count), min_skill_level: Number(c.min_skill_level) }));
      await client.query(
        `INSERT INTO job_routing_steps_snapshot (job_id, step_code, seq, name, machine_group_id, setup_min, repeat_setup_min, setup_family, run_min_per_unit, yield_pct, output_item_id, crew_json, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13, $13)`,
        [
          jobId, s.step_code, s.seq, s.name, s.machine_group_id,
          s.setup_min, s.repeat_setup_min, s.setup_family, s.run_min_per_unit,
          s.yield_pct, s.output_item_id, JSON.stringify(crewForStep), userId,
        ],
      );
    }
    for (const l of linksRes.rows) {
      await client.query(
        `INSERT INTO job_routing_links_snapshot (job_id, predecessor_step, successor_step, link_type, lag_min, lag_basis, transfer_mode, transfer_qty, transfer_pct, ff_lag_min, release_set_qty, qty_ratio, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
        [
          jobId, l.predecessor_step, l.successor_step, l.link_type, l.lag_min, l.lag_basis,
          l.transfer_mode, l.transfer_qty, l.transfer_pct, l.ff_lag_min, l.release_set_qty, l.qty_ratio, userId,
        ],
      );
    }

    // Soft-delete unstarted operations & schedules/links for this job's batches
    for (const b of batches) {
      await client.query(
        `UPDATE operation_schedules os
            SET is_active = false, updated_at = now(), updated_by = $2
           FROM operations op
          WHERE os.operation_id = op.id AND op.batch_id = $1 AND op.is_active = true AND os.is_active = true`,
        [b.id, userId],
      );
      await client.query(
        `UPDATE operation_links SET is_active = false, updated_at = now(), updated_by = $2 WHERE batch_id = $1 AND is_active = true`,
        [b.id, userId],
      );
      await client.query(
        `UPDATE operations SET is_active = false, updated_at = now(), updated_by = $2 WHERE batch_id = $1 AND is_active = true`,
        [b.id, userId],
      );

      const flow = computeQuantityFlow(
        b.qty,
        line.uom,
        stepsRes.rows.map((s) => ({ step_code: String(s.step_code), yield_pct: Number(s.yield_pct || 100) })),
        linksRes.rows.map((l) => ({
          predecessor_step: String(l.predecessor_step),
          successor_step: String(l.successor_step),
          qty_ratio: Number(l.qty_ratio || 1),
        })),
      );

      const opIdByStep = new Map<string, string>();
      for (const s of stepsRes.rows) {
        const code = String(s.step_code);
        const q = flow.get(code) || { input_qty: b.qty, output_qty: b.qty, input_qty_exact: b.qty, output_qty_exact: b.qty };
        const crewForStep = crewRes.rows
          .filter((c) => String(c.step_code).toUpperCase() === code.toUpperCase())
          .map((c) => ({ skill_id: c.skill_id, role: c.role, count: Number(c.count), min_skill_level: Number(c.min_skill_level) }));
        const totalOps = crewForStep
          .filter((c) => c.role === 'Operator')
          .reduce((sum, c) => sum + c.count, 0) || Number(s.operators_needed || 1);
        const plannedMinutes = Math.max(0, Math.round(Number(s.setup_min || 0) + q.input_qty * Number(s.run_min_per_unit || 0)));
        const opInsert = await client.query<{ id: string }>(
          `INSERT INTO operations (
             batch_id, step_code, routing_seq, name, machine_group_id, department_id,
             planned_minutes, input_qty, output_qty, setup_family, setup_applied_min,
             operators_needed, crew_json, status, created_by, updated_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::jsonb, 'Unscheduled', $14, $14)
           RETURNING id`,
          [
            b.id, code, s.seq, s.name, s.machine_group_id, s.dept_id || null,
            plannedMinutes, q.input_qty, q.output_qty, s.setup_family || null, Number(s.setup_min || 0),
            totalOps, JSON.stringify(crewForStep), userId,
          ],
        );
        opIdByStep.set(code.toUpperCase(), opInsert.rows[0].id);
        operationsCreated++;
      }

      for (const l of linksRes.rows) {
        const predId = opIdByStep.get(String(l.predecessor_step).toUpperCase());
        const succId = opIdByStep.get(String(l.successor_step).toUpperCase());
        if (!predId || !succId) continue;
        await client.query(
          `INSERT INTO operation_links (
             batch_id, predecessor_operation_id, successor_operation_id, link_type,
             lag_min, lag_basis, transfer_mode, transfer_qty, transfer_pct, ff_lag_min,
             release_set_qty, qty_ratio, created_by, updated_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
          [
            b.id, predId, succId, l.link_type, l.lag_min, l.lag_basis,
            l.transfer_mode, l.transfer_qty, l.transfer_pct, l.ff_lag_min,
            l.release_set_qty, l.qty_ratio, userId,
          ],
        );
      }
    }
  }

  if (rebuildMats && !line.bom_pending && bomRes.rows.length > 0 && stepsRes.rows.length > 0) {
    await client.query(`UPDATE job_bom_snapshot SET is_active = false WHERE job_id = $1`, [jobId]);
    for (const bm of bomRes.rows) {
      await client.query(
        `INSERT INTO job_bom_snapshot (job_id, step_code, material_item_id, qty_per_unit, scrap_pct, supply, from_step_code, issue_timing, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)`,
        [
          jobId, bm.step_code, bm.material_item_id, bm.qty_per_unit, bm.scrap_pct,
          bm.supply, bm.from_step_code, bm.issue_timing, userId,
        ],
      );
    }

    // Remove previous non-issued requirements for this job
    await client.query(
      `UPDATE material_requirements SET is_active = false, updated_at = now(), updated_by = $2
        WHERE job_id = $1 AND issued_qty = 0 AND is_active = true`,
      [jobId, userId],
    );

    // Preload stock balances & open POs for status checks
    const rmIds = [...new Set(bomRes.rows.map((bm) => String(bm.material_item_id)))];
    const [stockRes, poRes] = await Promise.all([
      client.query<{ item_id: string; total_on_hand: string }>(
        `SELECT item_id, COALESCE(SUM(on_hand_qty), 0)::text AS total_on_hand
           FROM stock_balances WHERE item_id = ANY($1::uuid[]) AND is_active = true GROUP BY item_id`,
        [rmIds],
      ),
      client.query<{ item_id: string; total_open: string }>(
        `SELECT item_id, COALESCE(SUM(qty), 0)::text AS total_open
           FROM purchase_receipts_expected WHERE item_id = ANY($1::uuid[]) AND status = 'Open' AND is_active = true GROUP BY item_id`,
        [rmIds],
      ),
    ]);
    const stockMap = new Map(stockRes.rows.map((r) => [r.item_id, Number(r.total_on_hand)]));
    const poMap = new Map(poRes.rows.map((r) => [r.item_id, Number(r.total_open)]));

    for (const b of batches) {
      const flow = computeQuantityFlow(
        b.qty,
        line.uom,
        stepsRes.rows.map((s) => ({ step_code: String(s.step_code), yield_pct: Number(s.yield_pct || 100) })),
        linksRes.rows.map((l) => ({
          predecessor_step: String(l.predecessor_step),
          successor_step: String(l.successor_step),
          qty_ratio: Number(l.qty_ratio || 1),
        })),
      );
      for (const bm of bomRes.rows) {
        const stepFlow = flow.get(String(bm.step_code));
        const stepInput = stepFlow ? stepFlow.input_qty_exact : b.qty;
        const reqQty = computeMaterialRequirementQty(
          stepInput,
          Number(bm.qty_per_unit),
          Number(bm.scrap_pct || 0),
          String(bm.material_uom || 'kg'),
        );
        const isFromStep = bm.supply === 'Earlier step';
        let status: 'Covered' | 'Covered by incoming' | 'Short' | 'From step' = 'From step';
        if (!isFromStep) {
          const onHand = stockMap.get(String(bm.material_item_id)) ?? 0;
          const openPo = poMap.get(String(bm.material_item_id)) ?? 0;
          if (onHand >= reqQty - 1e-9) status = 'Covered';
          else if (onHand + openPo >= reqQty - 1e-9) status = 'Covered by incoming';
          else status = 'Short';
        }
        await client.query(
          `INSERT INTO material_requirements (
             job_id, batch_id, step_code, rm_item_id, required_qty, issue_timing,
             status, supply, from_step_code, created_by, updated_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
          [
            jobId, b.id, bm.step_code, bm.material_item_id, reqQty, bm.issue_timing,
            status, bm.supply || 'Stock', bm.from_step_code || null, userId,
          ],
        );
        materialRequirementsCreated++;
      }
    }
  }

  return { operationsCreated, materialRequirementsCreated };
}

/**
 * T47 hook: when an OrderLine routing is saved with >=1 step, clear auto route_pending and generate ops.
 */
export async function clearAutoRoutePendingIfValid(
  client: pg.PoolClient,
  orderLineId: string,
  userId: string,
): Promise<boolean> {
  const lineRes = await client.query<{
    id: string;
    order_id: string;
    order_status: string;
    order_type: string;
    item_id: string;
    route_pending: boolean;
    route_pending_source: string | null;
  }>(
    `SELECT ol.id, ol.order_id, o.status AS order_status, o.order_type, ol.item_id, ol.route_pending, ol.route_pending_source
       FROM order_lines ol JOIN orders o ON o.id = ol.order_id
      WHERE ol.id = $1 AND ol.is_active = true`,
    [orderLineId],
  );
  const line = lineRes.rows[0];
  if (!line) return false;

  const owner = await resolveEffectiveRoutingOwner(client, orderLineId, line.item_id, line.order_type);
  if (owner.stepCount === 0) return false;

  let cleared = false;
  if (line.route_pending && line.route_pending_source === 'auto') {
    await client.query(
      `UPDATE order_lines
          SET route_pending = false, route_pending_source = NULL, route_pending_note = NULL,
              route_expected_date = NULL, route_pending_since = NULL, updated_at = now(), updated_by = $2
        WHERE id = $1`,
      [orderLineId, userId],
    );
    await client.query(
      `UPDATE order_flag_events
          SET cleared_at = now(), end_reason = 'Defined', updated_at = now(), updated_by = $2
        WHERE order_line_id = $1 AND flag = 'route_pending' AND cleared_at IS NULL AND is_active = true`,
      [orderLineId, userId],
    );
    await writeAuditLog(
      { userId, entity: 'order_flag', entityId: orderLineId, action: 'Update', after: { flag: 'route_pending', cleared: true, reason: 'Defined' } },
      client,
    );
    cleared = true;
  }

  // On Confirmed / Released / In production / On hold orders, create or refresh unstarted ops & materials
  if (['Confirmed', 'Released', 'In production', 'On hold'].includes(line.order_status)) {
    const started = await lineHasStartedOperations(client, orderLineId);
    if (!started) {
      await syncOrderLineArtifacts(client, orderLineId, userId, {
        rebuildOperations: true,
        rebuildMaterials: true,
      });
    }
  }
  return cleared;
}

/**
 * T47 hook: when an OrderLine BOM is saved with >=1 line, clear auto bom_pending and generate material requirements.
 */
export async function clearAutoBomPendingIfValid(
  client: pg.PoolClient,
  orderLineId: string,
  userId: string,
): Promise<boolean> {
  const lineRes = await client.query<{
    id: string;
    order_id: string;
    order_status: string;
    order_type: string;
    item_id: string;
    bom_pending: boolean;
    bom_pending_source: string | null;
  }>(
    `SELECT ol.id, ol.order_id, o.status AS order_status, o.order_type, ol.item_id, ol.bom_pending, ol.bom_pending_source
       FROM order_lines ol JOIN orders o ON o.id = ol.order_id
      WHERE ol.id = $1 AND ol.is_active = true`,
    [orderLineId],
  );
  const line = lineRes.rows[0];
  if (!line) return false;

  const owner = await resolveEffectiveBomOwner(client, orderLineId, line.item_id, line.order_type);
  if (owner.lineCount === 0) return false;

  let cleared = false;
  if (line.bom_pending && line.bom_pending_source === 'auto') {
    await client.query(
      `UPDATE order_lines
          SET bom_pending = false, bom_pending_source = NULL, bom_pending_note = NULL,
              bom_expected_date = NULL, bom_pending_since = NULL, updated_at = now(), updated_by = $2
        WHERE id = $1`,
      [orderLineId, userId],
    );
    await client.query(
      `UPDATE order_flag_events
          SET cleared_at = now(), end_reason = 'Defined', updated_at = now(), updated_by = $2
        WHERE order_line_id = $1 AND flag = 'bom_pending' AND cleared_at IS NULL AND is_active = true`,
      [orderLineId, userId],
    );
    await writeAuditLog(
      { userId, entity: 'order_flag', entityId: orderLineId, action: 'Update', after: { flag: 'bom_pending', cleared: true, reason: 'Defined' } },
      client,
    );
    cleared = true;
  }

  if (['Confirmed', 'Released', 'In production', 'On hold'].includes(line.order_status)) {
    await syncOrderLineArtifacts(client, orderLineId, userId, {
      rebuildOperations: false,
      rebuildMaterials: true,
    });
  }
  return cleared;
}

/**
 * Confirm an order (Section 30.3 / T46).
 */
export async function confirmOrderTx(
  client: pg.PoolClient,
  orderNo: string,
  userId: string,
  options: { markPendingIfMissing?: boolean } = {},
): Promise<{
  order_no: string;
  status: string;
  pendingLines: { line_no: number; missing: ('routing' | 'bom')[] }[];
}> {
  const orderRes = await client.query<{
    id: string;
    order_no: string;
    status: string;
    order_type: string;
    status_before_hold: string | null;
  }>(
    `SELECT id, order_no, status, order_type, status_before_hold
       FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
    [orderNo],
  );
  const order = orderRes.rows[0];
  if (!order) throw new HttpError(404, 'not_found', `Order ${orderNo} not found.`);

  const transition = canTransitionOrderStatus(order.status, 'Confirmed', order.status_before_hold);
  if (!transition.ok) {
    throw new HttpError(409, 'invalid_status_move', transition.message);
  }

  const linesRes = await client.query<{
    id: string;
    line_no: number;
    item_id: string;
    route_pending: boolean;
    route_pending_source: string | null;
    bom_pending: boolean;
    bom_pending_source: string | null;
  }>(
    `SELECT id, line_no, item_id, route_pending, route_pending_source, bom_pending, bom_pending_source
       FROM order_lines WHERE order_id = $1 AND is_active = true ORDER BY line_no ASC`,
    [order.id],
  );
  if (linesRes.rows.length === 0) {
    throw new HttpError(422, 'no_lines', 'Add at least one order line before confirming.');
  }

  const pendingLines: { line_no: number; missing: ('routing' | 'bom')[] }[] = [];
  const lineChecks: {
    lineId: string;
    lineNo: number;
    routeMissing: boolean;
    bomMissing: boolean;
    routeAlreadyPending: boolean;
    bomAlreadyPending: boolean;
  }[] = [];

  for (const l of linesRes.rows) {
    const [rOwner, bOwner] = await Promise.all([
      resolveEffectiveRoutingOwner(client, l.id, l.item_id, order.order_type),
      resolveEffectiveBomOwner(client, l.id, l.item_id, order.order_type),
    ]);
    const routeMissing = rOwner.stepCount === 0 && !l.route_pending;
    const bomMissing = bOwner.lineCount === 0 && !l.bom_pending;
    lineChecks.push({
      lineId: l.id,
      lineNo: l.line_no,
      routeMissing,
      bomMissing,
      routeAlreadyPending: l.route_pending,
      bomAlreadyPending: l.bom_pending,
    });
    if ((routeMissing || bomMissing) && !options.markPendingIfMissing) {
      if (routeMissing) {
        throw new HttpError(
          422,
          'routing_missing',
          `Line ${l.line_no}: routing is not defined. Define it or mark it Route pending.`,
          { line_no: l.line_no, missing: 'routing' },
        );
      }
      if (bomMissing) {
        throw new HttpError(
          422,
          'bom_missing',
          `Line ${l.line_no}: BOM is not defined. Define it or mark it BOM pending.`,
          { line_no: l.line_no, missing: 'bom' },
        );
      }
    }
    const missing: ('routing' | 'bom')[] = [];
    if (routeMissing || l.route_pending) missing.push('routing');
    if (bomMissing || l.bom_pending) missing.push('bom');
    if (missing.length > 0) pendingLines.push({ line_no: l.line_no, missing });
  }

  // Update order status
  await client.query(
    `UPDATE orders SET status = 'Confirmed', confirmed_at = COALESCE(confirmed_at, now()), updated_at = now(), updated_by = $2 WHERE id = $1`,
    [order.id, userId],
  );

  // Set auto pending flags and build artifacts for complete parts
  for (const c of lineChecks) {
    if (c.routeMissing && options.markPendingIfMissing) {
      await client.query(
        `UPDATE order_lines
            SET route_pending = true, route_pending_source = 'auto', route_pending_since = now(),
                status = 'Confirmed', updated_at = now(), updated_by = $2
          WHERE id = $1`,
        [c.lineId, userId],
      );
      await client.query(
        `INSERT INTO order_flag_events (order_id, order_line_id, flag, source, set_by, created_by, updated_by)
         VALUES ($1, $2, 'route_pending', 'auto', $3, $3, $3)`,
        [order.id, c.lineId, userId],
      );
    }
    if (c.bomMissing && options.markPendingIfMissing) {
      await client.query(
        `UPDATE order_lines
            SET bom_pending = true, bom_pending_source = 'auto', bom_pending_since = now(),
                status = 'Confirmed', updated_at = now(), updated_by = $2
          WHERE id = $1`,
        [c.lineId, userId],
      );
      await client.query(
        `INSERT INTO order_flag_events (order_id, order_line_id, flag, source, set_by, created_by, updated_by)
         VALUES ($1, $2, 'bom_pending', 'auto', $3, $3, $3)`,
        [order.id, c.lineId, userId],
      );
    }
    await client.query(
      `UPDATE order_lines SET status = 'Confirmed', updated_at = now(), updated_by = $2 WHERE id = $1`,
      [c.lineId, userId],
    );
    await syncOrderLineArtifacts(client, c.lineId, userId, {
      rebuildOperations: !c.routeMissing && !c.routeAlreadyPending,
      rebuildMaterials: !c.bomMissing && !c.bomAlreadyPending,
    });
  }

  await writeAuditLog(
    {
      userId,
      entity: 'order',
      entityId: order.order_no,
      action: 'Update',
      before: { status: order.status },
      after: { status: 'Confirmed', markPendingIfMissing: Boolean(options.markPendingIfMissing), pendingLines },
    },
    client,
  );

  return { order_no: order.order_no, status: 'Confirmed', pendingLines };
}

/**
 * Release an order (Section 30.3 / T48 / T61).
 */
export async function releaseOrderTx(
  client: pg.PoolClient,
  orderNo: string,
  userId: string,
  options: { releaseReadyOnly?: boolean; confirmMaterialShort?: boolean } = {},
): Promise<{
  order_no: string;
  status: string;
  releasedLines: number[];
  blockedLines: { line_no: number; reason: string; code: string }[];
  materialShortLines: number[];
}> {
  const orderRes = await client.query<{
    id: string;
    order_no: string;
    status: string;
    status_before_hold: string | null;
  }>(
    `SELECT id, order_no, status, status_before_hold
       FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
    [orderNo],
  );
  const order = orderRes.rows[0];
  if (!order) throw new HttpError(404, 'not_found', `Order ${orderNo} not found.`);

  if (order.status === 'On hold') {
    throw new HttpError(409, 'order_on_hold', 'Order is on hold.');
  }
  const transition = canTransitionOrderStatus(order.status, 'Released', order.status_before_hold);
  if (!transition.ok) {
    throw new HttpError(409, 'invalid_status_move', transition.message);
  }

  const linesRes = await client.query<{
    id: string;
    line_no: number;
    status: string;
    route_pending: boolean;
    bom_pending: boolean;
    material_shortage_manual: boolean;
  }>(
    `SELECT id, line_no, status, route_pending, bom_pending, material_shortage_manual
       FROM order_lines WHERE order_id = $1 AND is_active = true ORDER BY line_no ASC`,
    [order.id],
  );

  const readyLines: string[] = [];
  const releasedLines: number[] = [];
  const blockedLines: { line_no: number; reason: string; code: string }[] = [];
  const materialShortLines: number[] = [];

  for (const l of linesRes.rows) {
    if (l.route_pending) {
      blockedLines.push({ line_no: l.line_no, code: 'route_pending', reason: `Line ${l.line_no} is waiting for its routing.` });
      continue;
    }
    if (l.bom_pending) {
      blockedLines.push({ line_no: l.line_no, code: 'bom_pending', reason: `Line ${l.line_no} is waiting for its BOM.` });
      continue;
    }
    const planState = await computeOrderLinePlanState(client, l.id, l.route_pending);
    if (planState === 'not_planned' || planState === 'no_operations') {
      blockedLines.push({ line_no: l.line_no, code: 'not_planned', reason: `Line ${l.line_no} is not planned.` });
      continue;
    }
    // Check material shortage (auto or manual)
    const shortRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM material_requirements mr
         JOIN jobs j ON j.id = mr.job_id
        WHERE j.order_line_id = $1 AND mr.is_active = true AND mr.status = 'Short'`,
      [l.id],
    );
    if (l.material_shortage_manual || Number(shortRes.rows[0]?.cnt || 0) > 0) {
      materialShortLines.push(l.line_no);
    }
    readyLines.push(l.id);
    releasedLines.push(l.line_no);
  }

  if (blockedLines.length > 0 && !options.releaseReadyOnly) {
    throw new HttpError(422, 'release_blocked', blockedLines[0].reason, {
      blockedLines,
      readyLines: releasedLines,
      materialShortLines,
    });
  }
  if (readyLines.length === 0) {
    throw new HttpError(422, 'release_blocked', blockedLines[0]?.reason || 'No lines are ready to release.', {
      blockedLines,
      readyLines: [],
      materialShortLines,
    });
  }
  if (materialShortLines.length > 0 && !options.confirmMaterialShort) {
    throw new HttpError(409, 'material_short_confirm', `Material is short on line(s) ${materialShortLines.join(', ')}. Confirm release anyway?`, {
      blockedLines,
      readyLines: releasedLines,
      materialShortLines,
    });
  }

  // Release ready lines
  await client.query(
    `UPDATE order_lines SET status = 'Released', updated_at = now(), updated_by = $2 WHERE id = ANY($1::uuid[])`,
    [readyLines, userId],
  );
  await client.query(
    `UPDATE jobs SET status = 'Released', released_at = COALESCE(released_at, now()), updated_at = now(), updated_by = $2
      WHERE order_line_id = ANY($1::uuid[]) AND is_active = true`,
    [readyLines, userId],
  );
  await client.query(
    `UPDATE batches b SET status = 'Released', updated_at = now(), updated_by = $2
       FROM jobs j
      WHERE b.job_id = j.id AND j.order_line_id = ANY($1::uuid[]) AND b.is_active = true AND b.status = 'Planned'`,
    [readyLines, userId],
  );
  await client.query(
    `UPDATE orders SET status = 'Released', updated_at = now(), updated_by = $2 WHERE id = $1`,
    [order.id, userId],
  );

  await writeAuditLog(
    {
      userId,
      entity: 'order',
      entityId: order.order_no,
      action: 'Update',
      before: { status: order.status },
      after: { status: 'Released', releasedLines, blockedLines, materialShortLines },
    },
    client,
  );

  return { order_no: order.order_no, status: 'Released', releasedLines, blockedLines, materialShortLines };
}

/**
 * Put an order on hold (Section 30.4.4 / T49 / T52).
 */
export async function holdOrderTx(
  client: pg.PoolClient,
  orderNo: string,
  userId: string,
  input: {
    reason: HoldReason | string;
    note?: string | null;
    hold_until?: string | Date | null;
    keep_slots?: boolean;
  },
  now: Date = new Date(),
): Promise<{ order_no: string; status: string; status_before_hold: string; hold_until: string | null; hold_keeps_slots: boolean; released_slots: number }> {
  const valid = validateHoldRequest(input, now);
  if (!valid.ok) {
    throw new HttpError(422, valid.code, valid.message);
  }

  const orderRes = await client.query<{
    id: string;
    order_no: string;
    status: string;
    status_before_hold: string | null;
  }>(
    `SELECT id, order_no, status, status_before_hold
       FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
    [orderNo],
  );
  const order = orderRes.rows[0];
  if (!order) throw new HttpError(404, 'not_found', `Order ${orderNo} not found.`);

  const transition = canTransitionOrderStatus(order.status, 'On hold', order.status_before_hold);
  if (!transition.ok) {
    throw new HttpError(409, 'invalid_status_move', transition.message);
  }

  const defaultKeep = await getBooleanSetting(client, 'hold_keeps_slots', false);
  const keepSlots = typeof input.keep_slots === 'boolean' ? input.keep_slots : defaultKeep;

  await client.query(
    `UPDATE orders
        SET status = 'On hold',
            status_before_hold = $2,
            hold_reason = $3,
            hold_note = $4,
            hold_until = $5,
            hold_keeps_slots = $6,
            held_by = $7,
            held_at = $8,
            updated_at = now(),
            updated_by = $7
      WHERE id = $1`,
    [
      order.id,
      order.status,
      input.reason,
      (input.note || '').trim() || null,
      valid.holdUntilDate,
      keepSlots,
      userId,
      now,
    ],
  );

  await client.query(
    `INSERT INTO order_flag_events (order_id, flag, source, set_at, set_by, note, expected_date, created_by, updated_by)
     VALUES ($1, 'on_hold', 'manual', $2, $3, $4, $5, $3, $3)`,
    [
      order.id,
      now,
      userId,
      (input.note || '').trim() || input.reason,
      valid.holdUntilDate ? toIstDateOnly(valid.holdUntilDate) : null,
    ],
  );

  await client.query(
    `UPDATE jobs SET status = 'On hold', updated_at = now(), updated_by = $2
      WHERE order_line_id IN (SELECT id FROM order_lines WHERE order_id = $1 AND is_active = true)
        AND is_active = true AND status <> 'Cancelled'`,
    [order.id, userId],
  );

  let releasedSlots = 0;
  if (!keepSlots) {
    const liveId = await getLiveScenarioId(client);
    if (liveId) {
      const rel = await client.query<{ op_id: string }>(
        `UPDATE operation_schedules os
            SET is_active = false, updated_at = now(), updated_by = $3
           FROM operations op
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
          WHERE os.operation_id = op.id
            AND os.scenario_id = $2
            AND ol.order_id = $1
            AND os.is_active = true
            AND op.status IN ('Unscheduled', 'Scheduled', 'Ready')
            AND op.actual_start IS NULL
          RETURNING op.id AS op_id`,
        [order.id, liveId, userId],
      );
      releasedSlots = rel.rows.length;
      if (releasedSlots > 0) {
        await client.query(
          `UPDATE operations SET status = 'Unscheduled', updated_at = now(), updated_by = $2
            WHERE id = ANY($1::uuid[])`,
          [rel.rows.map((r) => r.op_id), userId],
        );
      }
    }
  }

  await writeAuditLog(
    {
      userId,
      entity: 'order',
      entityId: order.order_no,
      action: 'Update',
      before: { status: order.status },
      after: {
        status: 'On hold',
        status_before_hold: order.status,
        hold_reason: input.reason,
        hold_until: valid.holdUntilDate ? valid.holdUntilDate.toISOString() : null,
        hold_keeps_slots: keepSlots,
        released_slots: releasedSlots,
      },
    },
    client,
  );

  return {
    order_no: order.order_no,
    status: 'On hold',
    status_before_hold: order.status,
    hold_until: valid.holdUntilDate ? valid.holdUntilDate.toISOString() : null,
    hold_keeps_slots: keepSlots,
    released_slots: releasedSlots,
  };
}

/**
 * Change hold end date / reason / note on an already On hold order (Section 30.4.4).
 */
export async function updateHoldTx(
  client: pg.PoolClient,
  orderNo: string,
  userId: string,
  input: { reason?: string; note?: string | null; hold_until?: string | Date | null },
  now: Date = new Date(),
): Promise<{ order_no: string; hold_until: string | null; hold_reason: string }> {
  const orderRes = await client.query<{
    id: string;
    order_no: string;
    status: string;
    hold_reason: string | null;
    hold_note: string | null;
    hold_until: Date | null;
  }>(
    `SELECT id, order_no, status, hold_reason, hold_note, hold_until
       FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
    [orderNo],
  );
  const order = orderRes.rows[0];
  if (!order) throw new HttpError(404, 'not_found', `Order ${orderNo} not found.`);
  if (order.status !== 'On hold') {
    throw new HttpError(409, 'not_on_hold', 'Order is not currently on hold.');
  }
  const nextReason = input.reason || order.hold_reason || 'other';
  const nextNote = input.note !== undefined ? input.note : order.hold_note;
  const nextHoldUntil = input.hold_until !== undefined ? input.hold_until : order.hold_until;
  const valid = validateHoldRequest({ reason: nextReason, note: nextNote, hold_until: nextHoldUntil }, now);
  if (!valid.ok) throw new HttpError(422, valid.code, valid.message);

  await client.query(
    `UPDATE orders SET hold_reason = $2, hold_note = $3, hold_until = $4, updated_at = now(), updated_by = $5 WHERE id = $1`,
    [order.id, nextReason, (nextNote || '').trim() || null, valid.holdUntilDate, userId],
  );
  await writeAuditLog(
    {
      userId,
      entity: 'order',
      entityId: order.order_no,
      action: 'Update',
      before: { hold_reason: order.hold_reason, hold_until: order.hold_until },
      after: { hold_reason: nextReason, hold_until: valid.holdUntilDate },
    },
    client,
  );
  return {
    order_no: order.order_no,
    hold_reason: nextReason,
    hold_until: valid.holdUntilDate ? valid.holdUntilDate.toISOString() : null,
  };
}

/**
 * Resume an On hold order back to its previous status (Section 30.4.4 / T49).
 */
export async function resumeOrderTx(
  client: pg.PoolClient,
  orderNo: string,
  userId: string | null,
  endReason: 'Resumed early' | 'Ended automatically' = 'Resumed early',
  now: Date = new Date(),
): Promise<{ order_no: string; status: string }> {
  const orderRes = await client.query<{
    id: string;
    order_no: string;
    status: string;
    status_before_hold: string | null;
    hold_until: Date | null;
  }>(
    `SELECT id, order_no, status, status_before_hold, hold_until
       FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
    [orderNo],
  );
  const order = orderRes.rows[0];
  if (!order) throw new HttpError(404, 'not_found', `Order ${orderNo} not found.`);
  if (order.status !== 'On hold') {
    throw new HttpError(409, 'not_on_hold', 'Order is not currently on hold.');
  }
  const restoreTo = order.status_before_hold || 'Draft';

  await client.query(
    `UPDATE orders
        SET status = $2,
            status_before_hold = NULL,
            hold_reason = NULL,
            hold_note = NULL,
            hold_until = NULL,
            held_by = NULL,
            held_at = NULL,
            updated_at = now(),
            updated_by = $3
      WHERE id = $1`,
    [order.id, restoreTo, userId],
  );
  await client.query(
    `UPDATE jobs
        SET status = CASE WHEN released_at IS NOT NULL THEN 'Released' ELSE 'Planned' END,
            updated_at = now(),
            updated_by = $2
      WHERE order_line_id IN (SELECT id FROM order_lines WHERE order_id = $1 AND is_active = true)
        AND is_active = true AND status = 'On hold'`,
    [order.id, userId],
  );
  await client.query(
    `UPDATE order_flag_events
        SET cleared_at = $2, end_reason = $3, updated_at = now(), updated_by = $4
      WHERE order_id = $1 AND flag = 'on_hold' AND cleared_at IS NULL AND is_active = true`,
    [order.id, now, endReason, userId],
  );

  await writeAuditLog(
    {
      userId,
      entity: 'order',
      entityId: order.order_no,
      action: 'Update',
      before: { status: 'On hold', hold_until: order.hold_until },
      after: { status: restoreTo, end_reason: endReason },
    },
    client,
  );
  return { order_no: order.order_no, status: restoreTo };
}

/**
 * Cancel an order (Draft / Confirmed / On hold / Released).
 */
export async function cancelOrderTx(
  client: pg.PoolClient,
  orderNo: string,
  userId: string,
): Promise<{ order_no: string; status: string }> {
  const orderRes = await client.query<{
    id: string;
    order_no: string;
    status: string;
    status_before_hold: string | null;
  }>(
    `SELECT id, order_no, status, status_before_hold
       FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
    [orderNo],
  );
  const order = orderRes.rows[0];
  if (!order) throw new HttpError(404, 'not_found', `Order ${orderNo} not found.`);

  const transition = canTransitionOrderStatus(order.status, 'Cancelled', order.status_before_hold);
  if (!transition.ok) throw new HttpError(409, 'invalid_status_move', transition.message);

  await client.query(
    `UPDATE orders SET status = 'Cancelled', hold_reason = NULL, hold_note = NULL, hold_until = NULL, status_before_hold = NULL, updated_at = now(), updated_by = $2 WHERE id = $1`,
    [order.id, userId],
  );
  await client.query(
    `UPDATE order_lines SET status = 'Cancelled', updated_at = now(), updated_by = $2 WHERE order_id = $1 AND is_active = true`,
    [order.id, userId],
  );
  await client.query(
    `UPDATE jobs SET status = 'Cancelled', updated_at = now(), updated_by = $2
      WHERE order_line_id IN (SELECT id FROM order_lines WHERE order_id = $1)
        AND is_active = true`,
    [order.id, userId],
  );
  await client.query(
    `UPDATE order_flag_events SET cleared_at = now(), end_reason = 'Order cancelled', updated_at = now(), updated_by = $2
      WHERE order_id = $1 AND cleared_at IS NULL AND is_active = true`,
    [order.id, userId],
  );
  const liveId = await getLiveScenarioId(client);
  if (liveId) {
    await client.query(
      `UPDATE operation_schedules os SET is_active = false, updated_at = now(), updated_by = $3
         FROM operations op JOIN batches b ON b.id = op.batch_id JOIN jobs j ON j.id = b.job_id JOIN order_lines ol ON ol.id = j.order_line_id
        WHERE os.operation_id = op.id AND os.scenario_id = $2 AND ol.order_id = $1 AND os.is_active = true AND op.actual_start IS NULL`,
      [order.id, liveId, userId],
    );
  }
  await client.query(
    `UPDATE operations op SET status = 'Cancelled', updated_at = now(), updated_by = $2
       FROM batches b JOIN jobs j ON j.id = b.job_id JOIN order_lines ol ON ol.id = j.order_line_id
      WHERE op.batch_id = b.id AND ol.order_id = $1 AND op.is_active = true AND op.actual_start IS NULL`,
    [order.id, userId],
  );
  await writeAuditLog(
    { userId, entity: 'order', entityId: order.order_no, action: 'Update', before: { status: order.status }, after: { status: 'Cancelled' } },
    client,
  );
  return { order_no: order.order_no, status: 'Cancelled' };
}

/**
 * Background Job: Auto-resume orders whose hold_until has passed (Section 30.4.4 / T50).
 */
export async function runHoldAutoExpiryJob(
  now: Date = new Date(),
  client?: pg.PoolClient,
): Promise<{ resumedOrders: string[] }> {
  const exec = async (c: pg.PoolClient) => {
    const expired = await c.query<{ id: string; order_no: string; status_before_hold: string | null }>(
      `SELECT id, order_no, status_before_hold
         FROM orders
        WHERE is_active = true AND status = 'On hold' AND hold_until IS NOT NULL AND hold_until <= $1`,
      [now],
    );
    const resumedOrders: string[] = [];
    for (const o of expired.rows) {
      const res = await resumeOrderTx(c, o.order_no, null, 'Ended automatically', now);
      await c.query(
        `INSERT INTO alerts (alert_type, severity, order_id, message, raised_at)
         VALUES ('A21', 'Info', $1, $2, $3)`,
        [o.id, `Hold on order ${o.order_no} ended automatically; status restored to ${res.status}.`, now],
      );
      resumedOrders.push(o.order_no);
    }
    return { resumedOrders };
  };
  return client ? exec(client) : withTransaction(exec);
}

/**
 * Background Job: Raise Alert A22 once per order for holds ending tomorrow (IST) (Section 30.4.4 / T51).
 */
export async function runHoldEndingSoonAlertJob(
  now: Date = new Date(),
  client?: pg.PoolClient,
): Promise<{ raisedOrders: string[] }> {
  const tomorrowIst = addDaysIso(toIstDateOnly(now), 1);
  const exec = async (c: pg.PoolClient) => {
    const due = await c.query<{ id: string; order_no: string; hold_until: Date }>(
      `SELECT id, order_no, hold_until
         FROM orders
        WHERE is_active = true AND status = 'On hold' AND hold_until IS NOT NULL`,
    );
    const raisedOrders: string[] = [];
    for (const o of due.rows) {
      const holdDateIst = toIstDateOnly(o.hold_until);
      if (holdDateIst !== tomorrowIst) continue;
      const msg = `Hold on order ${o.order_no} ends on ${formatIstShortDate(o.hold_until)}.`;
      const existing = await c.query<{ id: string }>(
        `SELECT id FROM alerts WHERE alert_type = 'A22' AND order_id = $1 AND message = $2 AND resolved_at IS NULL AND is_active = true LIMIT 1`,
        [o.id, msg],
      );
      if (existing.rows.length > 0) continue;
      await c.query(
        `INSERT INTO alerts (alert_type, severity, order_id, message, raised_at)
         VALUES ('A22', 'Warning', $1, $2, $3)`,
        [o.id, msg, now],
      );
      raisedOrders.push(o.order_no);
    }
    return { raisedOrders };
  };
  return client ? exec(client) : withTransaction(exec);
}

/**
 * Temporary dry-run "Check earliest date" using Stage 2 engine (Section 10.2). NEVER saves schedule.
 */
export async function checkEarliestDateForOrder(params: {
  orderId?: string;
  priority: string;
  lines: { item_id: string; qty: number; due_date: string }[];
}): Promise<{
  earliest_finish: string | null;
  earliest_despatch: string | null;
  limiting_factor: string;
}> {
  if (!params.lines.length) {
    return { earliest_finish: null, earliest_despatch: null, limiting_factor: 'No order lines' };
  }
  const today = toIstDateOnly(new Date());
  const horizonDays = await getNumberSetting({ query }, 'planning_horizon_days', 28);
  const despatchPrepDays = await getNumberSetting({ query }, 'despatch_prep_days', 1);

  const [shiftsRes, breaksRes, holidaysRes, machinesRes, skillsRes, poolCapsRes, itemRes, routingRes, linksRes, crewRes, bomRes, stockRes] = await Promise.all([
    query(`SELECT s.*, sc.code AS cal_code FROM shifts s JOIN shift_calendars sc ON sc.id = s.calendar_id WHERE s.is_active = true ORDER BY s.shift_code`),
    query(`SELECT sb.* FROM shift_breaks sb JOIN shifts s ON s.id = sb.shift_id WHERE sb.is_active = true AND s.is_active = true`),
    query(`SELECT holiday_date FROM holidays WHERE is_active = true`),
    query(`SELECT m.id, m.code, mg.code AS group_code, m.oee_pct, m.speed_factor, m.status,
                  COALESCE(array_agg(DISTINCT s.shift_code) FILTER (WHERE s.shift_code IS NOT NULL), '{}') AS shift_codes
             FROM machines m
             JOIN machine_groups mg ON mg.id = m.machine_group_id
             LEFT JOIN shifts s ON s.calendar_id = m.calendar_id AND s.is_active = true
            WHERE m.is_active = true
            GROUP BY m.id, m.code, mg.code, m.oee_pct, m.speed_factor, m.status`),
    query(`SELECT id, code FROM skills WHERE is_active = true`),
    query(`SELECT sp.shift_code, sp.headcount, sk.code AS skill_code
             FROM skill_pool_headcounts sp JOIN skills sk ON sk.id = sp.skill_id WHERE sp.is_active = true`),
    query(`SELECT id, code, lead_time_buffer_min FROM items WHERE is_active = true`),
    query(`SELECT rs.*, i.code AS item_code, mg.code AS group_code
             FROM routing_steps rs
             JOIN items i ON i.id = rs.owner_id
             JOIN machine_groups mg ON mg.id = rs.machine_group_id
            WHERE rs.owner_type = 'Item' AND rs.is_active = true
            ORDER BY rs.owner_id, rs.seq`),
    query(`SELECT rl.*, i.code AS item_code
             FROM routing_links rl JOIN items i ON i.id = rl.owner_id
            WHERE rl.owner_type = 'Item' AND rl.is_active = true`),
    query(`SELECT sc.*, i.code AS item_code, sk.code AS skill_code
             FROM step_crew sc
             JOIN items i ON i.id = sc.owner_id
             JOIN skills sk ON sk.id = sc.skill_id
            WHERE sc.owner_type = 'Item' AND sc.is_active = true`),
    query(`SELECT b.*, i.code AS item_code, rm.code AS rm_code, rm.uom AS rm_uom
             FROM bom_lines b
             JOIN items i ON i.id = b.owner_id
             JOIN items rm ON rm.id = b.material_item_id
            WHERE b.owner_type = 'Item' AND b.is_active = true AND b.supply = 'Stock'`),
    query(`SELECT i.code AS rm_code, COALESCE(SUM(sb.on_hand_qty), 0) AS on_hand
             FROM items i LEFT JOIN stock_balances sb ON sb.item_id = i.id AND sb.is_active = true
            WHERE i.is_active = true GROUP BY i.code`),
  ]);

  if (machinesRes.rows.length === 0 || shiftsRes.rows.length === 0) {
    return { earliest_finish: null, earliest_despatch: null, limiting_factor: 'No machines or shifts configured' };
  }

  // Build unique shift definitions keyed by shift_code
  const shiftMap = new Map<string, ShiftDefinition>();
  for (const s of shiftsRes.rows) {
    const code = String(s.shift_code);
    if (!shiftMap.has(code)) {
      const brks: [number, number][] = breaksRes.rows
        .filter((b) => b.shift_id === s.id)
        .map((b) => [parseTimeToMin(b.break_start), parseTimeToMin(b.break_end)]);
      shiftMap.set(code, {
        code,
        startMin: parseTimeToMin(s.start_time),
        endMin: parseTimeToMin(s.end_time),
        breaks: brks,
        weekdays: [],
      });
    }
    const isoDay = (Number(s.weekday) + 6) % 7; // PG 0=Sun..6=Sat -> ISO 0=Mon..6=Sun
    const def = shiftMap.get(code)!;
    if (!def.weekdays!.includes(isoDay)) def.weekdays!.push(isoDay);
  }

  const holidayOffsets = [...new Set(
    holidaysRes.rows
      .map((h) => diffDaysIso(today, parseDateOnly(h.holiday_date)))
      .filter((d) => d >= 0 && d < horizonDays + 14),
  )];

  const machines: MachineInput[] = machinesRes.rows.map((m) => ({
    id: String(m.code),
    group: String(m.group_code),
    activeShifts: (m.shift_codes || []).map(String),
    oee: Math.max(0.01, Number(m.oee_pct || 100) / 100),
    speedFactor: Math.max(0.01, Number(m.speed_factor || 1)),
    status: m.status,
  }));
  const machinesByGroup = new Map<string, string[]>();
  for (const m of machines) {
    const list = machinesByGroup.get(m.group) || [];
    list.push(m.id);
    machinesByGroup.set(m.group, list);
  }

  const skillsMap = new Map<string, Record<string, number>>();
  for (const sk of skillsRes.rows) skillsMap.set(String(sk.code), {});
  for (const cap of poolCapsRes.rows) {
    const entry = skillsMap.get(String(cap.skill_code)) || {};
    entry[String(cap.shift_code)] = Number(cap.headcount);
    skillsMap.set(String(cap.skill_code), entry);
  }
  const skills: SkillPoolInput[] = [...skillsMap.entries()].map(([skill, capacityByShift]) => ({ skill, capacityByShift }));

  const itemById = new Map(itemRes.rows.map((i) => [String(i.id), i]));
  const routing: RoutingStepInput[] = routingRes.rows.map((rs) => {
    const stepLinks: RoutingLink[] = linksRes.rows
      .filter((l) => l.owner_id === rs.owner_id && String(l.successor_step) === String(rs.step_code))
      .map((l) => ({
        predecessorOp: Number(String(l.predecessor_step).replace(/\D/g, '')) || 10,
        relation: l.link_type,
        transferBatch: l.transfer_qty ? Number(l.transfer_qty) : null,
        transferPct: l.transfer_pct ? Number(l.transfer_pct) : null,
        overlapRule: l.transfer_mode || null,
        ffLagMin: l.ff_lag_min !== null ? Number(l.ff_lag_min) : null,
        lagMin: Number(l.lag_min || 0),
        lagBasis: l.lag_basis,
        qtyRatio: Number(l.qty_ratio || 1),
        releaseSetQty: l.release_set_qty ? Number(l.release_set_qty) : null,
      }));
    return {
      productId: String(rs.item_code),
      opNo: Number(String(rs.step_code).replace(/\D/g, '')) || Number(rs.seq),
      name: String(rs.name),
      group: String(rs.group_code),
      eligibleMachines: machinesByGroup.get(String(rs.group_code)) || [],
      setupMin: Number(rs.setup_min || 0),
      repeatSetupMin: Number(rs.repeat_setup_min || 0),
      setupFamily: rs.setup_family || null,
      runMinPerUnit: Number(rs.run_min_per_unit || 1),
      yieldPct: Math.max(0.01, Number(rs.yield_pct || 100) / 100),
      predecessors: stepLinks.map((l) => l.predecessorOp),
      relation: stepLinks[0]?.relation || (stepLinks.length === 0 ? 'Start' : 'FS'),
      links: stepLinks,
    };
  });

  const crew: CrewRequirement[] = crewRes.rows.map((c) => ({
    productId: String(c.item_code),
    opNo: Number(String(c.step_code).replace(/\D/g, '')) || 10,
    skill: String(c.skill_code),
    role: String(c.role),
    count: Number(c.count || 1),
    minLevel: Number(c.min_skill_level || 1),
  }));

  const bom: BomLine[] = bomRes.rows.map((b) => ({
    productId: String(b.item_code),
    consumedAtOp: Number(String(b.step_code).replace(/\D/g, '')) || 10,
    materialCode: String(b.rm_code),
    uom: String(b.rm_uom),
    qtyPerPiece: Number(b.qty_per_unit) * (1 + Number(b.scrap_pct || 0) / 100),
  }));

  const stock: StockItem[] = stockRes.rows.map((s) => ({
    materialCode: String(s.rm_code),
    available: Number(s.on_hand || 0),
  }));

  const orders: OrderLineInput[] = [];
  let missingRoutingItem: string | null = null;
  params.lines.forEach((l, idx) => {
    const it = itemById.get(l.item_id);
    if (!it) return;
    const hasSteps = routing.some((r) => r.productId === String(it.code));
    if (!hasSteps) {
      missingRoutingItem = String(it.code);
      return;
    }
    orders.push({
      orderLine: `CHECK-L${idx + 1}`,
      orderId: 'CHECK',
      customer: 'CHECK',
      productId: String(it.code),
      qty: Number(l.qty),
      dueDay: Math.max(0, diffDaysIso(today, l.due_date)),
      priority: mapPriorityToEngine(params.priority),
      leadTimeBufferMin: Number(it.lead_time_buffer_min || 0),
    });
  });

  if (missingRoutingItem) {
    return { earliest_finish: null, earliest_despatch: null, limiting_factor: `Routing missing for ${missingRoutingItem}` };
  }
  if (orders.length === 0) {
    return { earliest_finish: null, earliest_despatch: null, limiting_factor: 'No schedulable lines' };
  }

  const settings: SchedulerSettings = {
    operatorMode: 'Pool',
    setupByFamilyGroups: [],
    minSplitLotQty: 25,
    splitMinGainMin: 15,
    splitShowGainMin: 60,
    releaseLeadWorkingDays: 1,
    campaignWindowDays: 3,
    despatchPrepDays,
    planningHorizonDays: horizonDays,
    snapMinutes: 15,
    solverTickMin: 15,
    wWaitConstraint: 10,
    wWait: 2,
    constraintLoadThresholdPct: 90,
    nearConstraintLoadPct: 80,
    constraintBufferHours: 16,
    shippingBufferHours: 16,
    assemblyBufferHours: 8,
    materialBufferHours: 4,
    frozenWindowHours: 24,
    atRiskBufferHours: 8,
    capitalCostRatePct: 12,
    solverEnabled: false,
  };

  const input: ScheduleInput = {
    calendar: {
      baseDate: today,
      horizonDays: Math.max(horizonDays, 28),
      shifts: [...shiftMap.values()],
      holidays: holidayOffsets,
      downtime: [],
    },
    settings,
    machines,
    skills,
    routing,
    crew,
    bom,
    stock,
    committedLoad: [],
    orders,
  };

  const res = plan(input, { oeeOn: true, rule: 'DUE_DATE' });
  let maxFinishMin = -1;
  let limiting = 'Machine capacity';
  for (const job of res.jobs) {
    for (const op of Object.values(job.ops)) {
      if (op.end !== null && op.end > maxFinishMin) {
        maxFinishMin = op.end;
        if (op.mat.length > 0) {
          limiting = `Material (${op.mat[0].code})`;
        } else if (op.machine) {
          limiting = `Machine ${op.machine}`;
        }
      }
    }
  }
  if (maxFinishMin < 0) {
    return { earliest_finish: null, earliest_despatch: null, limiting_factor: 'No capacity inside horizon' };
  }
  const finishDays = Math.floor(maxFinishMin / 1440);
  const earliestFinish = addDaysIso(today, finishDays);
  const earliestDespatch = addDaysIso(earliestFinish, despatchPrepDays);
  return { earliest_finish: earliestFinish, earliest_despatch: earliestDespatch, limiting_factor: limiting };
}

export async function saveOrderBatchesTx(
  client: pg.PoolClient,
  orderNo: string,
  lineId: string,
  batches: BatchDraft[],
  mode: string,
  batchSize: number | null,
  batchCount: number | null,
  userId: string,
): Promise<void> {
  const lineRes = await client.query<{ id: string; order_status: string; qty: string; item_id: string }>(
    `SELECT ol.id, o.status AS order_status, ol.qty, ol.item_id
       FROM order_lines ol JOIN orders o ON o.id = ol.order_id
      WHERE ol.id = $1 AND UPPER(o.order_no) = UPPER($2) AND ol.is_active = true`,
    [lineId, orderNo],
  );
  const line = lineRes.rows[0];
  if (!line) throw new HttpError(404, 'not_found', 'Order line not found.');
  if (!['Draft', 'Confirmed'].includes(line.order_status)) {
    throw new HttpError(409, 'batches_locked', 'Batches can only be changed while the order is Draft or Confirmed.');
  }

  const { jobId, jobNo } = await ensureJobAndBatches(client, lineId, userId);

  // Soft-remove existing unstarted batches & their ops
  const existingBatches = await client.query<{ id: string }>(
    `SELECT id FROM batches WHERE job_id = $1 AND is_active = true`,
    [jobId],
  );
  for (const b of existingBatches.rows) {
    const started = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt FROM operations WHERE batch_id = $1 AND is_active = true AND (actual_start IS NOT NULL OR status IN ('Running','Paused','Completed'))`,
      [b.id],
    );
    if (Number(started.rows[0]?.cnt || 0) > 0) {
      throw new HttpError(409, 'batches_locked', 'Cannot re-plan batches after production has started.');
    }
    await client.query(`UPDATE operation_schedules os SET is_active = false FROM operations op WHERE os.operation_id = op.id AND op.batch_id = $1`, [b.id]);
    await client.query(`UPDATE operation_links SET is_active = false WHERE batch_id = $1`, [b.id]);
    await client.query(`UPDATE operations SET is_active = false WHERE batch_id = $1`, [b.id]);
    await client.query(`UPDATE batches SET is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [b.id, userId]);
  }

  const latestBatchDueDate = batches.reduce((max, b) => (b.due_date > max ? b.due_date : max), batches[0].due_date);

  await client.query(
    `UPDATE order_lines SET delivery_mode = $2, batch_size = $3, batch_count = $4, due_date = $6, updated_at = now(), updated_by = $5 WHERE id = $1`,
    [lineId, mode, batchSize, batchCount, userId, latestBatchDueDate],
  );
  await client.query(
    `UPDATE jobs SET due_date = $2, updated_at = now(), updated_by = $3 WHERE id = $1`,
    [jobId, latestBatchDueDate, userId],
  );

  for (const b of batches) {
    await client.query(
      `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, 'Planned', $6, $6)`,
      [jobId, b.batch_no, `${jobNo}-B${b.batch_no}`, b.qty, b.due_date, userId],
    );
  }

  await syncOrderLineArtifacts(client, lineId, userId, { rebuildOperations: true, rebuildMaterials: true });
  await writeAuditLog(
    {
      userId,
      entity: 'batches',
      entityId: `${orderNo}:${lineId}`,
      action: 'Update',
      after: { mode, batchCount: batches.length, latestBatchDueDate, batches },
    },
    client,
  );
}
