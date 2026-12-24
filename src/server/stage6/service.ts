/**
 * Stage 6 Backend Service: Shop Floor, Despatch, Daily Capital Snapshot, Dashboard & Metrics.
 * All DB calls inside multi-step functions run sequentially so a single pg.PoolClient
 * never executes overlapping queries.
 */

import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { writeAuditLog } from '../audit.js';
import { HttpError, getLiveScenarioId, getNumberSetting } from '../orders/service.js';
import {
  buildMachineCalendarMap,
  loadSettingsMap,
  recalculateLiveSchedule,
} from '../planning/service.js';
import { computePlantConstraintState, refreshTimePhasedMaterials } from '../stage5/service.js';
import { ALERT_MESSAGES } from '../../shared/stage5.js';
import { toIstDateOnly } from '../../shared/orders.js';
import { formatIstDateTimeShort } from '../../shared/planning.js';
import {
  aggregateOtdMetrics,
  computeConstraintBatchThroughput,
  computeMachineOee,
  computeOnTimeDelivery,
  computeOpenOrderAgeing,
  computeOrderCapitalBlocked,
  computeOrderOtd,
  computePortfolioCapitalBlocked,
  deriveDespatchStatuses,
  enumerateIstDates,
  getOeeHintIfDiffers,
  istCalendarDaysBetween,
  resolveMetricPeriod,
  shiftPreviousPeriod,
  type BatchCapitalInput,
  type OrderCapitalInput,
} from '../../shared/metrics.js';
import type {
  CreateDespatchRequest,
  DashboardResponse,
  DespatchRecordDto,
  DueForDespatchBatchRow,
  FloorJobCard,
  FloorProblemRequest,
} from '../../shared/apiTypes.js';

export interface DbRunner {
  query: <T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ) => Promise<pg.QueryResult<T>>;
}

function asDateStr(val: Date | string | null | undefined): string {
  if (!val) return '';
  if (typeof val === 'string') return val.slice(0, 10);
  return toIstDateOnly(val);
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// ============================================================
// 1. Shop Floor: Operator My Jobs & Operation Actions (16.2, 23.5, F.6, T13, T14, T45)
// ============================================================

async function computeOperationAvailabilityTx(
  runner: DbRunner,
  opId: string,
): Promise<{
  materialState: 'ready' | 'waiting' | 'expected';
  materialExpectedDate: string | null;
  materialBlocked: boolean;
  availableInput: number;
  predBlockedCode: string | null;
  predBlockedReason: string | null;
  predBlockedParams: Record<string, string | number> | null;
}> {
  const opRes = await runner.query<{
    id: string;
    batch_id: string;
    step_code: string;
    qty_done: string;
    qty_scrap: string;
    status: string;
  }>(
    `SELECT id, batch_id, step_code, qty_done, qty_scrap, status
       FROM operations WHERE id = $1 AND is_active = true`,
    [opId],
  );
  const op = opRes.rows[0];
  if (!op) throw new HttpError(404, 'not_found', 'Operation not found.');

  // Check material readiness on Stock requirements for this batch + step_code (T13)
  const mrRes = await runner.query<{
    rm_item_id: string;
    required_qty: string;
    issued_qty: string;
    status: string;
    supply: string | null;
  }>(
    `SELECT rm_item_id, required_qty, issued_qty, status, supply
       FROM material_requirements
      WHERE batch_id = $1 AND step_code = $2 AND is_active = true`,
    [op.batch_id, op.step_code],
  );

  let materialBlocked = false;
  let materialExpectedDate: string | null = null;
  let hasExpected = false;

  for (const mr of mrRes.rows) {
    if (mr.supply === 'Earlier step') continue;
    const reqQty = Number(mr.required_qty || 0);
    const issQty = Number(mr.issued_qty || 0);
    const statusOk = mr.status === 'Issued' || mr.status === 'Covered';
    if (!statusOk && issQty + 1e-6 < reqQty) {
      materialBlocked = true;
      if (mr.status === 'Covered by incoming') {
        hasExpected = true;
        const rcRes = await runner.query<{ expected_date: Date | string }>(
          `SELECT expected_date FROM purchase_receipts_expected
            WHERE item_id = $1 AND is_active = true AND status = 'Open'
            ORDER BY expected_date ASC LIMIT 1`,
          [mr.rm_item_id],
        );
        const dt = rcRes.rows[0]?.expected_date ? asDateStr(rcRes.rows[0].expected_date) : null;
        if (dt && (!materialExpectedDate || dt > materialExpectedDate)) {
          materialExpectedDate = dt;
        }
      }
    }
  }

  const materialState: 'ready' | 'waiting' | 'expected' = !materialBlocked
    ? 'ready'
    : hasExpected
      ? 'expected'
      : 'waiting';

  // Check incoming operation_links (R1a–R1f, 23.5, 23.9 T73)
  const linksRes = await runner.query<{
    id: string;
    link_type: string;
    transfer_mode: string | null;
    transfer_qty: string | null;
    transfer_pct: string | null;
    release_set_qty: string | null;
    qty_ratio: string;
    pred_id: string;
    pred_name: string;
    pred_status: string;
    pred_qty_done: string;
    pred_input_qty: string;
    pred_output_qty: string;
  }>(
    `SELECT olk.id, olk.link_type, olk.transfer_mode, olk.transfer_qty, olk.transfer_pct,
            olk.release_set_qty, COALESCE(olk.qty_ratio, 1)::text AS qty_ratio,
            p.id AS pred_id, p.name AS pred_name, p.status AS pred_status,
            p.qty_done AS pred_qty_done, p.input_qty AS pred_input_qty, p.output_qty AS pred_output_qty
       FROM operation_links olk
       JOIN operations p ON p.id = olk.predecessor_operation_id
      WHERE olk.successor_operation_id = $1 AND olk.is_active = true AND p.is_active = true`,
    [opId],
  );

  const minTransfer = await getNumberSetting(runner, 'min_transfer_qty', 1);
  const alreadyProcessed = Number(op.qty_done || 0) + Number(op.qty_scrap || 0);

  let availableInput = Infinity;
  let predBlockedCode: string | null = null;
  let predBlockedReason: string | null = null;
  let predBlockedParams: Record<string, string | number> | null = null;

  if (linksRes.rows.length > 0) {
    let totalIncomingAvailable = 0;
    for (const lk of linksRes.rows) {
      const ratio = Math.max(0.0001, Number(lk.qty_ratio || 1));
      const pDone = Number(lk.pred_qty_done || 0);
      const effectivePredOut = pDone * ratio;

      // Join released in sets (23.9): incomplete last set is held until predecessor Completed
      const setQty = lk.release_set_qty ? Number(lk.release_set_qty) : 0;
      const branchDelivered =
        setQty > 0 && lk.pred_status !== 'Completed'
          ? Math.floor(effectivePredOut / setQty) * setQty
          : effectivePredOut;

      totalIncomingAvailable += branchDelivered;

      const branchRemaining = Math.max(0, round3(branchDelivered - alreadyProcessed));
      const isOverlapLike =
        lk.link_type === 'OVERLAP' || lk.link_type === 'SS_FF' || setQty > 0;

      if (!predBlockedCode) {
        if (isOverlapLike) {
          let lotNeeded = Math.max(1, minTransfer);
          if (setQty > 0) {
            lotNeeded = setQty;
          } else if (lk.transfer_mode === 'after_percent' && lk.transfer_pct) {
            lotNeeded = Math.ceil((Number(lk.pred_output_qty || 0) * ratio * Number(lk.transfer_pct)) / 100);
          } else if (lk.transfer_qty) {
            lotNeeded = Number(lk.transfer_qty);
          }
          if (lk.pred_status !== 'Completed' && branchRemaining + 1e-6 < lotNeeded) {
            const needMore = round3(Math.max(0, lotNeeded - branchRemaining));
            predBlockedCode = 'transfer_lot_waiting';
            predBlockedReason = `Waiting for ${needMore} units from ${lk.pred_name}`;
            predBlockedParams = { n: needMore, step: lk.pred_name };
          }
        } else {
          // FS, SS, FF: previous step must be started/completed depending on link_type (23.5 says 'Previous step not finished' for FS)
          const predSatisfied =
            lk.link_type === 'SS'
              ? ['Running', 'Paused', 'Completed'].includes(lk.pred_status)
              : lk.pred_status === 'Completed';
          if (!predSatisfied) {
            predBlockedCode = 'predecessor_incomplete';
            predBlockedReason = 'Previous step not finished';
            predBlockedParams = { step: lk.pred_name };
          }
        }
      }
    }
    availableInput = Math.max(0, round3(totalIncomingAvailable - alreadyProcessed));
  }

  return {
    materialState,
    materialExpectedDate,
    materialBlocked,
    availableInput: Number.isFinite(availableInput) ? availableInput : 1e12,
    predBlockedCode,
    predBlockedReason,
    predBlockedParams,
  };
}

export async function getFloorMyJobs(params: {
  userId: string;
  employeeId: string | null;
  role: string;
  range: 'today' | 'next_shift';
  now?: Date;
}): Promise<{
  employee: { id: string; name: string } | null;
  today: string;
  range: 'today' | 'next_shift';
  items: FloorJobCard[];
}> {
  const now = params.now || new Date();
  const today = toIstDateOnly(now);

  if (!params.employeeId) {
    return { employee: null, today, range: params.range, items: [] };
  }

  const empRes = await query<{ id: string; name: string }>(
    `SELECT id, name FROM employees WHERE id = $1 AND is_active = true`,
    [params.employeeId],
  );
  const employee = empRes.rows[0] || null;
  if (!employee) {
    return { employee: null, today, range: params.range, items: [] };
  }

  const scenarioId = await getLiveScenarioId({ query });
  const todayStartIso = `${today}T00:00:00+05:30`;
  const todayEndDate = new Date(Date.parse(todayStartIso) + 86_400_000).toISOString();
  const nextShiftEndIso = new Date(Date.parse(todayStartIso) + 2 * 86_400_000).toISOString();

  const opsRes = await query<{
    id: string;
    order_no: string;
    customer_name: string;
    item_code: string;
    item_name: string;
    uom: string;
    batch_id: string;
    batch_code: string;
    batch_qty: string;
    step_code: string;
    operation_name: string;
    machine_id: string | null;
    machine_code: string | null;
    machine_name: string | null;
    status: string;
    planned_start: Date | null;
    planned_end: Date | null;
    actual_start: Date | null;
    actual_end: Date | null;
    input_qty: string;
    output_qty: string;
    qty_done: string;
    qty_scrap: string;
    operators_needed: number;
    updated_at: Date;
  }>(
    `SELECT DISTINCT op.id, o.order_no, c.name AS customer_name,
            i.code AS item_code, i.name AS item_name, ol.uom,
            b.id AS batch_id, b.batch_code, b.qty AS batch_qty,
            op.step_code, op.name AS operation_name,
            os.machine_id, m.code AS machine_code, m.name AS machine_name,
            op.status, os.planned_start, os.planned_end,
            op.actual_start, op.actual_end,
            op.input_qty, op.output_qty, op.qty_done, op.qty_scrap,
            COALESCE(op.operators_needed, 1)::int AS operators_needed,
            op.updated_at
       FROM assignments a
       JOIN operations op ON op.id = a.operation_id AND op.is_active = true
       JOIN batches b ON b.id = op.batch_id AND b.is_active = true
       JOIN jobs j ON j.id = b.job_id AND j.is_active = true
       JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
       JOIN orders o ON o.id = ol.order_id AND o.is_active = true
       JOIN customers c ON c.id = o.customer_id
       JOIN items i ON i.id = ol.item_id
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
       LEFT JOIN machines m ON m.id = os.machine_id
      WHERE a.employee_id = $1
        AND a.scenario_id = $2
        AND a.is_active = true
        AND op.status IN ('Scheduled', 'Ready', 'Running', 'Paused', 'Completed')
        AND o.status NOT IN ('Cancelled', 'Draft', 'On hold')
        AND (
          $5 = 'next_shift' AND (
            op.status IN ('Running', 'Paused')
            OR (os.planned_start >= $4::timestamptz AND os.planned_start < $6::timestamptz)
          )
          OR
          $5 = 'today' AND (
            op.status IN ('Running', 'Paused')
            OR (os.planned_start IS NOT NULL AND os.planned_start < $4::timestamptz AND os.planned_end >= $3::timestamptz)
            OR (op.actual_end IS NOT NULL AND op.actual_end >= $3::timestamptz)
            OR (op.status IN ('Scheduled', 'Ready') AND os.planned_start IS NULL)
          )
        )
      ORDER BY os.planned_start ASC NULLS LAST, o.order_no`,
    [employee.id, scenarioId, todayStartIso, todayEndDate, params.range, nextShiftEndIso],
  );

  const items: FloorJobCard[] = [];
  for (const r of opsRes.rows) {
    const coRes = await query<{ id: string; name: string }>(
      `SELECT DISTINCT e.id, e.name
         FROM assignments a
         JOIN employees e ON e.id = a.employee_id
        WHERE a.operation_id = $1 AND a.scenario_id = $2 AND a.is_active = true AND e.id <> $3
        ORDER BY e.name`,
      [r.id, scenarioId, employee.id],
    );
    const avail = await computeOperationAvailabilityTx({ query }, r.id);

    let blockedCode: string | null = null;
    let blockedReason: string | null = null;
    let blockedParams: Record<string, string | number> | null = null;

    if (r.status === 'Scheduled' || r.status === 'Ready') {
      if (avail.materialBlocked) {
        blockedCode = 'waiting_for_material';
        blockedReason = 'Waiting for material';
      } else if (avail.predBlockedCode) {
        blockedCode = avail.predBlockedCode;
        blockedReason = avail.predBlockedReason;
        blockedParams = avail.predBlockedParams;
      }
    }

    items.push({
      operation_id: r.id,
      order_no: r.order_no,
      customer_name: r.customer_name,
      item_code: r.item_code,
      item_name: r.item_name,
      uom: r.uom,
      batch_id: r.batch_id,
      batch_code: r.batch_code,
      batch_qty: Number(r.batch_qty || 0),
      step_code: r.step_code,
      operation_name: r.operation_name,
      machine_id: r.machine_id,
      machine_code: r.machine_code,
      machine_name: r.machine_name,
      status: r.status,
      planned_start: r.planned_start ? new Date(r.planned_start).toISOString() : null,
      planned_end: r.planned_end ? new Date(r.planned_end).toISOString() : null,
      actual_start: r.actual_start ? new Date(r.actual_start).toISOString() : null,
      actual_end: r.actual_end ? new Date(r.actual_end).toISOString() : null,
      input_qty: Number(r.input_qty || 0),
      output_qty: Number(r.output_qty || 0),
      qty_done: Number(r.qty_done || 0),
      qty_scrap: Number(r.qty_scrap || 0),
      operators_needed: r.operators_needed,
      co_workers: coRes.rows,
      material_state: avail.materialState,
      material_expected_date: avail.materialExpectedDate,
      available_input: Number.isFinite(avail.availableInput) && avail.availableInput < 1e11 ? avail.availableInput : Number(r.input_qty || 0),
      can_start: ['Scheduled', 'Ready'].includes(r.status) && !blockedCode,
      blocked_code: blockedCode,
      blocked_reason: blockedReason,
      blocked_params: blockedParams,
      updated_at: new Date(r.updated_at).toISOString(),
    });
  }

  return { employee, today, range: params.range, items };
}

async function ensureOperatorCanActTx(
  client: pg.PoolClient,
  opId: string,
  user: { id: string; role: string; employee_id: string | null },
): Promise<{
  id: string;
  batch_id: string;
  job_id: string;
  order_id: string;
  order_no: string;
  step_code: string;
  name: string;
  status: string;
  input_qty: string;
  output_qty: string;
  batch_qty: string;
  qty_done: string;
  qty_scrap: string;
  actual_start: Date | null;
  planned_minutes: number;
  machine_id: string | null;
  machine_name: string | null;
}> {
  const scenarioId = await getLiveScenarioId(client);
  const r = await client.query<{
    id: string;
    batch_id: string;
    job_id: string;
    order_id: string;
    order_no: string;
    step_code: string;
    name: string;
    status: string;
    input_qty: string;
    output_qty: string;
    batch_qty: string;
    qty_done: string;
    qty_scrap: string;
    actual_start: Date | null;
    planned_minutes: number;
    machine_id: string | null;
    machine_name: string | null;
  }>(
    `SELECT op.id, op.batch_id, b.job_id, o.id AS order_id, o.order_no,
            op.step_code, op.name, op.status, op.input_qty, op.output_qty,
            b.qty AS batch_qty, op.qty_done, op.qty_scrap, op.actual_start,
            op.planned_minutes, os.machine_id, m.name AS machine_name
       FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
       LEFT JOIN machines m ON m.id = os.machine_id
      WHERE op.id = $1 AND op.is_active = true
      FOR UPDATE OF op`,
    [opId, scenarioId],
  );
  const op = r.rows[0];
  if (!op) throw new HttpError(404, 'not_found', 'Operation not found.');

  if (user.role === 'Operator') {
    if (!user.employee_id) {
      throw new HttpError(403, 'forbidden', 'You do not have access.');
    }
    const assigned = await client.query<{ id: string }>(
      `SELECT id FROM assignments
        WHERE operation_id = $1 AND scenario_id = $2 AND employee_id = $3 AND is_active = true
        LIMIT 1`,
      [opId, scenarioId, user.employee_id],
    );
    if (!assigned.rows[0]) {
      throw new HttpError(403, 'forbidden', 'You do not have access.');
    }
  }
  return op;
}

export async function syncBatchAndOrderProgressTx(
  client: pg.PoolClient,
  batchId: string,
  orderId: string,
  userId: string,
): Promise<void> {
  const bRes = await client.query<{ id: string; qty: string; status: string }>(
    `SELECT id, qty, status FROM batches WHERE id = $1`,
    [batchId],
  );
  const batch = bRes.rows[0];
  if (!batch || batch.status === 'Cancelled') return;

  const opsRes = await client.query<{ status: string }>(
    `SELECT status FROM operations WHERE batch_id = $1 AND is_active = true AND status <> 'Cancelled'`,
    [batchId],
  );
  const statuses = opsRes.rows.map((o) => o.status);
  const allCompleted = statuses.length > 0 && statuses.every((s) => s === 'Completed');
  const anyStarted = statuses.some((s) => ['Running', 'Paused', 'Completed'].includes(s));

  const despRes = await client.query<{ desp_qty: string }>(
    `SELECT COALESCE(SUM(dl.qty), 0)::text AS desp_qty
       FROM despatch_lines dl
       JOIN despatches d ON d.id = dl.despatch_id
      WHERE dl.batch_id = $1 AND dl.is_active = true AND d.is_active = true`,
    [batchId],
  );
  const despQty = Number(despRes.rows[0]?.desp_qty || 0);
  const bQty = Number(batch.qty || 0);

  let nextBatchStatus = batch.status;
  if (despQty + 1e-6 >= bQty && bQty > 0) nextBatchStatus = 'Despatched';
  else if (despQty > 1e-6) nextBatchStatus = 'Partly despatched';
  else if (allCompleted) nextBatchStatus = 'Completed';
  else if (anyStarted) nextBatchStatus = 'In progress';

  if (nextBatchStatus !== batch.status) {
    await client.query(`UPDATE batches SET status = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [
      batchId,
      nextBatchStatus,
      userId,
    ]);
  }

  // Roll up order status
  const oRes = await client.query<{ status: string }>(`SELECT status FROM orders WHERE id = $1`, [orderId]);
  const curOrderStatus = oRes.rows[0]?.status;
  if (!curOrderStatus || ['Cancelled', 'Closed', 'On hold', 'Draft'].includes(curOrderStatus)) return;

  const allB = await client.query<{ status: string; qty: string; id: string }>(
    `SELECT b.id, b.status, b.qty
       FROM batches b
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
      WHERE ol.order_id = $1 AND b.is_active = true AND b.status <> 'Cancelled'`,
    [orderId],
  );
  if (allB.rows.length === 0) return;

  const allDesp = allB.rows.every((x) => x.status === 'Despatched');
  const anyDesp = allB.rows.some((x) => x.status === 'Despatched' || x.status === 'Partly despatched');
  const allBatchesCompleted = allB.rows.every((x) => x.status === 'Completed' || x.status === 'Despatched');
  const anyInProg = allB.rows.some((x) => ['In progress', 'Completed'].includes(x.status));

  let nextOrderStatus = curOrderStatus;
  if (allDesp) nextOrderStatus = 'Despatched';
  else if (anyDesp) nextOrderStatus = 'Partly despatched';
  else if (allBatchesCompleted) nextOrderStatus = 'Ready to despatch';
  else if (anyInProg) nextOrderStatus = 'In production';

  if (nextOrderStatus !== curOrderStatus) {
    await client.query(`UPDATE orders SET status = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [
      orderId,
      nextOrderStatus,
      userId,
    ]);
  }
}

export async function startFloorOperationTx(
  client: pg.PoolClient,
  opId: string,
  user: { id: string; role: string; employee_id: string | null },
  atIso?: string,
) {
  const op = await ensureOperatorCanActTx(client, opId, user);
  if (!['Scheduled', 'Ready'].includes(op.status)) {
    throw new HttpError(409, 'invalid_status', `Operation cannot be started from ${op.status}.`);
  }

  const avail = await computeOperationAvailabilityTx(client, opId);
  if (avail.materialBlocked) {
    throw new HttpError(422, 'waiting_for_material', 'Waiting for material');
  }
  if (avail.predBlockedCode) {
    throw new HttpError(
      422,
      avail.predBlockedCode,
      avail.predBlockedReason || 'Previous step not finished',
      avail.predBlockedParams,
    );
  }

  const eventAt = atIso ? new Date(atIso).toISOString() : new Date().toISOString();
  await client.query(
    `INSERT INTO progress_logs (operation_id, batch_id, event, at, employee_id, qty_done, qty_scrap, created_by, updated_by)
     VALUES ($1, $2, 'Started', $3::timestamptz, $4, 0, 0, $5, $5)`,
    [op.id, op.batch_id, eventAt, user.employee_id, user.id],
  );
  await client.query(
    `UPDATE operations
        SET status = 'Running',
            actual_start = COALESCE(actual_start, $2::timestamptz),
            updated_at = now(),
            updated_by = $3
      WHERE id = $1`,
    [op.id, eventAt, user.id],
  );
  await syncBatchAndOrderProgressTx(client, op.batch_id, op.order_id, user.id);
  await writeAuditLog(
    {
      userId: user.id,
      entity: 'operation',
      entityId: op.id,
      action: 'Update',
      before: { status: op.status },
      after: { status: 'Running', event: 'Started', actual_start: eventAt },
    },
    client,
  );
  await recalculateLiveSchedule(null, 'progress', client);
  return { operation_id: op.id, status: 'Running', actual_start: eventAt };
}

export async function pauseFloorOperationTx(
  client: pg.PoolClient,
  opId: string,
  user: { id: string; role: string; employee_id: string | null },
  reason: string,
  note?: string,
) {
  const op = await ensureOperatorCanActTx(client, opId, user);
  if (op.status !== 'Running') {
    throw new HttpError(409, 'invalid_status', `Only a Running operation can be paused (currently ${op.status}).`);
  }
  await client.query(
    `INSERT INTO progress_logs (operation_id, batch_id, event, at, employee_id, qty_done, qty_scrap, pause_reason, note, created_by, updated_by)
     VALUES ($1, $2, 'Paused', now(), $3, $4, $5, $6, $7, $8, $8)`,
    [op.id, op.batch_id, user.employee_id, Number(op.qty_done || 0), Number(op.qty_scrap || 0), reason, note || null, user.id],
  );
  await client.query(
    `UPDATE operations SET status = 'Paused', updated_at = now(), updated_by = $2 WHERE id = $1`,
    [op.id, user.id],
  );
  await writeAuditLog(
    {
      userId: user.id,
      entity: 'operation',
      entityId: op.id,
      action: 'Update',
      before: { status: 'Running' },
      after: { status: 'Paused', reason, note: note || null },
    },
    client,
  );
  return { operation_id: op.id, status: 'Paused', reason };
}

export async function resumeFloorOperationTx(
  client: pg.PoolClient,
  opId: string,
  user: { id: string; role: string; employee_id: string | null },
) {
  const op = await ensureOperatorCanActTx(client, opId, user);
  if (op.status !== 'Paused') {
    throw new HttpError(409, 'invalid_status', `Only a Paused operation can be resumed (currently ${op.status}).`);
  }
  await client.query(
    `INSERT INTO progress_logs (operation_id, batch_id, event, at, employee_id, qty_done, qty_scrap, created_by, updated_by)
     VALUES ($1, $2, 'Resumed', now(), $3, $4, $5, $6, $6)`,
    [op.id, op.batch_id, user.employee_id, Number(op.qty_done || 0), Number(op.qty_scrap || 0), user.id],
  );
  await client.query(
    `UPDATE operations SET status = 'Running', updated_at = now(), updated_by = $2 WHERE id = $1`,
    [op.id, user.id],
  );
  await writeAuditLog(
    {
      userId: user.id,
      entity: 'operation',
      entityId: op.id,
      action: 'Update',
      before: { status: 'Paused' },
      after: { status: 'Running', event: 'Resumed' },
    },
    client,
  );
  return { operation_id: op.id, status: 'Running' };
}

async function computeActualRunMinutesTx(client: pg.PoolClient, opId: string, fallbackNow: Date): Promise<number> {
  const logs = await client.query<{ event: string; at: Date }>(
    `SELECT event, at FROM progress_logs WHERE operation_id = $1 AND is_active = true ORDER BY at ASC`,
    [opId],
  );
  let activeStart: number | null = null;
  let totalMs = 0;
  for (const row of logs.rows) {
    const t = new Date(row.at).getTime();
    if (row.event === 'Started' || row.event === 'Resumed') {
      if (activeStart === null) activeStart = t;
    } else if ((row.event === 'Paused' || row.event === 'Completed') && activeStart !== null) {
      totalMs += Math.max(0, t - activeStart);
      activeStart = null;
    }
  }
  if (activeStart !== null) {
    totalMs += Math.max(0, fallbackNow.getTime() - activeStart);
  }
  return Math.max(0, Math.round(totalMs / 60_000));
}

export async function updateFloorQuantityTx(
  client: pg.PoolClient,
  opId: string,
  user: { id: string; role: string; employee_id: string | null },
  body: { qty_done: number; qty_scrap?: number; note?: string },
) {
  const op = await ensureOperatorCanActTx(client, opId, user);
  if (!['Running', 'Paused'].includes(op.status)) {
    throw new HttpError(409, 'invalid_status', `Quantity update is only allowed on Running or Paused operations.`);
  }
  const lastQty = Number(op.qty_done || 0);
  const newQty = Number(body.qty_done);
  const newScrap = Number(body.qty_scrap ?? Number(op.qty_scrap || 0));
  if (!Number.isFinite(newQty) || newQty < lastQty) {
    throw new HttpError(422, 'invalid_qty', `Quantity done so far cannot be less than the last recorded quantity (${lastQty}).`);
  }
  if (!Number.isFinite(newScrap) || newScrap < 0 || newScrap > newQty) {
    throw new HttpError(422, 'invalid_qty', 'Scrap quantity cannot exceed quantity done.');
  }

  // Enforce 23.5 available_input limit on delta
  const avail = await computeOperationAvailabilityTx(client, opId);
  const delta = newQty + newScrap - (lastQty + Number(op.qty_scrap || 0));
  if (Number.isFinite(avail.availableInput) && avail.availableInput < 1e11 && delta > avail.availableInput + 1e-6) {
    const stepName = avail.predBlockedParams?.step ? String(avail.predBlockedParams.step) : 'the previous step';
    throw new HttpError(
      422,
      'available_input_exceeded',
      `Only ${avail.availableInput} units have arrived from ${stepName}.`,
      { n: avail.availableInput, step: stepName },
    );
  }

  await client.query(
    `INSERT INTO progress_logs (operation_id, batch_id, event, at, employee_id, qty_done, qty_scrap, note, created_by, updated_by)
     VALUES ($1, $2, 'Quantity update', now(), $3, $4, $5, $6, $7, $7)`,
    [op.id, op.batch_id, user.employee_id, newQty, newScrap, body.note || null, user.id],
  );
  await client.query(
    `UPDATE operations SET qty_done = $2, qty_scrap = $3, updated_at = now(), updated_by = $4 WHERE id = $1`,
    [op.id, newQty, newScrap, user.id],
  );
  await writeAuditLog(
    {
      userId: user.id,
      entity: 'operation',
      entityId: op.id,
      action: 'Update',
      before: { qty_done: lastQty, qty_scrap: Number(op.qty_scrap || 0) },
      after: { event: 'Quantity update', qty_done: newQty, qty_scrap: newScrap },
    },
    client,
  );
  return { operation_id: op.id, status: op.status, qty_done: newQty, qty_scrap: newScrap };
}

export async function completeFloorOperationTx(
  client: pg.PoolClient,
  opId: string,
  user: { id: string; role: string; employee_id: string | null },
  body: { qty_done: number; qty_scrap: number; note?: string; close_short?: boolean },
) {
  const op = await ensureOperatorCanActTx(client, opId, user);
  if (!['Running', 'Paused'].includes(op.status)) {
    throw new HttpError(409, 'invalid_status', `Operation cannot be completed from ${op.status}.`);
  }
  const qtyDone = Number(body.qty_done);
  const qtyScrap = Number(body.qty_scrap ?? 0);
  if (!Number.isFinite(qtyDone) || qtyDone <= 0) {
    throw new HttpError(422, 'invalid_qty', 'Quantity done must be greater than 0.');
  }
  if (!Number.isFinite(qtyScrap) || qtyScrap < 0 || qtyScrap > qtyDone) {
    throw new HttpError(422, 'invalid_qty', 'Scrap quantity must be between 0 and quantity done.');
  }

  // Enforce 23.5 available_input limit
  const avail = await computeOperationAvailabilityTx(client, opId);
  const lastQty = Number(op.qty_done || 0);
  const lastScrap = Number(op.qty_scrap || 0);
  const delta = qtyDone + qtyScrap - (lastQty + lastScrap);
  if (Number.isFinite(avail.availableInput) && avail.availableInput < 1e11 && delta > avail.availableInput + 1e-6) {
    const stepName = avail.predBlockedParams?.step ? String(avail.predBlockedParams.step) : 'the previous step';
    throw new HttpError(
      422,
      'available_input_exceeded',
      `Only ${avail.availableInput} units have arrived from ${stepName}.`,
      { n: avail.availableInput, step: stepName },
    );
  }

  const targetQty = Number(op.batch_qty || op.output_qty || 0);
  const shortQty = Math.max(0, round3(targetQty - qtyDone));

  // T14: Partial completion without close_short keeps Running with Quantity update event!
  if (shortQty > 1e-6 && !body.close_short) {
    await client.query(
      `INSERT INTO progress_logs (operation_id, batch_id, event, at, employee_id, qty_done, qty_scrap, note, created_by, updated_by)
       VALUES ($1, $2, 'Quantity update', now(), $3, $4, $5, $6, $7, $7)`,
      [op.id, op.batch_id, user.employee_id, qtyDone, qtyScrap, body.note || null, user.id],
    );
    await client.query(
      `UPDATE operations SET status = 'Running', qty_done = $2, qty_scrap = $3, updated_at = now(), updated_by = $4 WHERE id = $1`,
      [op.id, qtyDone, qtyScrap, user.id],
    );
    await writeAuditLog(
      {
        userId: user.id,
        entity: 'operation',
        entityId: op.id,
        action: 'Update',
        before: { status: op.status, qty_done: lastQty },
        after: { status: 'Running', event: 'Quantity update', qty_done: qtyDone, short_open: shortQty },
      },
      client,
    );
    return {
      operation_id: op.id,
      completed: false,
      status: 'Running',
      qty_done: qtyDone,
      qty_scrap: qtyScrap,
      short_qty: shortQty,
      warning: 'Less than the planned quantity. The rest will stay open.',
      next_operation: null,
    };
  }

  // Full completion or close_short confirmed
  const now = new Date();
  await client.query(
    `INSERT INTO progress_logs (operation_id, batch_id, event, at, employee_id, qty_done, qty_scrap, note, created_by, updated_by)
     VALUES ($1, $2, 'Completed', $3::timestamptz, $4, $5, $6, $7, $8, $8)`,
    [op.id, op.batch_id, now.toISOString(), user.employee_id, qtyDone, qtyScrap, body.note || null, user.id],
  );
  const actualMinutes = await computeActualRunMinutesTx(client, op.id, now);
  await client.query(
    `UPDATE operations
        SET status = 'Completed',
            actual_end = $2::timestamptz,
            actual_minutes = $3,
            qty_done = $4,
            qty_scrap = $5,
            updated_at = now(),
            updated_by = $6
      WHERE id = $1`,
    [op.id, now.toISOString(), actualMinutes, qtyDone, qtyScrap, user.id],
  );

  // Find next operation in batch for completion toast (Section 16.2)
  const scenarioId = await getLiveScenarioId(client);
  const nextRes = await client.query<{ name: string; machine_name: string | null }>(
    `SELECT succ.name, COALESCE(m.name, mg.name) AS machine_name
       FROM operation_links olk
       JOIN operations succ ON succ.id = olk.successor_operation_id AND succ.is_active = true
       JOIN machine_groups mg ON mg.id = succ.machine_group_id
       LEFT JOIN operation_schedules os ON os.operation_id = succ.id AND os.scenario_id = $2 AND os.is_active = true
       LEFT JOIN machines m ON m.id = os.machine_id
      WHERE olk.predecessor_operation_id = $1 AND olk.is_active = true AND succ.status <> 'Cancelled'
      ORDER BY succ.routing_seq ASC
      LIMIT 1`,
    [op.id, scenarioId],
  );
  const nextOp = nextRes.rows[0] || null;

  await syncBatchAndOrderProgressTx(client, op.batch_id, op.order_id, user.id);
  await writeAuditLog(
    {
      userId: user.id,
      entity: 'operation',
      entityId: op.id,
      action: 'Update',
      before: { status: op.status, qty_done: lastQty },
      after: { status: 'Completed', qty_done: qtyDone, qty_scrap: qtyScrap, close_short: Boolean(body.close_short) },
    },
    client,
  );
  await recalculateLiveSchedule(null, 'progress', client);

  return {
    operation_id: op.id,
    completed: true,
    status: 'Completed',
    qty_done: qtyDone,
    qty_scrap: qtyScrap,
    short_qty: shortQty,
    next_operation: nextOp,
  };
}

export async function reportFloorProblemTx(
  client: pg.PoolClient,
  opId: string,
  user: { id: string; role: string; employee_id: string | null; name: string },
  body: FloorProblemRequest,
) {
  const op = await ensureOperatorCanActTx(client, opId, user);
  const empName = user.employee_id
    ? (await client.query<{ name: string }>(`SELECT name FROM employees WHERE id = $1`, [user.employee_id])).rows[0]?.name || user.name
    : user.name;

  let downtimeId: string | null = null;
  const machineStopped = body.type === 'Machine breakdown' && body.machine_stopped !== false && Boolean(op.machine_id);
  if (machineStopped && op.machine_id) {
    const startAt = new Date();
    const endAt = new Date(startAt.getTime() + 4 * 3_600_000);
    const dtIns = await client.query<{ id: string }>(
      `INSERT INTO machine_downtime (machine_id, start_at, end_at, reason, note, created_by, updated_by)
       VALUES ($1, $2::timestamptz, $3::timestamptz, 'Breakdown', $4, $5, $5)
       RETURNING id`,
      [op.machine_id, startAt.toISOString(), endAt.toISOString(), body.note || `Reported by ${empName}`, user.id],
    );
    downtimeId = dtIns.rows[0].id;
  }

  const canonicalProblemType =
    body.type === 'Material problem'
      ? 'Material missing'
      : body.type === 'Quality problem'
        ? 'Quality issue'
        : body.type === 'Tool problem' || body.type === 'Other'
          ? 'Need help'
          : body.type;

  const repIns = await client.query<{ id: string }>(
    `INSERT INTO floor_problem_reports (operation_id, machine_id, employee_id, problem_type, machine_stopped, downtime_id, note, created_by, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)
     RETURNING id`,
    [op.id, op.machine_id, user.employee_id, canonicalProblemType, machineStopped, downtimeId, body.note || null, user.id],
  );

  // Raise Alert A15 synchronously (Section 16.2 & 18.1)
  const noteText = body.note?.trim() || (machineStopped ? 'Machine stopped' : 'Reported from shop floor');
  const msg = ALERT_MESSAGES.A15(empName, body.type, `${op.order_no} ${op.name}`, noteText);
  await client.query(
    `INSERT INTO alerts (alert_type, entity_key, severity, message, order_id, job_id, machine_id, batch_id, operation_id, raised_at, created_by)
     VALUES ('A15', $1, $2, $3, $4, $5, $6, $7, $8, now(), $9)`,
    [
      `problem:${repIns.rows[0].id}`,
      body.type === 'Machine breakdown' ? 'Critical' : 'Warning',
      msg,
      op.order_id,
      op.job_id,
      op.machine_id,
      op.batch_id,
      op.id,
      user.id,
    ],
  );

  await writeAuditLog(
    {
      userId: user.id,
      entity: 'floor_problem',
      entityId: repIns.rows[0].id,
      action: 'Create',
      after: { operation_id: op.id, type: body.type, machine_stopped: machineStopped, downtime_id: downtimeId, note: body.note || null },
    },
    client,
  );

  return { id: repIns.rows[0].id, downtime_id: downtimeId, alert_raised: 'A15' };
}

// ============================================================
// 2. Despatches (Sections 10.5, 10.6, F.11, T15, T40)
// ============================================================

export async function generateDespatchNoTx(client: pg.PoolClient, year: number): Promise<string> {
  const r = await client.query<{ last_seq: number }>(
    `INSERT INTO despatch_number_counters (year, last_seq)
     VALUES ($1, 1)
     ON CONFLICT (year) DO UPDATE SET last_seq = despatch_number_counters.last_seq + 1, updated_at = now()
     RETURNING last_seq`,
    [year],
  );
  return `DSP-${year}-${String(r.rows[0].last_seq).padStart(4, '0')}`;
}

export async function getDueForDespatchList(withinDays?: number): Promise<DueForDespatchBatchRow[]> {
  const today = toIstDateOnly(new Date());
  const horizonDate = withinDays ? toIstDateOnly(new Date(Date.now() + withinDays * 86_400_000)) : null;

  const r = await query<{
    order_id: string;
    order_no: string;
    order_status: string;
    order_line_id: string;
    line_no: number;
    customer_name: string;
    item_id: string;
    item_code: string;
    item_name: string;
    uom: string;
    batch_id: string;
    batch_no: number;
    batch_code: string;
    due_date: Date | string;
    batch_qty: string;
    batch_status: string;
    already_despatched: string;
    completed_ops: number;
    total_ops: number;
    end_step_good_qty: string | null;
    last_planned_end: Date | null;
    last_actual_end: Date | null;
  }>(
    `SELECT o.id AS order_id, o.order_no, o.status AS order_status,
            ol.id AS order_line_id, ol.line_no, c.name AS customer_name,
            i.id AS item_id, i.code AS item_code, i.name AS item_name, ol.uom,
            b.id AS batch_id, b.batch_no, b.batch_code, b.due_date, b.qty AS batch_qty, b.status AS batch_status,
            COALESCE((
              SELECT SUM(dl.qty) FROM despatch_lines dl
              JOIN despatches d ON d.id = dl.despatch_id
              WHERE dl.batch_id = b.id AND dl.is_active = true AND d.is_active = true
            ), 0)::text AS already_despatched,
            (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status = 'Completed') AS completed_ops,
            (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status <> 'Cancelled') AS total_ops,
            (SELECT MIN(op.qty_done)
               FROM operations op
              WHERE op.batch_id = b.id
                AND op.is_active = true
                AND op.status <> 'Cancelled'
                AND NOT EXISTS (
                  SELECT 1 FROM operation_links lk
                   WHERE lk.predecessor_operation_id = op.id AND lk.is_active = true
                )
                AND (
                  EXISTS (SELECT 1 FROM operation_links lk2 WHERE lk2.batch_id = b.id AND lk2.is_active = true)
                  OR op.routing_seq = (
                    SELECT MAX(op2.routing_seq) FROM operations op2
                     WHERE op2.batch_id = b.id AND op2.is_active = true AND op2.status <> 'Cancelled'
                  )
                )
            )::text AS end_step_good_qty,
            (SELECT MAX(os.planned_end) FROM operation_schedules os
              JOIN operations op ON op.id = os.operation_id
              JOIN scenarios sc ON sc.id = os.scenario_id AND sc.is_live = true
             WHERE op.batch_id = b.id AND op.is_active = true AND os.is_active = true) AS last_planned_end,
            (SELECT MAX(op.actual_end) FROM operations op
              WHERE op.batch_id = b.id AND op.is_active = true AND op.status = 'Completed') AS last_actual_end
       FROM batches b
       JOIN jobs j ON j.id = b.job_id AND j.is_active = true
       JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
       JOIN orders o ON o.id = ol.order_id AND o.is_active = true
       JOIN customers c ON c.id = o.customer_id
       JOIN items i ON i.id = ol.item_id
      WHERE b.is_active = true
        AND b.status <> 'Cancelled'
        AND b.status <> 'Despatched'
        AND o.status NOT IN ('Cancelled', 'Closed', 'Draft')
      ORDER BY b.due_date ASC, o.order_no ASC, ol.line_no ASC, b.batch_no ASC`,
  );

  const out: DueForDespatchBatchRow[] = [];
  for (const row of r.rows) {
    const batchQty = Number(row.batch_qty || 0);
    const already = Number(row.already_despatched || 0);
    const allDone = row.total_ops > 0 && row.completed_ops === row.total_ops;
    const producedCap =
      allDone && row.end_step_good_qty !== null && Number(row.end_step_good_qty) > 0
        ? Math.min(batchQty, Number(row.end_step_good_qty))
        : batchQty;
    const remaining = Math.max(0, round3(producedCap - already));
    if (remaining <= 1e-6) continue;

    const dueStr = asDateStr(row.due_date);
    const plannedDesp = row.last_planned_end ? toIstDateOnly(row.last_planned_end) : dueStr;

    const dueSoon = plannedDesp <= toIstDateOnly(new Date(Date.now() + 7 * 86_400_000)) || dueStr <= toIstDateOnly(new Date(Date.now() + 7 * 86_400_000));
    if (!allDone && !dueSoon && row.batch_status !== 'Completed' && row.batch_status !== 'Partly despatched') {
      continue;
    }
    if (horizonDate && plannedDesp > horizonDate && !allDone) {
      continue;
    }

    const readyQty = allDone || row.batch_status === 'Completed' || row.batch_status === 'Partly despatched' ? remaining : 0;
    const lastCompletedDate = allDone && row.last_actual_end ? toIstDateOnly(row.last_actual_end) : null;
    const daysWaiting = lastCompletedDate ? Math.max(0, istCalendarDaysBetween(lastCompletedDate, today)) : null;
    out.push({
      order_id: row.order_id,
      order_no: row.order_no,
      order_status: row.order_status,
      order_line_id: row.order_line_id,
      line_no: row.line_no,
      customer_name: row.customer_name,
      item_id: row.item_id,
      item_code: row.item_code,
      item_name: row.item_name,
      uom: row.uom,
      batch_id: row.batch_id,
      batch_no: row.batch_no,
      batch_code: row.batch_code,
      due_date: dueStr,
      planned_despatch: plannedDesp || today,
      batch_qty: batchQty,
      already_despatched: already,
      ready_to_despatch: readyQty,
      batch_status: row.batch_status,
      days_waiting: daysWaiting,
    });
  }
  return out;
}

export async function getOrderDespatchContext(orderNo: string): Promise<{
  order: { id: string; order_no: string; status: string; customer_name: string };
  batches: DueForDespatchBatchRow[];
  despatches: DespatchRecordDto[];
}> {
  const oRes = await query<{ id: string; order_no: string; status: string; customer_name: string }>(
    `SELECT o.id, o.order_no, o.status, c.name AS customer_name
       FROM orders o JOIN customers c ON c.id = o.customer_id
      WHERE UPPER(o.order_no) = UPPER($1) AND o.is_active = true`,
    [orderNo],
  );
  const order = oRes.rows[0];
  if (!order) throw new HttpError(404, 'not_found', 'Order not found.');

  const bRes = await query<{
    order_line_id: string;
    line_no: number;
    item_id: string;
    item_code: string;
    item_name: string;
    uom: string;
    batch_id: string;
    batch_no: number;
    batch_code: string;
    due_date: Date | string;
    batch_qty: string;
    batch_status: string;
    already_despatched: string;
    completed_ops: number;
    total_ops: number;
    end_step_good_qty: string | null;
  }>(
    `SELECT ol.id AS order_line_id, ol.line_no, i.id AS item_id, i.code AS item_code, i.name AS item_name, ol.uom,
            b.id AS batch_id, b.batch_no, b.batch_code, b.due_date, b.qty AS batch_qty, b.status AS batch_status,
            COALESCE((
              SELECT SUM(dl.qty) FROM despatch_lines dl
              JOIN despatches d ON d.id = dl.despatch_id
              WHERE dl.batch_id = b.id AND dl.is_active = true AND d.is_active = true
            ), 0)::text AS already_despatched,
            (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status = 'Completed') AS completed_ops,
            (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status <> 'Cancelled') AS total_ops,
            (SELECT MIN(op.qty_done)
               FROM operations op
              WHERE op.batch_id = b.id
                AND op.is_active = true
                AND op.status <> 'Cancelled'
                AND NOT EXISTS (
                  SELECT 1 FROM operation_links lk
                   WHERE lk.predecessor_operation_id = op.id AND lk.is_active = true
                )
                AND (
                  EXISTS (SELECT 1 FROM operation_links lk2 WHERE lk2.batch_id = b.id AND lk2.is_active = true)
                  OR op.routing_seq = (
                    SELECT MAX(op2.routing_seq) FROM operations op2
                     WHERE op2.batch_id = b.id AND op2.is_active = true AND op2.status <> 'Cancelled'
                  )
                )
            )::text AS end_step_good_qty
       FROM batches b
       JOIN jobs j ON j.id = b.job_id AND j.is_active = true
       JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
       JOIN items i ON i.id = ol.item_id
      WHERE ol.order_id = $1 AND b.is_active = true AND b.status <> 'Cancelled'
      ORDER BY ol.line_no ASC, b.batch_no ASC`,
    [order.id],
  );

  const batches: DueForDespatchBatchRow[] = bRes.rows.map((row) => {
    const batchQty = Number(row.batch_qty || 0);
    const already = Number(row.already_despatched || 0);
    const allDone = row.total_ops > 0 && row.completed_ops === row.total_ops;
    const producedCap =
      allDone && row.end_step_good_qty !== null && Number(row.end_step_good_qty) > 0
        ? Math.min(batchQty, Number(row.end_step_good_qty))
        : batchQty;
    const remaining = Math.max(0, round3(producedCap - already));
    const ready = allDone || row.batch_status === 'Completed' || row.batch_status === 'Partly despatched' ? remaining : 0;
    const dueStr = asDateStr(row.due_date);
    return {
      order_id: order.id,
      order_no: order.order_no,
      order_status: order.status,
      order_line_id: row.order_line_id,
      line_no: row.line_no,
      customer_name: order.customer_name,
      item_id: row.item_id,
      item_code: row.item_code,
      item_name: row.item_name,
      uom: row.uom,
      batch_id: row.batch_id,
      batch_no: row.batch_no,
      batch_code: row.batch_code,
      due_date: dueStr,
      planned_despatch: dueStr,
      batch_qty: batchQty,
      already_despatched: already,
      ready_to_despatch: ready,
      batch_status: row.batch_status,
    };
  });

  const dRes = await query<{
    id: string;
    despatch_no: string;
    despatch_date: Date | string;
    vehicle_no: string | null;
    note: string | null;
    version: number;
  }>(
    `SELECT id, despatch_no, despatch_date, vehicle_no, note, version
       FROM despatches
      WHERE order_id = $1 AND is_active = true
      ORDER BY despatch_date DESC, created_at DESC`,
    [order.id],
  );

  const despatches: DespatchRecordDto[] = [];
  for (const d of dRes.rows) {
    const lRes = await query<{
      id: string;
      order_line_id: string;
      batch_id: string;
      batch_code: string;
      item_code: string;
      item_name: string;
      uom: string;
      qty: string;
    }>(
      `SELECT dl.id, dl.order_line_id, dl.batch_id, b.batch_code, i.code AS item_code, i.name AS item_name, ol.uom, dl.qty
         FROM despatch_lines dl
         JOIN batches b ON b.id = dl.batch_id
         JOIN order_lines ol ON ol.id = dl.order_line_id
         JOIN items i ON i.id = ol.item_id
        WHERE dl.despatch_id = $1 AND dl.is_active = true
        ORDER BY ol.line_no, b.batch_no`,
      [d.id],
    );
    despatches.push({
      id: d.id,
      despatch_no: d.despatch_no,
      order_id: order.id,
      order_no: order.order_no,
      despatch_date: asDateStr(d.despatch_date),
      vehicle_no: d.vehicle_no,
      note: d.note,
      version: d.version,
      lines: lRes.rows.map((l) => ({
        id: l.id,
        order_line_id: l.order_line_id,
        batch_id: l.batch_id,
        batch_code: l.batch_code,
        item_code: l.item_code,
        item_name: l.item_name,
        uom: l.uom,
        qty: Number(l.qty || 0),
      })),
    });
  }

  return { order, batches, despatches };
}

export async function recomputeOrderDespatchStatusTx(
  client: pg.PoolClient,
  orderId: string,
  userId: string,
): Promise<{ orderStatus: string }> {
  const bRes = await client.query<{
    id: string;
    qty: string;
    status: string;
    released_at: Date | null;
    despatched_qty: string;
    completed_ops: number;
    total_ops: number;
    started_ops: number;
  }>(
    `SELECT b.id, b.qty, b.status, j.released_at,
            COALESCE((
              SELECT SUM(dl.qty) FROM despatch_lines dl
              JOIN despatches d ON d.id = dl.despatch_id
              WHERE dl.batch_id = b.id AND dl.is_active = true AND d.is_active = true
            ), 0)::text AS despatched_qty,
            (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status = 'Completed') AS completed_ops,
            (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status <> 'Cancelled') AS total_ops,
            (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status IN ('Running','Paused','Completed')) AS started_ops
       FROM batches b
       JOIN jobs j ON j.id = b.job_id AND j.is_active = true
       JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
      WHERE ol.order_id = $1 AND b.is_active = true AND b.status <> 'Cancelled'
      FOR UPDATE OF b`,
    [orderId],
  );

  const { batchStatuses, orderStatus } = deriveDespatchStatuses({
    batches: bRes.rows.map((r) => ({
      id: r.id,
      qty: Number(r.qty || 0),
      despatched_qty: Number(r.despatched_qty || 0),
      completed_all_ops: r.total_ops > 0 && r.completed_ops === r.total_ops,
      started_any_op: r.started_ops > 0,
      released: Boolean(r.released_at),
    })),
  });

  for (const r of bRes.rows) {
    const nextB = batchStatuses.get(r.id);
    if (nextB && nextB !== r.status) {
      await client.query(`UPDATE batches SET status = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [r.id, nextB, userId]);
    }
  }

  const oRes = await client.query<{ status: string }>(`SELECT status FROM orders WHERE id = $1 FOR UPDATE`, [orderId]);
  const curStatus = oRes.rows[0]?.status;
  if (curStatus && !['Cancelled', 'Closed', 'On hold', 'Draft'].includes(curStatus)) {
    // Migration 002 updated orders_status_check to include 'Ready to despatch'.
    if (orderStatus !== curStatus) {
      await client.query(`UPDATE orders SET status = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [
        orderId,
        orderStatus,
        userId,
      ]);
    }
  }
  return { orderStatus };
}

export async function createDespatchTx(
  client: pg.PoolClient,
  orderNo: string,
  body: CreateDespatchRequest,
  userId: string,
): Promise<DespatchRecordDto> {
  const today = toIstDateOnly(new Date());
  if (!body.despatch_date || body.despatch_date > today) {
    throw new HttpError(422, 'validation_error', 'Despatch date cannot be in the future.');
  }

  const positiveLines = (body.lines || []).filter((l) => Number(l.qty) > 0);
  if (positiveLines.length === 0) {
    throw new HttpError(422, 'despatch_empty', 'Enter a quantity for at least one batch.');
  }

  const oRes = await client.query<{ id: string; order_no: string; status: string }>(
    `SELECT id, order_no, status FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true FOR UPDATE`,
    [orderNo],
  );
  const order = oRes.rows[0];
  if (!order) throw new HttpError(404, 'not_found', 'Order not found.');
  if (['Cancelled', 'Closed', 'Draft'].includes(order.status)) {
    throw new HttpError(422, 'order_transition', `Cannot record despatch for an order in ${order.status} status.`);
  }

  const resolvedLines: Array<{
    batch_id: string;
    batch_code: string;
    order_line_id: string;
    item_code: string;
    item_name: string;
    uom: string;
    qty: number;
  }> = [];

  for (const reqLine of positiveLines) {
    const bRes = await client.query<{
      batch_id: string;
      batch_code: string;
      order_line_id: string;
      qty: string;
      item_code: string;
      item_name: string;
      uom: string;
      already_despatched: string;
      completed_ops: number;
      total_ops: number;
      end_step_good_qty: string | null;
    }>(
      `SELECT b.id AS batch_id, b.batch_code, ol.id AS order_line_id, b.qty,
              i.code AS item_code, i.name AS item_name, ol.uom,
              COALESCE((
                SELECT SUM(dl.qty) FROM despatch_lines dl
                JOIN despatches d ON d.id = dl.despatch_id
                WHERE dl.batch_id = b.id AND dl.is_active = true AND d.is_active = true
              ), 0)::text AS already_despatched,
              (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status = 'Completed') AS completed_ops,
              (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status <> 'Cancelled') AS total_ops,
              (SELECT MIN(op.qty_done)
                 FROM operations op
                WHERE op.batch_id = b.id
                  AND op.is_active = true
                  AND op.status <> 'Cancelled'
                  AND NOT EXISTS (
                    SELECT 1 FROM operation_links lk
                     WHERE lk.predecessor_operation_id = op.id AND lk.is_active = true
                  )
                  AND (
                    EXISTS (SELECT 1 FROM operation_links lk2 WHERE lk2.batch_id = b.id AND lk2.is_active = true)
                    OR op.routing_seq = (
                      SELECT MAX(op2.routing_seq) FROM operations op2
                       WHERE op2.batch_id = b.id AND op2.is_active = true AND op2.status <> 'Cancelled'
                    )
                  )
              )::text AS end_step_good_qty
         FROM batches b
         JOIN jobs j ON j.id = b.job_id AND j.is_active = true
         JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
         JOIN items i ON i.id = ol.item_id
        WHERE b.id = $1 AND ol.order_id = $2 AND b.is_active = true
        FOR UPDATE OF b`,
      [reqLine.batch_id, order.id],
    );
    const b = bRes.rows[0];
    if (!b) throw new HttpError(404, 'not_found', 'Batch not found on this order.');
    const batchQty = Number(b.qty || 0);
    const allDone = b.total_ops > 0 && b.completed_ops === b.total_ops;
    const producedCap =
      allDone && b.end_step_good_qty !== null && Number(b.end_step_good_qty) > 0
        ? Math.min(batchQty, Number(b.end_step_good_qty))
        : batchQty;
    const ready = Math.max(0, round3(producedCap - Number(b.already_despatched || 0)));
    if (Number(reqLine.qty) > ready + 1e-6) {
      throw new HttpError(422, 'despatch_over', `This despatch cannot be more than ${ready}.`);
    }
    resolvedLines.push({
      batch_id: b.batch_id,
      batch_code: b.batch_code,
      order_line_id: b.order_line_id,
      item_code: b.item_code,
      item_name: b.item_name,
      uom: b.uom,
      qty: Number(reqLine.qty),
    });
  }

  const year = Number(body.despatch_date.slice(0, 4)) || new Date().getUTCFullYear();
  const despatchNo = await generateDespatchNoTx(client, year);

  const insDesp = await client.query<{ id: string; version: number }>(
    `INSERT INTO despatches (order_id, despatch_no, despatch_date, vehicle_no, note, version, created_by, updated_by)
     VALUES ($1, $2, $3::date, $4, $5, 1, $6, $6)
     RETURNING id, version`,
    [order.id, despatchNo, body.despatch_date, body.vehicle_no?.trim() || null, body.note?.trim() || null, userId],
  );
  const despatchId = insDesp.rows[0].id;
  const lineDtos: DespatchRecordDto['lines'] = [];

  for (const rl of resolvedLines) {
    const insLine = await client.query<{ id: string }>(
      `INSERT INTO despatch_lines (despatch_id, order_line_id, batch_id, qty, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $5)
       RETURNING id`,
      [despatchId, rl.order_line_id, rl.batch_id, rl.qty, userId],
    );
    lineDtos.push({
      id: insLine.rows[0].id,
      order_line_id: rl.order_line_id,
      batch_id: rl.batch_id,
      batch_code: rl.batch_code,
      item_code: rl.item_code,
      item_name: rl.item_name,
      uom: rl.uom,
      qty: rl.qty,
    });
  }

  await recomputeOrderDespatchStatusTx(client, order.id, userId);

  await writeAuditLog(
    {
      userId,
      entity: 'despatch',
      entityId: order.order_no,
      action: 'Create',
      after: {
        despatch_id: despatchId,
        despatch_no: despatchNo,
        despatch_date: body.despatch_date,
        vehicle_no: body.vehicle_no || null,
        lines: lineDtos.map((l) => ({ batch_code: l.batch_code, qty: l.qty })),
      },
    },
    client,
  );

  return {
    id: despatchId,
    despatch_no: despatchNo,
    order_id: order.id,
    order_no: order.order_no,
    despatch_date: body.despatch_date,
    vehicle_no: body.vehicle_no?.trim() || null,
    note: body.note?.trim() || null,
    version: insDesp.rows[0].version,
    lines: lineDtos,
  };
}

export async function updateDespatchTx(
  client: pg.PoolClient,
  despatchId: string,
  expectedVersion: number | null,
  body: { despatch_date?: string; vehicle_no?: string; note?: string; lines?: Array<{ batch_id: string; qty: number }>; reason: string },
  userId: string,
): Promise<DespatchRecordDto> {
  if (!body.reason || body.reason.trim().length < 3) {
    throw new HttpError(422, 'reason_required', 'A reason is mandatory to edit a despatch.');
  }
  const dRes = await client.query<{
    id: string;
    order_id: string;
    order_no: string;
    despatch_no: string;
    despatch_date: Date | string;
    vehicle_no: string | null;
    note: string | null;
    version: number;
    updated_at: Date;
    updated_by_name: string | null;
  }>(
    `SELECT d.*, o.order_no, u.name AS updated_by_name
       FROM despatches d
       JOIN orders o ON o.id = d.order_id
       LEFT JOIN users u ON u.id = d.updated_by
      WHERE d.id = $1 AND d.is_active = true
      FOR UPDATE OF d`,
    [despatchId],
  );
  const d = dRes.rows[0];
  if (!d) throw new HttpError(404, 'not_found', 'Despatch not found.');
  if (expectedVersion !== null && d.version !== expectedVersion) {
    throw new HttpError(
      409,
      'version_conflict',
      `This record was changed by ${d.updated_by_name || 'another user'} at ${formatIstDateTimeShort(d.updated_at)}. Reload to see the latest.`,
    );
  }

  const nextDate = body.despatch_date || asDateStr(d.despatch_date);
  if (nextDate > toIstDateOnly(new Date())) {
    throw new HttpError(422, 'validation_error', 'Despatch date cannot be in the future.');
  }

  const beforeLines = (
    await client.query<{ batch_id: string; qty: string }>(`SELECT batch_id, qty FROM despatch_lines WHERE despatch_id = $1 AND is_active = true`, [
      d.id,
    ])
  ).rows;

  if (body.lines) {
    const positive = body.lines.filter((l) => Number(l.qty) > 0);
    if (positive.length === 0) {
      throw new HttpError(422, 'despatch_empty', 'Enter a quantity for at least one batch.');
    }
    await client.query(`UPDATE despatch_lines SET is_active = false, updated_at = now(), updated_by = $2 WHERE despatch_id = $1`, [d.id, userId]);
    for (const rl of positive) {
      const bRes = await client.query<{
        batch_id: string;
        order_line_id: string;
        qty: string;
        already_other: string;
        completed_ops: number;
        total_ops: number;
        end_step_good_qty: string | null;
      }>(
        `SELECT b.id AS batch_id, ol.id AS order_line_id, b.qty,
                COALESCE((
                  SELECT SUM(dl.qty) FROM despatch_lines dl
                  JOIN despatches dp ON dp.id = dl.despatch_id
                  WHERE dl.batch_id = b.id AND dl.is_active = true AND dp.is_active = true AND dp.id <> $2
                ), 0)::text AS already_other,
                (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status = 'Completed') AS completed_ops,
                (SELECT COUNT(*)::int FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND op.status <> 'Cancelled') AS total_ops,
                (SELECT MIN(op.qty_done)
                   FROM operations op
                  WHERE op.batch_id = b.id
                    AND op.is_active = true
                    AND op.status <> 'Cancelled'
                    AND NOT EXISTS (
                      SELECT 1 FROM operation_links lk
                       WHERE lk.predecessor_operation_id = op.id AND lk.is_active = true
                    )
                    AND (
                      EXISTS (SELECT 1 FROM operation_links lk2 WHERE lk2.batch_id = b.id AND lk2.is_active = true)
                      OR op.routing_seq = (
                        SELECT MAX(op2.routing_seq) FROM operations op2
                         WHERE op2.batch_id = b.id AND op2.is_active = true AND op2.status <> 'Cancelled'
                      )
                    )
                )::text AS end_step_good_qty
           FROM batches b
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
          WHERE b.id = $1 AND ol.order_id = $3 AND b.is_active = true
          FOR UPDATE OF b`,
        [rl.batch_id, d.id, d.order_id],
      );
      const b = bRes.rows[0];
      if (!b) throw new HttpError(404, 'not_found', 'Batch not found on this order.');
      const batchQty = Number(b.qty || 0);
      const allDone = b.total_ops > 0 && b.completed_ops === b.total_ops;
      const producedCap =
        allDone && b.end_step_good_qty !== null && Number(b.end_step_good_qty) > 0
          ? Math.min(batchQty, Number(b.end_step_good_qty))
          : batchQty;
      const ready = Math.max(0, round3(producedCap - Number(b.already_other || 0)));
      if (Number(rl.qty) > ready + 1e-6) {
        throw new HttpError(422, 'despatch_over', `This despatch cannot be more than ${ready}.`);
      }
      await client.query(
        `INSERT INTO despatch_lines (despatch_id, order_line_id, batch_id, qty, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5)`,
        [d.id, b.order_line_id, b.batch_id, rl.qty, userId],
      );
    }
  }

  const nextVehicle = body.vehicle_no !== undefined ? body.vehicle_no.trim() || null : d.vehicle_no;
  const nextNote = body.note !== undefined ? body.note.trim() || null : d.note;
  const upd = await client.query<{ version: number }>(
    `UPDATE despatches
        SET despatch_date = $2::date, vehicle_no = $3, note = $4, version = version + 1, updated_at = now(), updated_by = $5
      WHERE id = $1
      RETURNING version`,
    [d.id, nextDate, nextVehicle, nextNote, userId],
  );

  await recomputeOrderDespatchStatusTx(client, d.order_id, userId);

  await writeAuditLog(
    {
      userId,
      entity: 'despatch',
      entityId: d.order_no,
      action: 'Update',
      before: { despatch_no: d.despatch_no, despatch_date: asDateStr(d.despatch_date), vehicle_no: d.vehicle_no, lines: beforeLines },
      after: { despatch_no: d.despatch_no, despatch_date: nextDate, vehicle_no: nextVehicle, reason: body.reason.trim() },
    },
    client,
  );

  const lRes = await client.query<{
    id: string;
    order_line_id: string;
    batch_id: string;
    batch_code: string;
    item_code: string;
    item_name: string;
    uom: string;
    qty: string;
  }>(
    `SELECT dl.id, dl.order_line_id, dl.batch_id, b.batch_code, i.code AS item_code, i.name AS item_name, ol.uom, dl.qty
       FROM despatch_lines dl
       JOIN batches b ON b.id = dl.batch_id
       JOIN order_lines ol ON ol.id = dl.order_line_id
       JOIN items i ON i.id = ol.item_id
      WHERE dl.despatch_id = $1 AND dl.is_active = true`,
    [d.id],
  );

  return {
    id: d.id,
    despatch_no: d.despatch_no,
    order_id: d.order_id,
    order_no: d.order_no,
    despatch_date: nextDate,
    vehicle_no: nextVehicle,
    note: nextNote,
    version: upd.rows[0].version,
    lines: lRes.rows.map((l) => ({
      id: l.id,
      order_line_id: l.order_line_id,
      batch_id: l.batch_id,
      batch_code: l.batch_code,
      item_code: l.item_code,
      item_name: l.item_name,
      uom: l.uom,
      qty: Number(l.qty || 0),
    })),
  };
}

export async function deleteDespatchTx(
  client: pg.PoolClient,
  despatchId: string,
  expectedVersion: number | null,
  reason: string,
  userId: string,
): Promise<void> {
  if (!reason || reason.trim().length < 3) {
    throw new HttpError(422, 'reason_required', 'A reason is mandatory to delete a despatch.');
  }
  const dRes = await client.query<{
    id: string;
    order_id: string;
    order_no: string;
    despatch_no: string;
    version: number;
    updated_at: Date;
    updated_by_name: string | null;
  }>(
    `SELECT d.id, d.order_id, o.order_no, d.despatch_no, d.version, d.updated_at, u.name AS updated_by_name
       FROM despatches d
       JOIN orders o ON o.id = d.order_id
       LEFT JOIN users u ON u.id = d.updated_by
      WHERE d.id = $1 AND d.is_active = true
      FOR UPDATE OF d`,
    [despatchId],
  );
  const d = dRes.rows[0];
  if (!d) throw new HttpError(404, 'not_found', 'Despatch not found.');
  if (expectedVersion !== null && d.version !== expectedVersion) {
    throw new HttpError(
      409,
      'version_conflict',
      `This record was changed by ${d.updated_by_name || 'another user'} at ${formatIstDateTimeShort(d.updated_at)}. Reload to see the latest.`,
    );
  }

  await client.query(`UPDATE despatch_lines SET is_active = false, updated_at = now(), updated_by = $2 WHERE despatch_id = $1`, [d.id, userId]);
  await client.query(`UPDATE despatches SET is_active = false, version = version + 1, updated_at = now(), updated_by = $2 WHERE id = $1`, [d.id, userId]);
  await recomputeOrderDespatchStatusTx(client, d.order_id, userId);

  await writeAuditLog(
    {
      userId,
      entity: 'despatch',
      entityId: d.order_no,
      action: 'Delete',
      before: { despatch_id: d.id, despatch_no: d.despatch_no },
      after: { deleted: true, reason: reason.trim() },
    },
    client,
  );
}

// ============================================================
// 3. Capital Blocked & Daily Snapshot Engine (13.3, T23, T24)
// ============================================================

async function buildOrderCapitalInput(
  runner: DbRunner,
  orderId: string,
): Promise<OrderCapitalInput | null> {
  const oRes = await runner.query<{
    id: string;
    order_no: string;
    status: string;
    confirmed_at: Date | null;
    advance_received_paise: string;
  }>(
    `SELECT id, order_no, status, confirmed_at, advance_received_paise
       FROM orders WHERE id = $1 AND is_active = true`,
    [orderId],
  );
  const o = oRes.rows[0];
  if (!o) return null;

  const scenarioId = await getLiveScenarioId(runner);
  const batchesRes = await runner.query<{ id: string; qty: string }>(
    `SELECT b.id, b.qty
       FROM batches b
       JOIN jobs j ON j.id = b.job_id AND j.is_active = true
       JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
      WHERE ol.order_id = $1 AND b.is_active = true AND b.status <> 'Cancelled'`,
    [orderId],
  );

  const batchInputs: BatchCapitalInput[] = [];
  for (const b of batchesRes.rows) {
    const issRes = await runner.query<{ issued_at: Date; cost_paise: string; qty: string; std_cost_paise: string }>(
      `SELECT mi.issued_at, mi.cost_paise, mi.qty, i.std_cost_paise
         FROM material_issues mi
         JOIN items i ON i.id = mi.rm_item_id
        WHERE mi.batch_id = $1 AND mi.is_active = true
        ORDER BY mi.issued_at ASC`,
      [b.id],
    );

    const opsRes = await runner.query<{
      id: string;
      routing_seq: number;
      status: string;
      actual_start: Date | null;
      actual_end: Date | null;
      planned_minutes: number;
      mach_rate: string | null;
      assigned_emp_rate: string;
    }>(
      `SELECT op.id, op.routing_seq, op.status, op.actual_start, op.actual_end, op.planned_minutes,
              m.hourly_cost_paise AS mach_rate,
              COALESCE((
                SELECT SUM(COALESCE(e.hourly_cost_paise, 0))
                  FROM assignments a JOIN employees e ON e.id = a.employee_id
                 WHERE a.operation_id = op.id AND a.scenario_id = $2 AND a.is_active = true
              ), 0)::text AS assigned_emp_rate
         FROM operations op
         LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
         LEFT JOIN machines m ON m.id = os.machine_id
        WHERE op.batch_id = $1 AND op.is_active = true AND op.status <> 'Cancelled'
        ORDER BY op.routing_seq ASC`,
      [b.id, scenarioId],
    );

    const convIntervals: NonNullable<BatchCapitalInput['conv_intervals']> = [];
    const fallbackCompletedConv: NonNullable<BatchCapitalInput['fallback_completed_conv']> = [];
    let firstOpActualStart: string | null = null;
    const lastOp = opsRes.rows[opsRes.rows.length - 1] || null;
    const lastOpQtyEvents: Array<{ date: string; qty_done: number }> = [];

    for (const op of opsRes.rows) {
      if (op.actual_start) {
        const dt = toIstDateOnly(op.actual_start);
        if (!firstOpActualStart || dt < firstOpActualStart) firstOpActualStart = dt;
      }
      const hourlyRate = Number(op.mach_rate || 0) + Number(op.assigned_emp_rate || 0);
      const logs = await runner.query<{ event: string; at: Date; qty_done: string }>(
        `SELECT event, at, qty_done FROM progress_logs WHERE operation_id = $1 AND is_active = true ORDER BY at ASC`,
        [op.id],
      );
      let activeStartMs: number | null = null;
      let hadInterval = false;
      for (const lg of logs.rows) {
        const ts = new Date(lg.at).getTime();
        if (lastOp && op.id === lastOp.id && Number(lg.qty_done || 0) > 0) {
          lastOpQtyEvents.push({ date: toIstDateOnly(lg.at), qty_done: Number(lg.qty_done) });
        }
        if (lg.event === 'Started' || lg.event === 'Resumed') {
          if (activeStartMs === null) activeStartMs = ts;
        } else if ((lg.event === 'Paused' || lg.event === 'Completed') && activeStartMs !== null) {
          if (ts > activeStartMs && hourlyRate > 0) {
            convIntervals.push({ start_ms: activeStartMs, end_ms: ts, hourly_rate_paise: hourlyRate });
          }
          hadInterval = true;
          activeStartMs = null;
        }
      }
      if (activeStartMs !== null && hourlyRate > 0) {
        convIntervals.push({ start_ms: activeStartMs, end_ms: Date.now(), hourly_rate_paise: hourlyRate });
        hadInterval = true;
      }
      if (!hadInterval && op.status === 'Completed' && op.actual_end && Number(op.planned_minutes || 0) > 0 && hourlyRate > 0) {
        fallbackCompletedConv.push({
          completed_date: toIstDateOnly(op.actual_end),
          cost_paise: Math.round((Number(op.planned_minutes) / 60) * hourlyRate),
        });
      }
    }

    const despRes = await runner.query<{ despatch_date: Date | string; qty: string }>(
      `SELECT d.despatch_date, dl.qty
         FROM despatch_lines dl
         JOIN despatches d ON d.id = dl.despatch_id
        WHERE dl.batch_id = $1 AND dl.is_active = true AND d.is_active = true
        ORDER BY d.despatch_date ASC`,
      [b.id],
    );

    batchInputs.push({
      batch_id: b.id,
      batch_qty: Number(b.qty || 0),
      first_op_actual_start_date: firstOpActualStart,
      last_op_completed_qty_events: lastOpQtyEvents,
      issues: issRes.rows.map((iss) => {
        const c = Number(iss.cost_paise || 0);
        const fallback = Math.round(Number(iss.qty || 0) * Number(iss.std_cost_paise || 0));
        return {
          issued_date: toIstDateOnly(iss.issued_at),
          cost_paise: c !== 0 ? c : fallback,
        };
      }),
      conv_intervals: convIntervals,
      fallback_completed_conv: fallbackCompletedConv,
      despatches: despRes.rows.map((d) => ({
        despatch_date: asDateStr(d.despatch_date),
        qty: Number(d.qty || 0),
      })),
    });
  }

  return {
    order_id: o.id,
    order_no: o.order_no,
    order_status: o.status,
    confirmed_at: o.confirmed_at ? toIstDateOnly(o.confirmed_at) : null,
    advance_received_paise: Number(o.advance_received_paise || 0),
    batches: batchInputs,
  };
}

export async function getOrderCapitalDetail(orderNo: string): Promise<{
  order_no: string;
  first_issue_date: string | null;
  end_date: string | null;
  summary: {
    avg_blocked_paise: number;
    peak_paise: number;
    peak_date: string | null;
    capital_days: number;
    cost_of_capital_paise: number;
    days_blocked: number;
  };
  daily: Array<{
    date: string;
    rm_paise: number;
    conv_paise: number;
    despatched_paise: number;
    blocked_paise: number;
    fg_waiting_paise: number;
    wip_paise: number;
    idle_rm_paise: number;
    advance_paise: number;
    net_paise: number;
  }>;
}> {
  const oRes = await query<{ id: string; order_no: string }>(
    `SELECT id, order_no FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
    [orderNo],
  );
  const o = oRes.rows[0];
  if (!o) throw new HttpError(404, 'not_found', 'Order not found.');

  const ratePct = await getNumberSetting({ query }, 'capital_cost_rate_pct', 12);
  const today = toIstDateOnly(new Date());
  const input = await buildOrderCapitalInput({ query }, o.id);
  if (!input) throw new HttpError(404, 'not_found', 'Order not found.');

  const calc = computeOrderCapitalBlocked(input, today, ratePct);
  return {
    order_no: o.order_no,
    first_issue_date: calc.first_issue_date,
    end_date: calc.end_date,
    summary: {
      avg_blocked_paise: calc.summary.avg_blocked_paise,
      peak_paise: calc.summary.peak_paise,
      peak_date: calc.summary.peak_date,
      capital_days: calc.summary.capital_days_paise,
      cost_of_capital_paise: calc.summary.cost_of_capital_paise,
      days_blocked: calc.summary.days_blocked,
    },
    daily: calc.daily,
  };
}

/**
 * Snapshot capital_daily rows for [fromDate, toDate] (excluding today, unless includeToday=true)
 * Used by the 00:30 IST daily background job (previous day) and Admin Recompute history job.
 */
export async function computeAndPersistCapitalDailyRangeWithRunner(
  runner: DbRunner,
  fromDate: string,
  toDate: string,
  userId?: string | null,
  includeToday = false,
): Promise<{ dates: number; rows_written: number }> {
  const today = toIstDateOnly(new Date());
  const capEnd = includeToday ? toDate : toDate >= today ? new Date(Date.parse(`${today}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10) : toDate;
  if (fromDate > capEnd) return { dates: 0, rows_written: 0 };

  const targetDates = enumerateIstDates(fromDate, capEnd);
  const ratePct = await getNumberSetting(runner, 'capital_cost_rate_pct', 12);

  const ordRes = await runner.query<{ id: string }>(
    `SELECT DISTINCT o.id
       FROM orders o
       JOIN order_lines ol ON ol.order_id = o.id
       JOIN jobs j ON j.order_line_id = ol.id
       JOIN material_issues mi ON mi.job_id = j.id AND mi.is_active = true
      WHERE o.is_active = true AND o.status <> 'Cancelled'`,
  );

  let rowsWritten = 0;
  for (const ord of ordRes.rows) {
    const input = await buildOrderCapitalInput(runner, ord.id);
    if (!input) continue;
    const calc = computeOrderCapitalBlocked(input, capEnd, ratePct);
    for (const d of calc.daily) {
      if (!targetDates.includes(d.date)) continue;
      await runner.query(
        `INSERT INTO capital_daily (
           order_id, snap_date, rm_paise, conv_paise, despatched_paise,
           blocked_paise, fg_waiting_paise, wip_paise, idle_rm_paise, advance_paise,
           created_by, updated_by
         )
         VALUES ($1, $2::date, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
         ON CONFLICT (order_id, snap_date) WHERE is_active = true
         DO UPDATE SET
           rm_paise = EXCLUDED.rm_paise,
           conv_paise = EXCLUDED.conv_paise,
           despatched_paise = EXCLUDED.despatched_paise,
           blocked_paise = EXCLUDED.blocked_paise,
           fg_waiting_paise = EXCLUDED.fg_waiting_paise,
           wip_paise = EXCLUDED.wip_paise,
           idle_rm_paise = EXCLUDED.idle_rm_paise,
           advance_paise = EXCLUDED.advance_paise,
           updated_at = now(),
           updated_by = $11`,
        [
          ord.id,
          d.date,
          d.rm_paise,
          d.conv_paise,
          d.despatched_paise,
          d.blocked_paise,
          d.fg_waiting_paise,
          d.wip_paise,
          d.idle_rm_paise,
          d.advance_paise,
          userId || null,
        ],
      );
      rowsWritten += 1;
    }
  }

  return { dates: targetDates.length, rows_written: rowsWritten };
}

export async function computeAndPersistCapitalDailyRange(
  fromDate: string,
  toDate: string,
  userId?: string | null,
  includeToday = false,
): Promise<{ dates: number; rows_written: number }> {
  return withTransaction((client) =>
    computeAndPersistCapitalDailyRangeWithRunner(client, fromDate, toDate, userId, includeToday),
  );
}

export async function runDailyCapitalSnapshotJob(): Promise<{ dates: number; rows_written: number }> {
  const yesterday = new Date(Date.now() - 86_400_000);
  const yStr = toIstDateOnly(yesterday);
  return computeAndPersistCapitalDailyRange(yStr, yStr, null, false);
}

/**
 * Helper to fetch company-wide daily capital rows across [from, to].
 * Reads `capital_daily` for past dates when present, falls back to live calculation
 * for any past day missing snapshots, and ALWAYS computes `today` live per Section 13.3.
 */
async function loadPortfolioDailyCapitalRows(
  from: string,
  to: string,
  filters?: { divisionId?: string; customerId?: string; family?: string },
): Promise<{
  dailyOrderRows: Array<{
    date: string;
    order_id: string;
    order_no: string;
    customer_name: string;
    division_name: string;
    product_family: string;
    confirmed_at: string | null;
    first_issue_date: string | null;
    end_date: string | null;
    days_blocked: number;
    blocked_paise: number;
    advance_paise: number;
    net_paise: number;
    idle_rm_paise: number;
  }>;
  idleTodayTotalPaise: number;
}> {
  const today = toIstDateOnly(new Date());
  const ratePct = await getNumberSetting({ query }, 'capital_cost_rate_pct', 12);

  const ordRes = await query<{
    id: string;
    order_no: string;
    status: string;
    confirmed_at: Date | null;
    customer_name: string;
    division_name: string | null;
    product_family: string | null;
  }>(
    `SELECT DISTINCT o.id, o.order_no, o.status, o.confirmed_at, c.name AS customer_name,
            d.name AS division_name,
            (SELECT i.product_family FROM order_lines ol2 JOIN items i ON i.id = ol2.item_id
              WHERE ol2.order_id = o.id AND ol2.is_active = true ORDER BY ol2.line_no LIMIT 1) AS product_family
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       LEFT JOIN divisions d ON d.id = o.division_id
       JOIN order_lines ol ON ol.order_id = o.id AND ol.is_active = true
       JOIN jobs j ON j.order_line_id = ol.id AND j.is_active = true
       JOIN material_issues mi ON mi.job_id = j.id AND mi.is_active = true
      WHERE o.is_active = true AND o.status <> 'Cancelled'
        AND ($1 = '' OR o.division_id::text = $1)
        AND ($2 = '' OR o.customer_id::text = $2)
        AND ($3 = '' OR EXISTS (
          SELECT 1 FROM order_lines olf JOIN items itf ON itf.id = olf.item_id
           WHERE olf.order_id = o.id AND olf.is_active = true AND COALESCE(itf.product_family, '') = $3
        ))`,
    [filters?.divisionId || '', filters?.customerId || '', filters?.family || ''],
  );

  // Load any precomputed snapshots for [from, to]
  const snapRes = await query<{
    order_id: string;
    snap_date: Date | string;
    blocked_paise: string;
    advance_paise: string;
    idle_rm_paise: string;
  }>(
    `SELECT order_id, snap_date, blocked_paise, advance_paise, idle_rm_paise
       FROM capital_daily
      WHERE is_active = true AND snap_date >= $1::date AND snap_date <= $2::date AND snap_date < $3::date`,
    [from, to, today],
  );
  const snapMap = new Map<string, { blocked_paise: number; advance_paise: number; idle_rm_paise: number }>();
  for (const s of snapRes.rows) {
    snapMap.set(`${s.order_id}|${asDateStr(s.snap_date)}`, {
      blocked_paise: Number(s.blocked_paise || 0),
      advance_paise: Number(s.advance_paise || 0),
      idle_rm_paise: Number(s.idle_rm_paise || 0),
    });
  }

  const dailyOrderRows: Array<{
    date: string;
    order_id: string;
    order_no: string;
    customer_name: string;
    division_name: string;
    product_family: string;
    confirmed_at: string | null;
    first_issue_date: string | null;
    end_date: string | null;
    days_blocked: number;
    blocked_paise: number;
    advance_paise: number;
    net_paise: number;
    idle_rm_paise: number;
  }> = [];

  let idleTodayTotalPaise = 0;

  for (const ord of ordRes.rows) {
    const input = await buildOrderCapitalInput({ query }, ord.id);
    if (!input) continue;
    const calc = computeOrderCapitalBlocked(input, today, ratePct);
    idleTodayTotalPaise += calc.summary.idle_rm_today_paise;

    for (const d of calc.daily) {
      if (d.date < from || d.date > to) continue;
      // Use persisted snapshot for past days if present (Section 13.3: today always live)
      const snap = d.date < today ? snapMap.get(`${ord.id}|${d.date}`) : undefined;
      const blocked = snap ? snap.blocked_paise : d.blocked_paise;
      const adv = snap ? snap.advance_paise : d.advance_paise;
      const idleRm = snap ? snap.idle_rm_paise : d.idle_rm_paise;
      dailyOrderRows.push({
        date: d.date,
        order_id: ord.id,
        order_no: ord.order_no,
        customer_name: ord.customer_name,
        division_name: ord.division_name || 'Unassigned',
        product_family: ord.product_family || 'Other',
        confirmed_at: input.confirmed_at,
        first_issue_date: calc.first_issue_date,
        end_date: calc.end_date,
        days_blocked: calc.summary.days_blocked,
        blocked_paise: blocked,
        advance_paise: adv,
        net_paise: Math.max(0, blocked - adv),
        idle_rm_paise: idleRm,
      });
    }
  }

  return { dailyOrderRows, idleTodayTotalPaise };
}

// ============================================================
// 4. Dashboard & Metrics (Sections 13.1–13.6, 26.9, F.12)
// ============================================================

export async function getDashboardSummary(params: {
  period?: string;
  canViewCapital: boolean;
  userRole: string;
}): Promise<DashboardResponse> {
  const settings = await loadSettingsMap({ query });
  const fyMonth = Number(settings.fiscal_year_start_month || 4);
  const capitalRate = Number(settings.capital_cost_rate_pct || 12);
  const otifTol = Number(settings.otif_tolerance_days || 0);
  const now = new Date();
  const today = toIstDateOnly(now);
  const resolved = resolveMetricPeriod(params.period, now, fyMonth);

  const scenarioId = await getLiveScenarioId({ query });
  const plantCheck = await query<{ machines: number; orders: number }>(
    `SELECT (SELECT COUNT(*)::int FROM machines WHERE is_active = true) AS machines,
            (SELECT COUNT(*)::int FROM orders WHERE is_active = true) AS orders`,
  );
  const isEmptyPlant = (plantCheck.rows[0]?.machines || 0) === 0 && (plantCheck.rows[0]?.orders || 0) === 0;

  // Open orders & late/at-risk orders
  const ordRes = await query<{
    id: string;
    order_no: string;
    status: string;
    customer_name: string;
    first_due_date: Date | string | null;
    predicted_finish: Date | null;
    bom_pending: boolean;
    route_pending: boolean;
    short_mat: boolean;
    short_ops: boolean;
  }>(
    `SELECT o.id, o.order_no, o.status, c.name AS customer_name,
            (SELECT MIN(ol.due_date) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS first_due_date,
            (SELECT MAX(os.planned_end)
               FROM operations op
               JOIN batches b ON b.id = op.batch_id
               JOIN jobs j ON j.id = b.job_id
               JOIN order_lines ol ON ol.id = j.order_line_id
               JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
              WHERE ol.order_id = o.id AND op.is_active = true AND op.status <> 'Cancelled') AS predicted_finish,
            EXISTS (SELECT 1 FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true AND ol.bom_pending = true) AS bom_pending,
            EXISTS (SELECT 1 FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true AND ol.route_pending = true) AS route_pending,
            EXISTS (
              SELECT 1 FROM material_requirements mr
              JOIN jobs j ON j.id = mr.job_id
              JOIN order_lines ol ON ol.id = j.order_line_id
             WHERE ol.order_id = o.id AND mr.is_active = true AND mr.status = 'Short'
            ) AS short_mat,
            EXISTS (
              SELECT 1 FROM operations op
              JOIN batches b ON b.id = op.batch_id
              JOIN jobs j ON j.id = b.job_id
              JOIN order_lines ol ON ol.id = j.order_line_id
             WHERE ol.order_id = o.id AND op.is_active = true AND op.status IN ('Scheduled','Ready')
               AND (SELECT COUNT(*) FROM assignments a WHERE a.operation_id = op.id AND a.scenario_id = $1 AND a.is_active = true) < op.operators_needed
            ) AS short_ops
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
      WHERE o.is_active = true AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')
      ORDER BY first_due_date ASC NULLS LAST`,
    [scenarioId],
  );

  let lateCount = 0;
  let atRiskCount = 0;
  const lateListRaw: Array<{ order_no: string; customer_name: string; due_date: string; predicted_finish: string | null; reason: string; health: string; sortDays: number }> = [];

  for (const o of ordRes.rows) {
    const dueStr = o.first_due_date ? asDateStr(o.first_due_date) : today;
    const predStr = o.predicted_finish ? toIstDateOnly(o.predicted_finish) : null;
    const isLate = Boolean(predStr && predStr > dueStr) || dueStr < today;
    const daysToDue = Math.round((Date.parse(`${dueStr}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000);
    const isRisk = !isLate && (o.short_mat || o.short_ops || o.bom_pending || o.route_pending || daysToDue <= 2);
    const health = isLate ? 'Late' : isRisk ? 'At risk' : 'On track';
    if (isLate) lateCount += 1;
    else if (isRisk) atRiskCount += 1;

    if (isLate || isRisk) {
      const reason = o.short_mat
        ? 'Material short'
        : o.short_ops
          ? 'Operators short'
          : o.route_pending
            ? 'Route pending'
            : o.bom_pending
              ? 'BOM pending'
              : isLate
                ? 'Predicted after due date'
                : 'Low buffer';
      lateListRaw.push({
        order_no: o.order_no,
        customer_name: o.customer_name,
        due_date: dueStr,
        predicted_finish: o.predicted_finish ? new Date(o.predicted_finish).toISOString() : null,
        reason,
        health,
        sortDays: daysToDue,
      });
    }
  }
  lateListRaw.sort((a, b) => a.sortDays - b.sortDays);

  // Material short open jobs
  const matShortRes = await query<{ cnt: number }>(
    `SELECT COUNT(DISTINCT mr.job_id)::int AS cnt
       FROM material_requirements mr
       JOIN jobs j ON j.id = mr.job_id AND j.is_active = true
       JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
       JOIN orders o ON o.id = ol.order_id AND o.is_active = true
      WHERE mr.is_active = true AND mr.status = 'Short' AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')`,
  );

  // Next 7 days machine load across Available machines
  const winStartMs = Date.parse(`${today}T00:00:00+05:30`);
  const winEndMs = winStartMs + 7 * 86_400_000;
  const { calendars, machinesRaw } = await buildMachineCalendarMap({ query }, today, 7);
  const availMachines = machinesRaw.filter((m) => m.status === 'Available');
  const bookedRes = await query<{ machine_id: string; booked_min: number }>(
    `SELECT machine_id,
            COALESCE(SUM(GREATEST(0, EXTRACT(EPOCH FROM (LEAST(planned_end, $3::timestamptz) - GREATEST(planned_start, $2::timestamptz))) / 60)), 0)::int AS booked_min
       FROM operation_schedules
      WHERE scenario_id = $1 AND is_active = true AND machine_id IS NOT NULL
        AND planned_end > $2::timestamptz AND planned_start < $3::timestamptz
      GROUP BY machine_id`,
    [scenarioId, new Date(winStartMs).toISOString(), new Date(winEndMs).toISOString()],
  );
  const bookedMap = new Map(bookedRes.rows.map((r) => [r.machine_id, Number(r.booked_min || 0)]));

  let totalAvailMin7 = 0;
  let totalBookedMin7 = 0;
  const machineLoad = availMachines.map((m) => {
    const cal = calendars.get(m.id);
    const av = cal ? Math.max(0, cal.workingMinutes(0, 7 * 1440)) : 0;
    const bk = bookedMap.get(m.id) || 0;
    totalAvailMin7 += av;
    totalBookedMin7 += bk;
    return {
      machine_id: m.id,
      code: m.code,
      name: m.name,
      load_pct: av > 0 ? Math.round((bk / av) * 100) : 0,
    };
  });
  const machineLoad7dPct = totalAvailMin7 > 0 ? Math.round((totalBookedMin7 / totalAvailMin7) * 100) : 0;

  // Starred period tiles: Avg OTD, Avg Capital Blocked (RBAC guarded!), OTD%
  const otdOrders = await loadDespatchedOrdersForOtd(resolved.from, resolved.to);
  const otdAgg = aggregateOtdMetrics(otdOrders);

  let avgCapitalBlockedPaise: number | null = null;
  if (params.canViewCapital) {
    const { dailyOrderRows } = await loadPortfolioDailyCapitalRows(resolved.from, resolved.to);
    const port = computePortfolioCapitalBlocked(dailyOrderRows, resolved.from, resolved.to, capitalRate);
    avgCapitalBlockedPaise = port.avg_blocked_paise;
  }

  const dueBatches = await loadDeliveryBatchesForPeriod(resolved.from, resolved.to);
  const otdStats = computeOnTimeDelivery(dueBatches, today, otifTol);

  // Top 10 shortages widget
  const shortagesRes = await query<{
    requirement_id: string;
    rm_item_id: string;
    item_code: string;
    item_name: string;
    uom: string;
    needed_by: Date | null;
    required_qty: string;
    allocated_qty: string;
    issued_qty: string;
    status: string;
    order_no: string;
    batch_no: number;
    batch_code: string;
    step_code: string;
    customer_name: string;
    due_date: Date | string;
  }>(
    `SELECT mr.id AS requirement_id, mr.rm_item_id, i.code AS item_code, i.name AS item_name, i.uom,
            mr.needed_by, mr.required_qty, mr.allocated_qty, mr.issued_qty, mr.status,
            o.order_no, b.batch_no, b.batch_code, mr.step_code, c.name AS customer_name, b.due_date
       FROM material_requirements mr
       JOIN items i ON i.id = mr.rm_item_id
       JOIN batches b ON b.id = mr.batch_id
       JOIN jobs j ON j.id = mr.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       JOIN customers c ON c.id = o.customer_id
      WHERE mr.is_active = true AND mr.status = 'Short' AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')
      ORDER BY mr.needed_by ASC NULLS LAST
      LIMIT 10`,
  );

  // Despatch due next 7 days
  const despatchDue = (await getDueForDespatchList(7)).slice(0, 10);

  // People summary
  const leaveRes = await query<{ cnt: number }>(
    `SELECT COUNT(DISTINCT employee_id)::int AS cnt FROM leaves WHERE is_active = true AND from_date <= $1::date AND to_date >= $1::date`,
    [today],
  );
  const shortOps3d = await query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt
       FROM operations op
       JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
      WHERE op.is_active = true AND op.status IN ('Scheduled','Ready')
        AND os.planned_start >= $2::timestamptz AND os.planned_start < $3::timestamptz
        AND (SELECT COUNT(*) FROM assignments a WHERE a.operation_id = op.id AND a.scenario_id = $1 AND a.is_active = true) < op.operators_needed`,
    [scenarioId, new Date(winStartMs).toISOString(), new Date(winStartMs + 3 * 86_400_000).toISOString()],
  );

  // Latest 10 unresolved alerts
  const alertsRes = await query<{
    id: string;
    alert_type: string;
    severity: 'Info' | 'Warning' | 'Critical';
    order_id: string | null;
    order_no: string | null;
    job_id: string | null;
    machine_id: string | null;
    machine_code: string | null;
    item_id: string | null;
    batch_id: string | null;
    operation_id: string | null;
    message: string;
    raised_at: Date;
    acknowledged_by: string | null;
    acknowledged_at: Date | null;
    resolved_at: Date | null;
  }>(
    `SELECT a.id, a.alert_type, a.severity, a.order_id, o.order_no, a.job_id,
            a.machine_id, m.code AS machine_code, a.item_id, a.batch_id, a.operation_id,
            a.message, a.raised_at, a.acknowledged_by, a.acknowledged_at, a.resolved_at
       FROM alerts a
       LEFT JOIN orders o ON o.id = a.order_id
       LEFT JOIN machines m ON m.id = a.machine_id
      WHERE a.is_active = true AND a.resolved_at IS NULL
      ORDER BY a.raised_at DESC
      LIMIT 10`,
  );

  return {
    period: resolved.period,
    from: resolved.from,
    to: resolved.to,
    is_empty_plant: isEmptyPlant,
    tiles: {
      open_orders: ordRes.rows.length,
      late_orders: lateCount,
      at_risk_orders: atRiskCount,
      material_short_jobs: matShortRes.rows[0]?.cnt || 0,
      machine_load_7d_pct: machineLoad7dPct,
      avg_otd_days: otdAgg.avg_otd_days,
      avg_capital_blocked_paise: avgCapitalBlockedPaise,
      on_time_pct: otdStats.on_time_pct,
    },
    late_list: lateListRaw.slice(0, 10).map(({ sortDays: _sd, ...rest }) => rest),
    machine_load: machineLoad,
    shortages: shortagesRes.rows.map((r) => {
      const sq = Math.max(0, round3(Number(r.required_qty) - Number(r.issued_qty) - Number(r.allocated_qty || 0)));
      return {
        requirement_id: r.requirement_id,
        item_id: r.rm_item_id,
        item_code: r.item_code,
        item_name: r.item_name,
        uom: r.uom,
        needed_by: r.needed_by ? new Date(r.needed_by).toISOString() : null,
        short_qty: sq,
        required_qty: Number(r.required_qty),
        status: r.status,
        order_no: r.order_no,
        batch_no: r.batch_no,
        batch_code: r.batch_code,
        step_code: r.step_code,
        step_name: r.step_code,
        customer_name: r.customer_name,
        due_date: asDateStr(r.due_date),
        expected_receipt: null,
        covered_by_open_pr: null,
        message: ALERT_MESSAGES.A03Stage(r.order_no, r.batch_no, r.step_code, sq, r.uom, r.needed_by ? formatIstDateTimeShort(r.needed_by) : 'ASAP'),
      };
    }),
    despatch_due: despatchDue,
    people: {
      on_leave_today: leaveRes.rows[0]?.cnt || 0,
      operations_without_operators_3d: shortOps3d.rows[0]?.cnt || 0,
    },
    alerts: alertsRes.rows.map((a) => ({
      ...a,
      raised_at: new Date(a.raised_at).toISOString(),
      acknowledged_at: a.acknowledged_at ? new Date(a.acknowledged_at).toISOString() : null,
      resolved_at: null,
      link_path: a.order_no ? `/orders/${encodeURIComponent(a.order_no)}` : a.machine_code ? `/machines/${encodeURIComponent(a.machine_code)}` : '/constraint',
    })),
  };
}

interface MetricFilterParams {
  period?: string;
  from?: string;
  to?: string;
  division?: string;
  customer?: string;
  family?: string;
  group?: string;
  compare?: boolean;
}

async function resolveFilterWindow(filters: MetricFilterParams) {
  const settings = await loadSettingsMap({ query });
  const fyMonth = Number(settings.fiscal_year_start_month || 4);
  return {
    settings,
    win: resolveMetricPeriod(filters.period || (filters.from && filters.to ? 'custom' : '30d'), new Date(), fyMonth, filters.from, filters.to),
  };
}

async function loadDespatchedOrdersForOtd(
  from: string,
  to: string,
  filters?: MetricFilterParams,
) {
  const r = await query<{
    order_id: string;
    order_no: string;
    customer_id: string;
    customer_name: string;
    division_id: string;
    division_name: string;
    confirmed_at: Date | null;
    released_at: Date | null;
    first_start: Date | null;
    last_op_end: Date | null;
    first_despatch: Date | string | null;
    last_despatch: Date | string | null;
    earliest_due: Date | string | null;
    latest_due: Date | string | null;
    order_value_paise: string | null;
  }>(
    `SELECT o.id AS order_id, o.order_no, c.id AS customer_id, c.name AS customer_name,
            o.division_id, COALESCE(dv.name, 'Unassigned') AS division_name,
            o.confirmed_at,
            (SELECT MIN(j.released_at) FROM jobs j JOIN order_lines ol ON ol.id = j.order_line_id WHERE ol.order_id = o.id AND j.is_active = true) AS released_at,
            (SELECT MIN(op.actual_start) FROM operations op JOIN batches b ON b.id = op.batch_id JOIN jobs j ON j.id = b.job_id JOIN order_lines ol ON ol.id = j.order_line_id
              WHERE ol.order_id = o.id AND op.is_active = true AND op.status <> 'Cancelled') AS first_start,
            (SELECT MAX(op.actual_end) FROM operations op JOIN batches b ON b.id = op.batch_id JOIN jobs j ON j.id = b.job_id JOIN order_lines ol ON ol.id = j.order_line_id
              WHERE ol.order_id = o.id AND op.is_active = true AND op.status <> 'Cancelled') AS last_op_end,
            (SELECT MIN(d.despatch_date) FROM despatches d WHERE d.order_id = o.id AND d.is_active = true) AS first_despatch,
            (SELECT MAX(d.despatch_date) FROM despatches d WHERE d.order_id = o.id AND d.is_active = true) AS last_despatch,
            (SELECT MIN(ol.due_date) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS earliest_due,
            (SELECT MAX(ol.due_date) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS latest_due,
            (SELECT CASE WHEN COUNT(*) = COUNT(ol.unit_price_paise) THEN SUM(ol.qty * ol.unit_price_paise)::bigint ELSE NULL END
               FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true)::text AS order_value_paise
       FROM orders o
       JOIN customers c ON c.id = o.customer_id
       LEFT JOIN divisions dv ON dv.id = o.division_id
      WHERE o.is_active = true AND o.status IN ('Despatched', 'Closed')
        AND ($1 = '' OR o.division_id::text = $1)
        AND ($2 = '' OR o.customer_id::text = $2)
        AND ($3 = '' OR EXISTS (
          SELECT 1 FROM order_lines olf JOIN items it ON it.id = olf.item_id
           WHERE olf.order_id = o.id AND olf.is_active = true AND COALESCE(it.product_family, '') = $3
        ))`,
    [filters?.division || '', filters?.customer || '', filters?.family || ''],
  );

  const out: Array<{
    order_no: string;
    customer: { id: string; name: string };
    division: { id: string; name: string };
    confirmed: string;
    released: string | null;
    first_start: string | null;
    last_op_end: string | null;
    last_despatch: string;
    s1: number | null;
    s2: number | null;
    s3: number | null;
    s4: number | null;
    otd_days: number;
    target_days: number | null;
    delay_days: number;
    first_batch_otd: number | null;
    last_batch_otd: number;
    value_paise: number | null;
  }> = [];

  for (const row of r.rows) {
    const lastD = row.last_despatch ? asDateStr(row.last_despatch) : '';
    const conf = row.confirmed_at ? toIstDateOnly(row.confirmed_at) : '';
    if (!lastD || !conf || lastD < from || lastD > to) continue;

    const calc = computeOrderOtd({
      order_no: row.order_no,
      confirmed_at: conf,
      released_at: row.released_at ? toIstDateOnly(row.released_at) : null,
      first_start: row.first_start ? toIstDateOnly(row.first_start) : null,
      last_op_end: row.last_op_end ? toIstDateOnly(row.last_op_end) : null,
      first_despatch: row.first_despatch ? asDateStr(row.first_despatch) : null,
      last_despatch: lastD,
      earliest_due_date: row.earliest_due ? asDateStr(row.earliest_due) : null,
      latest_due_date: row.latest_due ? asDateStr(row.latest_due) : null,
      order_value_paise: row.order_value_paise ? Number(row.order_value_paise) : null,
    });
    if (!calc) continue;
    out.push({
      order_no: row.order_no,
      customer: { id: row.customer_id, name: row.customer_name },
      division: { id: row.division_id, name: row.division_name },
      confirmed: conf,
      released: row.released_at ? toIstDateOnly(row.released_at) : null,
      first_start: row.first_start ? toIstDateOnly(row.first_start) : null,
      last_op_end: row.last_op_end ? toIstDateOnly(row.last_op_end) : null,
      last_despatch: lastD,
      ...calc,
      value_paise: row.order_value_paise ? Number(row.order_value_paise) : null,
    });
  }
  return out;
}

async function loadDeliveryBatchesForPeriod(from: string, to: string, filters?: MetricFilterParams) {
  const r = await query<{
    batch_id: string;
    batch_code: string;
    order_no: string;
    item_code: string;
    item_name: string;
    due_date: Date | string;
    qty: string;
    status: string;
    despatched_qty: string;
    last_despatch_date: Date | string | null;
    order_id: string;
  }>(
    `SELECT b.id AS batch_id, b.batch_code, o.order_no, i.code AS item_code, i.name AS item_name,
            b.due_date, b.qty, b.status, o.id AS order_id,
            COALESCE((
              SELECT SUM(dl.qty) FROM despatch_lines dl JOIN despatches d ON d.id = dl.despatch_id
               WHERE dl.batch_id = b.id AND dl.is_active = true AND d.is_active = true
            ), 0)::text AS despatched_qty,
            (SELECT MAX(d.despatch_date) FROM despatch_lines dl JOIN despatches d ON d.id = dl.despatch_id
              WHERE dl.batch_id = b.id AND dl.is_active = true AND d.is_active = true) AS last_despatch_date
       FROM batches b
       JOIN jobs j ON j.id = b.job_id AND j.is_active = true
       JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
       JOIN orders o ON o.id = ol.order_id AND o.is_active = true
       JOIN items i ON i.id = ol.item_id
      WHERE b.is_active = true AND b.status <> 'Cancelled' AND o.status NOT IN ('Cancelled', 'Draft')
        AND b.due_date >= $1::date AND b.due_date <= $2::date
        AND ($3 = '' OR o.division_id::text = $3)
        AND ($4 = '' OR o.customer_id::text = $4)
        AND ($5 = '' OR COALESCE(i.product_family, '') = $5)
      ORDER BY b.due_date ASC, o.order_no ASC`,
    [from, to, filters?.division || '', filters?.customer || '', filters?.family || ''],
  );
  return r.rows.map((x) => ({
    ...x,
    due_date: asDateStr(x.due_date),
    qty: Number(x.qty || 0),
    despatched_qty: Number(x.despatched_qty || 0),
    last_despatch_date: x.last_despatch_date ? asDateStr(x.last_despatch_date) : null,
  }));
}

export async function getMetricsLeadTime(filters: MetricFilterParams) {
  const { win } = await resolveFilterWindow(filters);
  const rows = await loadDespatchedOrdersForOtd(win.from, win.to, filters);
  const summary = aggregateOtdMetrics(rows);

  let previous: ReturnType<typeof aggregateOtdMetrics> | null = null;
  if (filters.compare) {
    const prevWin = shiftPreviousPeriod(win.from, win.to);
    const prevRows = await loadDespatchedOrdersForOtd(prevWin.from, prevWin.to, filters);
    previous = aggregateOtdMetrics(prevRows);
  }

  // Monthly trend
  const byMonth = new Map<string, number[]>();
  for (const r of rows) {
    const m = r.last_despatch.slice(0, 7);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m)!.push(r.otd_days);
  }
  const monthly_trend = Array.from(byMonth.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, vals]) => ({
      month,
      avg_otd_days: Math.round((vals.reduce((s, v) => s + v, 0) / vals.length) * 10) / 10,
    }));

  // Stage avg by Division
  const divMap = new Map<string, { division: { id: string; name: string }; s1: number[]; s2: number[]; s3: number[]; s4: number[] }>();
  for (const r of rows) {
    const cur = divMap.get(r.division.id) || { division: r.division, s1: [], s2: [], s3: [], s4: [] };
    if (r.s1 !== null) cur.s1.push(r.s1);
    if (r.s2 !== null) cur.s2.push(r.s2);
    if (r.s3 !== null) cur.s3.push(r.s3);
    if (r.s4 !== null) cur.s4.push(r.s4);
    divMap.set(r.division.id, cur);
  }
  const avgOr0 = (arr: number[]) => (arr.length > 0 ? Math.round((arr.reduce((s, v) => s + v, 0) / arr.length) * 10) / 10 : 0);
  const stage_avg_by_division = Array.from(divMap.values()).map((d) => ({
    division: d.division,
    s1: avgOr0(d.s1),
    s2: avgOr0(d.s2),
    s3: avgOr0(d.s3),
    s4: avgOr0(d.s4),
  }));

  // Open order ageing (13.2)
  const openRes = await query<{ confirmed_at: Date | null }>(
    `SELECT o.confirmed_at FROM orders o
      WHERE o.is_active = true AND o.status NOT IN ('Draft', 'Cancelled', 'Despatched', 'Closed') AND o.confirmed_at IS NOT NULL`,
  );
  const today = toIstDateOnly(new Date());
  const ageing = computeOpenOrderAgeing(
    openRes.rows.map((x) => ({ confirmed_at: x.confirmed_at ? toIstDateOnly(x.confirmed_at) : null })),
    today,
  ).map((b) => ({ bucket: b.bucket, open_orders: b.open_orders }));

  // Batch sub-tab
  const batchRes = await query<{
    batch_code: string;
    order_no: string;
    confirmed_at: Date | null;
    due_date: Date | string;
    last_despatch: Date | string | null;
  }>(
    `SELECT b.batch_code, o.order_no, o.confirmed_at, b.due_date,
            (SELECT MAX(d.despatch_date) FROM despatch_lines dl JOIN despatches d ON d.id = dl.despatch_id
              WHERE dl.batch_id = b.id AND dl.is_active = true AND d.is_active = true) AS last_despatch
       FROM batches b
       JOIN jobs j ON j.id = b.job_id AND j.is_active = true
       JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
       JOIN orders o ON o.id = ol.order_id AND o.is_active = true
      WHERE b.is_active = true AND b.status = 'Despatched' AND o.confirmed_at IS NOT NULL`,
  );
  const batches = batchRes.rows
    .map((b) => {
      const ld = b.last_despatch ? asDateStr(b.last_despatch) : null;
      const cf = b.confirmed_at ? toIstDateOnly(b.confirmed_at) : null;
      if (!ld || !cf || ld < win.from || ld > win.to) return null;
      const otdDays = Math.max(0, Math.round((Date.parse(`${ld}T00:00:00Z`) - Date.parse(`${cf}T00:00:00Z`)) / 86_400_000));
      return {
        batch_code: b.batch_code,
        order_no: b.order_no,
        due_date: asDateStr(b.due_date),
        despatched: ld,
        otd_days: otdDays,
      };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);

  return {
    range: { from: win.from, to: win.to, period: win.period },
    summary: { ...summary, previous },
    orders: { items: rows, total: rows.length },
    monthly_trend,
    stage_avg_by_division,
    ageing,
    batches: { items: batches, total: batches.length },
  };
}

export async function getMetricsCapital(filters: MetricFilterParams) {
  const { settings, win } = await resolveFilterWindow(filters);
  const ratePct = Number(settings.capital_cost_rate_pct || 12);
  const today = toIstDateOnly(new Date());

  const { dailyOrderRows, idleTodayTotalPaise } = await loadPortfolioDailyCapitalRows(win.from, win.to, {
    divisionId: filters.division,
    customerId: filters.customer,
    family: filters.family,
  });

  const port = computePortfolioCapitalBlocked(dailyOrderRows, win.from, win.to, ratePct);

  let previousSummary: ReturnType<typeof computePortfolioCapitalBlocked> | null = null;
  if (filters.compare) {
    const prevWin = shiftPreviousPeriod(win.from, win.to);
    const prevData = await loadPortfolioDailyCapitalRows(prevWin.from, prevWin.to, {
      divisionId: filters.division,
      customerId: filters.customer,
      family: filters.family,
    });
    previousSummary = computePortfolioCapitalBlocked(prevData.dailyOrderRows, prevWin.from, prevWin.to, ratePct);
  }

  const buildSplit = (keyFn: (r: (typeof dailyOrderRows)[number]) => string) => {
    const byKey = new Map<string, typeof dailyOrderRows>();
    for (const r of dailyOrderRows) {
      const k = keyFn(r);
      if (!byKey.has(k)) byKey.set(k, []);
      byKey.get(k)!.push(r);
    }
    const grandTotalDays = Math.max(1, port.total_capital_days_paise);
    return Array.from(byKey.entries()).map(([name, groupRows]) => {
      const sub = computePortfolioCapitalBlocked(groupRows, win.from, win.to, ratePct);
      const first = groupRows[0];
      const latestRow = groupRows.reduce((a, b) => (a.date >= b.date ? a : b));
      return {
        name,
        order_no: first.order_no,
        customer_name: first.customer_name,
        first_issue_date: first.first_issue_date || win.from,
        end_date: first.end_date || today,
        days_blocked: first.days_blocked,
        avg_blocked_paise: sub.avg_blocked_paise,
        peak_paise: sub.peak_paise,
        capital_days: sub.total_capital_days_paise,
        cost_of_capital_paise: sub.cost_of_capital_paise,
        share_pct: port.total_capital_days_paise > 0 ? Math.round((sub.total_capital_days_paise / grandTotalDays) * 1000) / 10 : 0,
        idle_rm_paise: latestRow.idle_rm_paise,
      };
    });
  };

  const by_division = buildSplit((r) => r.division_name);
  const by_customer = buildSplit((r) => r.customer_name);
  const by_family = buildSplit((r) => r.product_family);
  const by_order = buildSplit((r) => r.order_no);

  // Blocked capital today by open order age bucket
  const openOrdersLatest = new Map<string, { confirmed_at: string | null; blocked_paise: number }>();
  for (const r of dailyOrderRows) {
    if (r.date === today || !r.end_date || r.end_date >= today) {
      const prev = openOrdersLatest.get(r.order_id);
      if (!prev || r.date === today) {
        openOrdersLatest.set(r.order_id, { confirmed_at: r.confirmed_at, blocked_paise: r.blocked_paise });
      }
    }
  }
  const ageing = computeOpenOrderAgeing(Array.from(openOrdersLatest.values()), today).map((b) => ({
    bucket: b.bucket,
    orders: b.open_orders,
    blocked_paise: b.blocked_paise,
  }));

  return {
    range: { from: win.from, to: win.to, period: win.period },
    series: {
      summary: {
        avg_blocked_paise: port.avg_blocked_paise,
        peak_paise: port.peak_paise,
        peak_date: port.peak_date,
        capital_days: port.total_capital_days_paise,
        cost_of_capital_paise: port.cost_of_capital_paise,
        days_blocked: port.days,
        previous: previousSummary
          ? {
              avg_blocked_paise: previousSummary.avg_blocked_paise,
              peak_paise: previousSummary.peak_paise,
              capital_days: previousSummary.total_capital_days_paise,
              cost_of_capital_paise: previousSummary.cost_of_capital_paise,
            }
          : null,
      },
      daily: port.daily_totals,
    },
    idle_issued_material_paise: idleTodayTotalPaise,
    by_division,
    by_customer,
    by_family,
    by_order,
    ageing,
  };
}

export async function getMetricsDelivery(filters: MetricFilterParams) {
  const { settings, win } = await resolveFilterWindow(filters);
  const tol = Number(settings.otif_tolerance_days || 0);
  const today = toIstDateOnly(new Date());

  const batches = await loadDeliveryBatchesForPeriod(win.from, win.to, filters);
  const calc = computeOnTimeDelivery(batches, today, tol);

  let previous: { on_time_pct: number | null; late_batches: number; avg_delay_days: number | null } | null = null;
  if (filters.compare) {
    const prevWin = shiftPreviousPeriod(win.from, win.to);
    const prevBatches = await loadDeliveryBatchesForPeriod(prevWin.from, prevWin.to, filters);
    const p = computeOnTimeDelivery(prevBatches, today, tol);
    previous = { on_time_pct: p.on_time_pct, late_batches: p.late_batches, avg_delay_days: p.avg_delay_days };
  }

  // Classify main reason from Alert history (13.6)
  const itemByBatch = new Map(batches.map((b) => [b.batch_id, b]));
  const late = [];
  for (const l of calc.late_details) {
    const meta = itemByBatch.get(l.batch_id);
    const alRes = await query<{ alert_type: string }>(
      `SELECT alert_type FROM alerts
        WHERE is_active = true AND (batch_id = $1 OR order_id = $2)
        ORDER BY CASE WHEN severity = 'Critical' THEN 0 ELSE 1 END, raised_at DESC
        LIMIT 1`,
      [l.batch_id, meta?.order_id || null],
    );
    const code = alRes.rows[0]?.alert_type || '';
    const reason =
      code === 'A03' || code === 'A12'
        ? 'Material'
        : code === 'A05' || code === 'A15' || code === 'A16'
          ? 'Machine'
          : code === 'A04'
            ? 'Operators'
            : code === 'A08' || code === 'A09'
              ? 'Priority change'
              : 'Other';
    late.push({
      order_no: l.order_no,
      batch_code: l.batch_code,
      item: { code: meta?.item_code || '', name: meta?.item_name || '' },
      due: l.due_date,
      despatched: l.despatched_date,
      delay_days: l.delay_days,
      reason,
    });
  }

  const byMonth = new Map<string, typeof batches>();
  for (const b of batches) {
    const m = b.due_date.slice(0, 7);
    if (!byMonth.has(m)) byMonth.set(m, []);
    byMonth.get(m)!.push(b);
  }
  const monthly = Array.from(byMonth.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([month, arr]) => ({
      month,
      on_time_pct: computeOnTimeDelivery(arr, today, tol).on_time_pct ?? 0,
    }));

  return {
    range: { from: win.from, to: win.to, period: win.period },
    on_time_pct: calc.on_time_pct,
    late_batches: calc.late_batches,
    avg_delay_days: calc.avg_delay_days,
    total_due: calc.total_due,
    previous,
    late,
    monthly,
  };
}

export async function getMetricsMachines(filters: MetricFilterParams) {
  const { win } = await resolveFilterWindow(filters);
  const { calendars, machinesRaw } = await buildMachineCalendarMap({ query }, win.from, win.days);
  const scenarioId = await getLiveScenarioId({ query });
  const winStartIso = `${win.from}T00:00:00+05:30`;
  const winEndIso = `${win.to}T23:59:59.999+05:30`;

  const dtRes = await query<{ machine_id: string; reason: string; start_at: Date; end_at: Date }>(
    `SELECT machine_id, reason, start_at, end_at
       FROM machine_downtime
      WHERE is_active = true AND end_at >= $1::timestamptz AND start_at <= $2::timestamptz`,
    [winStartIso, winEndIso],
  );

  const opsRes = await query<{
    id: string;
    machine_id: string | null;
    status: string;
    planned_minutes: number;
    actual_minutes: number | null;
    actual_start: Date | null;
    actual_end: Date | null;
    qty_done: string;
    qty_scrap: string;
    due_date: Date | string;
    run_min_per_unit: string | null;
    setup_min: number | null;
  }>(
    `SELECT op.id, os.machine_id, op.status, op.planned_minutes, op.actual_minutes,
            op.actual_start, op.actual_end, op.qty_done, op.qty_scrap, b.due_date,
            jrs.run_min_per_unit, jrs.setup_min
       FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       LEFT JOIN job_routing_steps_snapshot jrs ON jrs.job_id = j.id AND UPPER(jrs.step_code) = UPPER(op.step_code) AND jrs.is_active = true
       JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
      WHERE op.is_active = true AND o.is_active = true AND op.status <> 'Cancelled'
        AND (
          (op.actual_start >= $2::timestamptz AND op.actual_start <= $3::timestamptz)
          OR (op.actual_end >= $2::timestamptz AND op.actual_end <= $3::timestamptz)
          OR (os.planned_start >= $2::timestamptz AND os.planned_start <= $3::timestamptz)
        )`,
    [scenarioId, winStartIso, winEndIso],
  );

  const rows = [];
  for (const m of machinesRaw) {
    if (filters.group && m.machine_group_id !== filters.group) continue;
    const cal = calendars.get(m.id);
    const availMin = cal ? Math.max(0, cal.workingMinutes(0, win.days * 1440)) : 0;
    const mDowns = dtRes.rows.filter((d) => d.machine_id === m.id);
    let dtTotalMin = 0;
    const dtByReason: Record<string, number> = {};
    for (const d of mDowns) {
      const a = Math.max(Date.parse(winStartIso), new Date(d.start_at).getTime());
      const b = Math.min(Date.parse(winEndIso), new Date(d.end_at).getTime());
      const mins = Math.max(0, Math.round((b - a) / 60_000));
      dtTotalMin += mins;
      dtByReason[d.reason] = Math.round(((dtByReason[d.reason] || 0) + mins / 60) * 10) / 10;
    }

    const mOps = opsRes.rows.filter((o) => o.machine_id === m.id);
    let stdMin = 0;
    let runMin = 0;
    let qtyDone = 0;
    let qtyScrap = 0;
    let lateOps = 0;

    for (const o of mOps) {
      if (o.status === 'Completed' || Number(o.qty_done || 0) > 0) {
        const qd = Number(o.qty_done || 0);
        const qs = Number(o.qty_scrap || 0);
        qtyDone += qd;
        qtyScrap += qs;
        const speed = Math.max(0.01, Number(m.speed_factor || 1));
        const runPerUnit = Number(o.run_min_per_unit || 0);
        const setup = Number(o.setup_min || 0);
        stdMin += runPerUnit > 0 ? (setup + runPerUnit * qd) / speed : Number(o.planned_minutes || 0);
        runMin += Number(o.actual_minutes || o.planned_minutes || 0);
      }
      if (o.actual_end && toIstDateOnly(o.actual_end) > asDateStr(o.due_date)) {
        lateOps += 1;
      }
    }

    const oee = computeMachineOee({
      scheduled_working_min: availMin,
      downtime_in_working_min: dtTotalMin,
      standard_min_completed: stdMin,
      run_min_actual: runMin,
      qty_done: qtyDone,
      qty_scrap: qtyScrap,
    });
    const utilPct = availMin > 0 ? Math.round((runMin / availMin) * 1000) / 10 : 0;
    const planOee = Number(m.oee_pct || 100);
    rows.push({
      machine: { id: m.id, code: m.code, name: m.name },
      utilisation_pct: utilPct,
      availability_pct: oee.availability_pct,
      performance_pct: oee.performance_pct,
      quality_pct: oee.quality_pct,
      oee_pct: oee.oee_pct,
      planning_oee_pct: planOee,
      oee_hint: getOeeHintIfDiffers(oee.oee_pct, planOee),
      downtime_h: Math.round((dtTotalMin / 60) * 10) / 10,
      downtime_by_reason: dtByReason,
      late_operations: lateOps,
    });
  }

  return { range: { from: win.from, to: win.to, period: win.period }, rows };
}

export async function getMetricsPeople(filters: MetricFilterParams) {
  const { win } = await resolveFilterWindow(filters);
  const scenarioId = await getLiveScenarioId({ query });
  const winStartIso = `${win.from}T00:00:00+05:30`;
  const winEndIso = `${win.to}T23:59:59.999+05:30`;

  const emps = await query<{ id: string; code: string; name: string; division_id: string | null }>(
    `SELECT id, code, name, division_id FROM employees WHERE is_active = true AND status = 'Active' ORDER BY name`,
  );

  const rows = [];
  for (const e of emps.rows) {
    if (filters.division && e.division_id !== filters.division) continue;
    const opRes = await query<{
      booked_min: string;
      done_ops: number;
      qty_done: string;
    }>(
      `SELECT COALESCE(SUM(EXTRACT(EPOCH FROM (LEAST(os.planned_end, $4::timestamptz) - GREATEST(os.planned_start, $3::timestamptz))) / 60), 0)::text AS booked_min,
              COUNT(*) FILTER (WHERE op.status = 'Completed')::int AS done_ops,
              COALESCE(SUM(op.qty_done), 0)::text AS qty_done
         FROM assignments a
         JOIN operations op ON op.id = a.operation_id AND op.is_active = true
         JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
        WHERE a.employee_id = $1 AND a.scenario_id = $2 AND a.is_active = true
          AND os.planned_end >= $3::timestamptz AND os.planned_start <= $4::timestamptz`,
      [e.id, scenarioId, winStartIso, winEndIso],
    );
    const bookedH = Math.round((Number(opRes.rows[0]?.booked_min || 0) / 60) * 10) / 10;
    const shiftAvailH = Math.max(8, win.days * 8);
    rows.push({
      employee: { id: e.id, code: e.code, name: e.name },
      booked_h: bookedH,
      utilisation_pct: shiftAvailH > 0 ? Math.round((bookedH / shiftAvailH) * 1000) / 10 : 0,
      operations_done: opRes.rows[0]?.done_ops || 0,
      qty_done: Number(opRes.rows[0]?.qty_done || 0),
    });
  }
  return { range: { from: win.from, to: win.to, period: win.period }, rows };
}

export async function getMetricsMaterials(filters: MetricFilterParams) {
  const { win } = await resolveFilterWindow(filters);
  const calc = await refreshTimePhasedMaterials({ query }, new Date(), false);
  const itemsRes = await query<{ id: string; code: string; name: string; uom: string }>(
    `SELECT id, code, name, uom FROM items WHERE is_active = true AND item_type IN ('RM', 'SFG') ORDER BY code`,
  );

  const rows = [];
  for (const it of itemsRes.rows) {
    const sum = calc.summaryByItem.get(it.id);
    const delayRes = await query<{ orders_delayed: number; short_days: number }>(
      `SELECT COUNT(DISTINCT ol.order_id)::int AS orders_delayed,
              COALESCE(SUM(GREATEST(1, ROUND(EXTRACT(EPOCH FROM (now() - mr.needed_by)) / 86400))), 0)::int AS short_days
         FROM material_requirements mr
         JOIN jobs j ON j.id = mr.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
        WHERE mr.rm_item_id = $1 AND mr.is_active = true AND mr.status = 'Short'
          AND mr.needed_by IS NOT NULL AND mr.needed_by <= now()`,
      [it.id],
    );
    const idleRes = await query<{ idle_paise: string }>(
      `SELECT COALESCE(SUM(mi.cost_paise), 0)::text AS idle_paise
         FROM material_issues mi
        WHERE mi.rm_item_id = $1 AND mi.is_active = true
          AND NOT EXISTS (
            SELECT 1 FROM operations op WHERE op.batch_id = mi.batch_id AND op.is_active = true AND op.actual_start IS NOT NULL
          )`,
      [it.id],
    );
    rows.push({
      item: { id: it.id, code: it.code, name: it.name, uom: it.uom },
      shortage_days: delayRes.rows[0]?.short_days || 0,
      orders_delayed: delayRes.rows[0]?.orders_delayed || 0,
      avg_days_of_cover: sum?.days_of_cover ?? null,
      idle_issued_paise: Math.max(0, Number(idleRes.rows[0]?.idle_paise || 0)),
    });
  }
  return { range: { from: win.from, to: win.to, period: win.period }, rows };
}

export async function getMetricsConstraint(filters: MetricFilterParams) {
  const { settings, win } = await resolveFilterWindow(filters);
  const capitalRate = Number(settings.capital_cost_rate_pct || 12);
  const constraintState = await computePlantConstraintState({ query });
  const cRes = constraintState.load.find((r) => r.resource_key === constraintState.constraint_resource_key);
  const constraintGroupId = cRes?.group_id || null;

  // Batches despatched in period -> Throughput T & T / constraint hour (26.9, T43)
  const bRes = await query<{
    batch_id: string;
    batch_code: string;
    batch_qty: string;
    despatched_qty: string;
    unit_price_paise: string | null;
    rm_cost_paise: string;
    constraint_minutes: number;
  }>(
    `SELECT b.id AS batch_id, b.batch_code, b.qty AS batch_qty, ol.unit_price_paise,
            COALESCE(SUM(dl.qty), 0)::text AS despatched_qty,
            COALESCE((SELECT SUM(mi.cost_paise) FROM material_issues mi WHERE mi.batch_id = b.id AND mi.is_active = true), 0)::text AS rm_cost_paise,
            COALESCE((SELECT SUM(op.planned_minutes) FROM operations op WHERE op.batch_id = b.id AND op.is_active = true AND ($3::uuid IS NOT NULL AND op.machine_group_id = $3::uuid)), 0)::int AS constraint_minutes
       FROM despatch_lines dl
       JOIN despatches d ON d.id = dl.despatch_id AND d.is_active = true
       JOIN batches b ON b.id = dl.batch_id AND b.is_active = true
       JOIN jobs j ON j.id = b.job_id AND j.is_active = true
       JOIN order_lines ol ON ol.id = j.order_line_id AND ol.is_active = true
      WHERE dl.is_active = true AND d.despatch_date >= $1::date AND d.despatch_date <= $2::date
      GROUP BY b.id, b.batch_code, b.qty, ol.unit_price_paise`,
    [win.from, win.to, constraintGroupId],
  );

  const by_batch: Array<{ batch_code: string; throughput_paise: number; constraint_minutes: number; per_constraint_hour_paise: number | null }> = [];
  let totalT = 0;
  for (const row of bRes.rows) {
    const tCalc = computeConstraintBatchThroughput({
      batch_code: row.batch_code,
      despatched_qty: Number(row.despatched_qty || 0),
      batch_qty: Number(row.batch_qty || 0),
      unit_price_paise: row.unit_price_paise !== null ? Number(row.unit_price_paise) : null,
      rm_cost_paise: Number(row.rm_cost_paise || 0),
      constraint_minutes: row.constraint_minutes,
    });
    if (tCalc) {
      totalT += tCalc.throughput_paise;
      by_batch.push(tCalc);
    }
  }

  // Inventory I (average capital blocked) & OE (conversion cost in period)
  const { dailyOrderRows } = await loadPortfolioDailyCapitalRows(win.from, win.to, {
    divisionId: filters.division,
    customerId: filters.customer,
    family: filters.family,
  });
  const port = computePortfolioCapitalBlocked(dailyOrderRows, win.from, win.to, capitalRate);

  const convTotalRes = await query<{ conv_paise: string }>(
    `SELECT COALESCE(SUM(conv_paise), 0)::text AS conv_paise
       FROM capital_daily
      WHERE is_active = true AND snap_date >= $1::date AND snap_date <= $2::date`,
    [win.from, win.to],
  );
  const oePaise = Number(convTotalRes.rows[0]?.conv_paise || 0);

  const idleMap = {
    waiting_for_material: Math.round((constraintState.idle_reasons_summary['Waiting for material'] || 0) * 60),
    waiting_for_upstream: Math.round((constraintState.idle_reasons_summary['Waiting for upstream'] || 0) * 60),
    no_operator: Math.round((constraintState.idle_reasons_summary['No operator'] || 0) * 60),
    not_started: Math.round((constraintState.idle_reasons_summary['Not started'] || 0) * 60),
    no_work_planned: Math.round((constraintState.idle_reasons_summary['No work planned'] || 0) * 60),
  };

  return {
    range: { from: win.from, to: win.to, period: win.period },
    constraint: cRes ? { name: cRes.resource_name, load_pct: cRes.load_pct } : null,
    throughput_paise: totalT,
    throughput_per_day_paise: Math.round(totalT / Math.max(1, win.days)),
    inventory_paise: port.avg_blocked_paise,
    operating_expense_paise: oePaise,
    throughput_less_oe_paise: totalT - oePaise,
    utilisation_pct: cRes?.load_pct ?? null,
    idle_minutes: idleMap,
    zone_mix: [
      {
        date: toIstDateOnly(new Date()),
        green: constraintState.zone_counts.Green,
        yellow: constraintState.zone_counts.Yellow,
        red: constraintState.zone_counts.Red,
      },
    ],
    by_batch,
  };
}
