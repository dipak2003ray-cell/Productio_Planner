import type pg from 'pg';
import { query } from '../db/pool.js';
import { writeAuditLog } from '../audit.js';
import { HttpError, getLiveScenarioId } from '../orders/service.js';
import { loadSettingsMap, buildMachineCalendarMap } from '../planning/service.js';
import { toIstDateOnly } from '../../shared/orders.js';
import { formatIstDateTimeShort } from '../../shared/planning.js';
import {
  ALERT_MESSAGES,
  classifyBufferZone,
  computeTimePhasedMaterials,
  designateConstraint,
  type ItemProjectionSummary,
  type NamedEmployeeCandidate,
  type TimePhasedReqResult,
} from '../../shared/stage5.js';
import type {
  ConstraintBufferRow,
  ConstraintDrumRow,
  ConstraintLoadRow,
  ConstraintOverviewResponse,
  ReleaseQueueRow,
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

function numSetting(settings: Record<string, unknown>, key: string, fallback: number): number {
  const v = Number(settings[key]);
  return Number.isFinite(v) ? v : fallback;
}

function parseTimeMin(t: string): number {
  const [h, m] = String(t || '00:00').split(':').map((x) => Number(x || 0));
  return h * 60 + m;
}

/**
 * Atomic PR-YYYY-NNNN sequence (never reused).
 */
export async function generatePurchaseRequestNoTx(client: pg.PoolClient, year: number): Promise<string> {
  const r = await client.query<{ last_seq: number }>(
    `INSERT INTO purchase_request_counters (year, last_seq)
     VALUES ($1, 1)
     ON CONFLICT (year) DO UPDATE SET last_seq = purchase_request_counters.last_seq + 1
     RETURNING last_seq`,
    [year],
  );
  return `PR-${year}-${String(r.rows[0].last_seq).padStart(4, '0')}`;
}

/**
 * Full time-phased R8 calculation & DB status sync (Section 24.4).
 * Uses sequential awaits so it is completely safe on a single pg.PoolClient.
 */
export async function refreshTimePhasedMaterials(
  runner: DbRunner = { query },
  now: Date = new Date(),
  persistUpdates = true,
): Promise<{
  today: string;
  resultsByReqId: Map<string, TimePhasedReqResult>;
  summaryByItem: Map<string, ItemProjectionSummary>;
}> {
  const today = toIstDateOnly(now);
  const settings = await loadSettingsMap(runner);
  const lowCoverDays = numSetting(settings, 'low_cover_days', 7);

  const stockRes = await runner.query<{ item_id: string; on_hand: string }>(
    `SELECT item_id, SUM(on_hand_qty)::text AS on_hand
       FROM stock_balances
      WHERE is_active = true
      GROUP BY item_id`,
  );
  const onHandByItem: Record<string, number> = {};
  for (const r of stockRes.rows) onHandByItem[r.item_id] = Number(r.on_hand || 0);

  const rcptRes = await runner.query<{ id: string; item_id: string; qty: string; expected_date: Date | string; po_no: string }>(
    `SELECT id, item_id, qty, expected_date, po_no
       FROM purchase_receipts_expected
      WHERE is_active = true AND status = 'Open'
      ORDER BY expected_date ASC, created_at ASC`,
  );
  const receipts = rcptRes.rows.map((r) => ({
    id: r.id,
    item_id: r.item_id,
    qty: Number(r.qty || 0),
    expected_date: asDateStr(r.expected_date),
    po_no: r.po_no,
  }));

  const reqRes = await runner.query<{
    id: string;
    rm_item_id: string;
    required_qty: string;
    issued_qty: string;
    needed_by: Date | null;
    supply: string | null;
    from_step_code: string | null;
    order_priority: string;
    batch_due_date: Date | string;
    customer_priority: string | null;
    confirmed_at: Date | null;
    order_no: string;
  }>(
    `SELECT mr.id, mr.rm_item_id, mr.required_qty, mr.issued_qty, mr.needed_by,
            mr.supply, mr.from_step_code,
            o.priority AS order_priority, b.due_date AS batch_due_date,
            c.priority_class AS customer_priority, o.confirmed_at, o.order_no
       FROM material_requirements mr
       JOIN batches b ON b.id = mr.batch_id
       JOIN jobs j ON j.id = mr.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       JOIN customers c ON c.id = o.customer_id
      WHERE mr.is_active = true AND b.is_active = true AND o.is_active = true
        AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')
        AND b.status <> 'Cancelled'`,
  );

  const computed = computeTimePhasedMaterials({
    today,
    lowCoverDays,
    onHandByItem,
    receipts,
    requirements: reqRes.rows.map((r) => ({
      id: r.id,
      item_id: r.rm_item_id,
      required_qty: Number(r.required_qty || 0),
      issued_qty: Number(r.issued_qty || 0),
      needed_by: r.needed_by ? new Date(r.needed_by).toISOString() : null,
      supply: r.supply,
      from_step_code: r.from_step_code,
      order_priority: r.order_priority,
      batch_due_date: asDateStr(r.batch_due_date),
      customer_priority: r.customer_priority,
      confirmed_at: r.confirmed_at ? new Date(r.confirmed_at).toISOString() : null,
      order_no: r.order_no,
    })),
  });

  if (persistUpdates) {
    for (const res of computed.resultsByReqId.values()) {
      await runner.query(
        `UPDATE material_requirements
            SET status = $2, allocated_qty = $3, updated_at = now()
          WHERE id = $1 AND (status IS DISTINCT FROM $2 OR allocated_qty IS DISTINCT FROM $3)`,
        [res.id, res.status, res.allocated_qty],
      );
    }
  }

  return { today, ...computed };
}

/**
 * Load employees with skills, leaves, shifts, and busy ranges for Named-mode R7 checks (Section 12).
 * Sequential awaits for single-client safety.
 */
export async function loadNamedEmployees(
  runner: DbRunner,
  scenarioId: string,
  rangeStartMs: number,
  rangeEndMs: number,
): Promise<NamedEmployeeCandidate[]> {
  const fromDate = toIstDateOnly(new Date(rangeStartMs - 86_400_000));
  const toDate = toIstDateOnly(new Date(rangeEndMs + 86_400_000));

  const empRes = await runner.query<{ id: string; name: string; status: string; calendar_id: string }>(
    `SELECT id, name, status, calendar_id FROM employees WHERE is_active = true ORDER BY name`,
  );
  const skRes = await runner.query<{ employee_id: string; skill_id: string; skill_name: string; level: number }>(
    `SELECT es.employee_id, es.skill_id, s.name AS skill_name, es.level
       FROM employee_skills es JOIN skills s ON s.id = es.skill_id
      WHERE es.is_active = true AND s.is_active = true`,
  );
  const lvRes = await runner.query<{ employee_id: string; from_date: Date | string; to_date: Date | string; leave_type: string }>(
    `SELECT employee_id, from_date, to_date, leave_type
       FROM leaves
      WHERE is_active = true AND to_date >= $1::date AND from_date <= $2::date`,
    [fromDate, toDate],
  );
  const shRes = await runner.query<{ calendar_id: string; weekday: number; start_time: string; end_time: string }>(
    `SELECT calendar_id, weekday, start_time::text, end_time::text FROM shifts WHERE is_active = true`,
  );
  const busyRes = await runner.query<{ employee_id: string; operation_id: string; planned_start: Date; planned_end: Date }>(
    `SELECT a.employee_id, a.operation_id, os.planned_start, os.planned_end
       FROM assignments a
       JOIN operation_schedules os ON os.operation_id = a.operation_id AND os.scenario_id = a.scenario_id AND os.is_active = true
      WHERE a.is_active = true AND a.scenario_id = $1 AND a.employee_id IS NOT NULL
        AND os.planned_end > $2::timestamptz AND os.planned_start < $3::timestamptz`,
    [scenarioId, new Date(rangeStartMs).toISOString(), new Date(rangeEndMs).toISOString()],
  );

  const shiftsByCal = new Map<string, Array<{ weekday: number; start_min: number; end_min: number }>>();
  for (const s of shRes.rows) {
    if (!shiftsByCal.has(s.calendar_id)) shiftsByCal.set(s.calendar_id, []);
    shiftsByCal.get(s.calendar_id)!.push({
      weekday: Number(s.weekday),
      start_min: parseTimeMin(s.start_time),
      end_min: parseTimeMin(s.end_time),
    });
  }

  return empRes.rows.map((e) => {
    const busy = busyRes.rows
      .filter((b) => b.employee_id === e.id)
      .map((b) => ({
        start_ms: new Date(b.planned_start).getTime(),
        end_ms: new Date(b.planned_end).getTime(),
        operation_id: b.operation_id,
      }));
    const bookedMs = busy.reduce((sum, b) => {
      const ovStart = Math.max(b.start_ms, rangeStartMs);
      const ovEnd = Math.min(b.end_ms, rangeEndMs);
      return sum + Math.max(0, ovEnd - ovStart);
    }, 0);
    return {
      id: e.id,
      name: e.name,
      status: e.status,
      calendar_id: e.calendar_id,
      skills: skRes.rows
        .filter((s) => s.employee_id === e.id)
        .map((s) => ({ skill_id: s.skill_id, skill_name: s.skill_name, level: Number(s.level) })),
      leaves: lvRes.rows
        .filter((l) => l.employee_id === e.id)
        .map((l) => ({ from_date: asDateStr(l.from_date), to_date: asDateStr(l.to_date), leave_type: l.leave_type })),
      shift_windows: shiftsByCal.get(e.calendar_id),
      busy_ranges: busy,
      booked_hours_in_range: Math.round((bookedMs / 3_600_000) * 100) / 100,
    };
  });
}

/**
 * Release a single Planned batch (Sections 25.5 & 26.5).
 */
export async function releaseBatchTx(client: pg.PoolClient, batchId: string, userId: string) {
  const bRes = await client.query<{
    id: string;
    batch_code: string;
    batch_no: number;
    status: string;
    order_id: string;
    order_no: string;
    order_status: string;
  }>(
    `SELECT b.id, b.batch_code, b.batch_no, b.status, o.id AS order_id, o.order_no, o.status AS order_status
       FROM batches b
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
      WHERE b.id = $1 AND b.is_active = true
      FOR UPDATE OF b`,
    [batchId],
  );
  const b = bRes.rows[0];
  if (!b) throw new HttpError(404, 'not_found', 'Batch not found.');
  if (b.status !== 'Planned') {
    throw new HttpError(409, 'invalid_status', `Batch ${b.batch_code} is already ${b.status}.`);
  }

  await client.query(
    `UPDATE batches SET status = 'Released', updated_at = now(), updated_by = $2 WHERE id = $1`,
    [b.id, userId],
  );
  await client.query(
    `UPDATE operations
        SET status = 'Ready', updated_at = now(), updated_by = $2
      WHERE batch_id = $1 AND is_active = true AND status = 'Scheduled'`,
    [b.id, userId],
  );
  if (b.order_status === 'Confirmed') {
    await client.query(
      `UPDATE orders SET status = 'Released', updated_at = now(), updated_by = $2 WHERE id = $1`,
      [b.order_id, userId],
    );
  }
  await writeAuditLog(
    {
      userId,
      entity: 'batch',
      entityId: b.id,
      action: 'Update',
      before: { status: b.status },
      after: { status: 'Released', batch_code: b.batch_code },
    },
    client,
  );
  return { batch_id: b.id, batch_code: b.batch_code, order_no: b.order_no, status: 'Released' };
}

/**
 * Release all Planned batches whose planned_release_date is today or earlier (Section 26.8).
 */
export async function releaseAllDueBatchesTx(client: pg.PoolClient, userId: string, now: Date = new Date()) {
  const dueRes = await client.query<{ id: string }>(
    `SELECT id FROM batches
      WHERE is_active = true AND status = 'Planned'
        AND planned_release_date IS NOT NULL
        AND planned_release_date <= $1::timestamptz
      ORDER BY planned_release_date ASC`,
    [now.toISOString()],
  );
  const released: Array<{ batch_id: string; batch_code: string }> = [];
  for (const row of dueRes.rows) {
    const out = await releaseBatchTx(client, row.id, userId);
    released.push({ batch_id: out.batch_id, batch_code: out.batch_code });
  }
  return { count: released.length, released };
}

/**
 * Compute full Section 26 Constraint & Buffers state (Load, Drum, Buffers, Release Queue).
 * Uses sequential awaits so it is completely safe on a single pg.PoolClient.
 */
export async function computePlantConstraintState(
  runner: DbRunner = { query },
  scenarioIdOverride?: string,
  now: Date = new Date(),
): Promise<ConstraintOverviewResponse> {
  const scenarioId = scenarioIdOverride || (await getLiveScenarioId(runner));
  const settings = await loadSettingsMap(runner);
  const mode: 'Auto' | 'Pinned' = settings.constraint_mode === 'Pinned' ? 'Pinned' : 'Auto';
  const pinnedResource = String(settings.constraint_pinned_resource || '');
  const horizonDays = Math.max(1, Math.round(numSetting(settings, 'planning_horizon_days', 28)));
  const cThresh = numSetting(settings, 'constraint_load_threshold_pct', 90);
  const nearThresh = numSetting(settings, 'near_constraint_load_pct', 80);
  const cBufHours = numSetting(settings, 'constraint_buffer_hours', 16);
  const shipBufHours = numSetting(settings, 'shipping_buffer_hours', 16);
  const yellowPct = numSetting(settings, 'buffer_yellow_pct', 33);
  const redPct = numSetting(settings, 'buffer_red_pct', 67);

  const today = toIstDateOnly(now);
  const baseDateMs = Date.parse(`${today}T00:00:00+05:30`);
  const { calendars, machinesRaw, downtimeRows } = await buildMachineCalendarMap(runner, today, horizonDays);

  const groupsRes = await runner.query<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM machine_groups WHERE is_active = true ORDER BY code`,
  );
  const opsRes = await runner.query<{
    id: string;
    batch_id: string;
    batch_code: string;
    batch_due: Date | string;
    batch_status: string;
    order_no: string;
    customer_name: string;
    item_name: string;
    unit_price_paise: string | null;
    step_code: string;
    op_name: string;
    machine_group_id: string;
    planned_minutes: number;
    setup_applied_min: number;
    input_qty: string;
    status: string;
    crew_json: unknown;
    operators_needed: number;
    machine_id: string | null;
    machine_name: string | null;
    planned_start: Date | null;
    planned_end: Date | null;
    has_short_mat: boolean;
    has_assignment: boolean;
    unmet_pred: string | null;
  }>(
    `SELECT op.id, b.id AS batch_id, b.batch_code, b.due_date AS batch_due, b.status AS batch_status,
            o.order_no, c.name AS customer_name, i.name AS item_name,
            (SELECT pl.unit_price_paise::text FROM price_lists pl
              WHERE pl.item_id = ol.item_id AND pl.is_active = true
              ORDER BY pl.valid_from DESC NULLS LAST LIMIT 1) AS unit_price_paise,
            op.step_code, op.name AS op_name, op.machine_group_id,
            op.planned_minutes, op.setup_applied_min, op.input_qty, op.status,
            op.crew_json, op.operators_needed,
            os.machine_id, m.name AS machine_name, os.planned_start, os.planned_end,
            EXISTS (
              SELECT 1 FROM material_requirements mr
               WHERE mr.batch_id = b.id AND mr.step_code = op.step_code
                 AND mr.is_active = true AND mr.status = 'Short'
            ) AS has_short_mat,
            EXISTS (
              SELECT 1 FROM assignments a
               WHERE a.operation_id = op.id AND a.scenario_id = $1 AND a.is_active = true
            ) AS has_assignment,
            (SELECT p.name FROM operation_links olk
               JOIN operations p ON p.id = olk.predecessor_operation_id
              WHERE olk.successor_operation_id = op.id AND olk.is_active = true
                AND p.is_active = true AND p.status <> 'Completed'
              LIMIT 1) AS unmet_pred
       FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       JOIN customers c ON c.id = o.customer_id
       JOIN items i ON i.id = ol.item_id
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
       LEFT JOIN machines m ON m.id = os.machine_id
      WHERE op.is_active = true AND b.is_active = true AND o.is_active = true
        AND op.status NOT IN ('Completed', 'Cancelled')
        AND o.status IN ('Confirmed', 'Released', 'In production')
      ORDER BY os.planned_start ASC NULLS LAST, b.due_date ASC`,
    [scenarioId || '00000000-0000-0000-0000-000000000000'],
  );

  const committedRes = await runner.query<{ machine_group_id: string | null; minutes: string }>(
    `SELECT machine_group_id, SUM(hours * 60)::text AS minutes
       FROM committed_loads
      WHERE is_active = true
      GROUP BY machine_group_id`,
  );
  const committedByGroup = new Map<string, number>();
  for (const r of committedRes.rows) {
    if (r.machine_group_id) committedByGroup.set(r.machine_group_id, Number(r.minutes || 0));
  }

  // Group load metrics
  const loadInputs: Array<{
    resource_key: string;
    resource_name: string;
    resource_type: 'Machine group' | 'Skill';
    available_min: number;
    required_min: number;
  }> = [];
  const metaByKey = new Map<string, { machine_count: number; downtime_hours: number; effective_hours: number; group_id?: string }>();

  for (const g of groupsRes.rows) {
    const gMachines = machinesRaw.filter((m) => m.machine_group_id === g.id && m.status === 'Available');
    let availMin = 0;
    let effMin = 0;
    let dtMin = 0;
    for (const m of gMachines) {
      const cal = calendars.get(m.id);
      const w = cal ? Math.max(0, cal.workingMinutes(0, horizonDays * 1440)) : 0;
      availMin += w;
      effMin += w * (Math.max(1, m.oee_pct) / 100);
      for (const dt of downtimeRows) {
        if (dt.machine_id === m.id) {
          dtMin += Math.max(0, (new Date(dt.end_time).getTime() - new Date(dt.start_time).getTime()) / 60_000);
        }
      }
    }
    const reqOpsMin = opsRes.rows
      .filter((o) => o.machine_group_id === g.id)
      .reduce((s, o) => s + Math.max(0, Number(o.planned_minutes || 0)), 0);
    const reqMin = reqOpsMin + (committedByGroup.get(g.id) || 0);
    const key = `group:${g.code}`;
    loadInputs.push({
      resource_key: key,
      resource_name: g.name,
      resource_type: 'Machine group',
      available_min: Math.round(availMin),
      required_min: Math.round(reqMin),
    });
    metaByKey.set(key, {
      machine_count: gMachines.length,
      downtime_hours: Math.round((dtMin / 60) * 10) / 10,
      effective_hours: Math.round((effMin / 60) * 10) / 10,
      group_id: g.id,
    });
  }

  // Skill pool load metrics
  const skillsRes = await runner.query<{ id: string; code: string; name: string }>(
    `SELECT id, code, name FROM skills WHERE is_active = true ORDER BY code`,
  );
  const poolCapRes = await runner.query<{ skill_id: string; headcount: number }>(
    `SELECT skill_id, SUM(headcount)::int AS headcount FROM skill_pool_headcounts WHERE is_active = true GROUP BY skill_id`,
  );
  const capBySkill = new Map<string, number>();
  for (const r of poolCapRes.rows) capBySkill.set(r.skill_id, Number(r.headcount || 0));

  for (const sk of skillsRes.rows) {
    const hc = capBySkill.get(sk.id) || 0;
    const availMin = hc * 8 * 60 * horizonDays;
    let reqMin = 0;
    for (const o of opsRes.rows) {
      const crew = Array.isArray(o.crew_json) ? (o.crew_json as Array<{ skill_id?: string; headcount?: number }>) : [];
      for (const cRow of crew) {
        if (cRow.skill_id === sk.id) {
          reqMin += Math.max(0, Number(o.planned_minutes || 0)) * Math.max(1, Number(cRow.headcount || 1));
        }
      }
    }
    if (hc > 0 || reqMin > 0) {
      const key = `skill:${sk.code}`;
      loadInputs.push({
        resource_key: key,
        resource_name: sk.name,
        resource_type: 'Skill',
        available_min: Math.round(availMin),
        required_min: Math.round(reqMin),
      });
      metaByKey.set(key, {
        machine_count: hc,
        downtime_hours: 0,
        effective_hours: Math.round((availMin / 60) * 10) / 10,
      });
    }
  }

  const designated = designateConstraint({
    mode,
    pinnedResourceKey: pinnedResource || null,
    constraintLoadThresholdPct: cThresh,
    nearConstraintLoadPct: nearThresh,
    resources: loadInputs,
  });

  const loadRows: ConstraintLoadRow[] = designated.rows.map((r) => {
    const meta = metaByKey.get(r.resource_key) || { machine_count: 0, downtime_hours: 0, effective_hours: 0 };
    return {
      resource_key: r.resource_key,
      resource_name: r.resource_name,
      resource_type: r.resource_type,
      available_hours: Math.round((r.available_min / 60) * 10) / 10,
      effective_hours: meta.effective_hours,
      required_hours: Math.round((r.required_min / 60) * 10) / 10,
      load_pct: r.load_pct,
      status: r.status,
      machine_count: meta.machine_count,
      downtime_hours: meta.downtime_hours,
      group_id: meta.group_id,
    };
  });

  const constraintRow = designated.constraint;
  const constraintGroupId = constraintRow ? metaByKey.get(constraintRow.resource_key)?.group_id : undefined;
  const overloadHours = constraintRow && constraintRow.required_min > constraintRow.available_min
    ? Math.round(((constraintRow.required_min - constraintRow.available_min) / 60) * 10) / 10
    : 0;

  // Drum & idle reasons (Sections 26.8 & 26.9)
  const constraintOps = constraintGroupId
    ? opsRes.rows.filter((o) => o.machine_group_id === constraintGroupId)
    : [];
  const idleReasonsSummary: Record<string, number> = {};
  const drum: ConstraintDrumRow[] = constraintOps.map((o, idx) => {
    const nowMs = now.getTime();
    const startMs = o.planned_start ? new Date(o.planned_start).getTime() : null;
    const dueMs = Date.parse(`${asDateStr(o.batch_due)}T23:59:00+05:30`);
    const cWindowStart = startMs ? startMs - cBufHours * 3_600_000 : null;
    let cPen = 0;
    if (cWindowStart !== null && startMs !== null && nowMs > cWindowStart && (o.unmet_pred || o.has_short_mat)) {
      cPen = Math.min(1, Math.max(0, (nowMs - cWindowStart) / Math.max(1, cBufHours * 3_600_000)));
    }
    const endMs = o.planned_end ? new Date(o.planned_end).getTime() : null;
    const shipWindowStart = dueMs - shipBufHours * 3_600_000;
    let sPen = 0;
    if (endMs !== null && endMs > shipWindowStart) {
      sPen = Math.min(1, Math.max(0, (endMs - shipWindowStart) / Math.max(1, shipBufHours * 3_600_000)));
    }
    const penPct = Math.round(Math.max(cPen, sPen) * 100);
    const zone = classifyBufferZone(penPct, yellowPct, redPct);

    const idleReason = o.has_short_mat
      ? 'Waiting for material'
      : o.unmet_pred
        ? 'Waiting for upstream'
        : !o.has_assignment
          ? 'No operator'
          : o.status !== 'Running'
            ? 'Not started'
            : 'No work planned';
    idleReasonsSummary[idleReason] = (idleReasonsSummary[idleReason] || 0) + 1;

    const unitPrice = o.unit_price_paise ? Number(o.unit_price_paise) / 100 : null;
    const constraintHrs = Math.max(0.01, Number(o.planned_minutes || 0) / 60);
    const tPerHour = unitPrice !== null ? Math.round((unitPrice * Number(o.input_qty || 0)) / constraintHrs) : null;

    return {
      seq: idx + 1,
      operation_id: o.id,
      machine_id: o.machine_id,
      machine_name: o.machine_name || 'Unscheduled',
      planned_start: o.planned_start ? new Date(o.planned_start).toISOString() : null,
      planned_end: o.planned_end ? new Date(o.planned_end).toISOString() : null,
      order_no: o.order_no,
      batch_code: o.batch_code,
      item_name: o.item_name,
      qty: Number(o.input_qty || 0),
      setup_applied_min: Number(o.setup_applied_min || 0),
      buffer_pct: penPct,
      zone,
      upstream_status: o.unmet_pred ? `Waiting for ${o.unmet_pred}` : 'Ready',
      material_status: o.has_short_mat ? 'Short' : 'Covered',
      throughput_per_constraint_hour: tPerHour,
      idle_reason: idleReason,
    };
  });

  // Compute idle minutes in next 3 days for constraint machines
  let idleNext3DaysHours = 0;
  if (constraintGroupId) {
    const gMachines = machinesRaw.filter((m) => m.machine_group_id === constraintGroupId && m.status === 'Available');
    const threeDaysMs = baseDateMs + 3 * 86_400_000;
    for (const m of gMachines) {
      const cal = calendars.get(m.id);
      const avail = cal ? Math.max(0, cal.workingMinutes(0, 3 * 1440)) : 0;
      const booked = opsRes.rows
        .filter((o) => o.machine_id === m.id && o.planned_start && o.planned_end)
        .reduce((sum, o) => {
          const s = Math.max(baseDateMs, new Date(o.planned_start!).getTime());
          const e = Math.min(threeDaysMs, new Date(o.planned_end!).getTime());
          return sum + Math.max(0, (e - s) / 60_000);
        }, 0);
      idleNext3DaysHours += Math.max(0, avail - booked) / 60;
    }
    idleNext3DaysHours = Math.round(idleNext3DaysHours * 10) / 10;
  }

  // Buffers by batch
  const batchMap = new Map<string, typeof opsRes.rows>();
  for (const o of opsRes.rows) {
    if (!batchMap.has(o.batch_id)) batchMap.set(o.batch_id, []);
    batchMap.get(o.batch_id)!.push(o);
  }
  const buffers: ConstraintBufferRow[] = [];
  const zoneCounts = { Green: 0, Yellow: 0, Red: 0 };
  for (const [batchId, bOps] of batchMap.entries()) {
    const first = bOps[0];
    const nowMs = now.getTime();
    const dueMs = Date.parse(`${asDateStr(first.batch_due)}T23:59:00+05:30`);
    const cOp = constraintGroupId ? bOps.find((x) => x.machine_group_id === constraintGroupId) : undefined;
    let cPen = 0;
    if (cOp?.planned_start) {
      const sMs = new Date(cOp.planned_start).getTime();
      const winStart = sMs - cBufHours * 3_600_000;
      if (nowMs > winStart && (cOp.unmet_pred || cOp.has_short_mat)) {
        cPen = Math.min(1, Math.max(0, (nowMs - winStart) / Math.max(1, cBufHours * 3_600_000)));
      }
    }
    const lastEndMs = bOps.reduce<number | null>((mx, x) => {
      if (!x.planned_end) return mx;
      const t = new Date(x.planned_end).getTime();
      return mx === null || t > mx ? t : mx;
    }, null);
    let sPen = 0;
    const shipWinStart = dueMs - shipBufHours * 3_600_000;
    if (lastEndMs !== null && lastEndMs > shipWinStart) {
      sPen = Math.min(1, Math.max(0, (lastEndMs - shipWinStart) / Math.max(1, shipBufHours * 3_600_000)));
    }
    const penPct = Math.round(Math.max(cPen, sPen) * 100);
    const zone = classifyBufferZone(penPct, yellowPct, redPct);
    zoneCounts[zone] += 1;

    const reason = bOps.some((x) => x.has_short_mat)
      ? 'Material'
      : bOps.some((x) => x.unmet_pred)
        ? 'Upstream late'
        : bOps.some((x) => !x.has_assignment)
          ? 'No operator'
          : 'On track';
    buffers.push({
      batch_id: batchId,
      order_no: first.order_no,
      batch_code: first.batch_code,
      customer_name: first.customer_name,
      due_date: asDateStr(first.batch_due),
      constraint_penetration_pct: Math.round(cPen * 100),
      shipping_penetration_pct: Math.round(sPen * 100),
      penetration_pct: penPct,
      zone,
      where_now: `${first.op_name} (${first.machine_name || 'Unscheduled'})`,
      reason,
    });
  }
  buffers.sort((a, b) => b.penetration_pct - a.penetration_pct || a.due_date.localeCompare(b.due_date));

  // Release queue (Planned batches sorted by planned_release_date)
  const rqRes = await runner.query<{
    id: string;
    order_no: string;
    batch_no: number;
    batch_code: string;
    due_date: Date | string;
    planned_release_date: Date | null;
    short_cnt: string;
    std_cost_paise: string | null;
  }>(
    `SELECT b.id, o.order_no, b.batch_no, b.batch_code, b.due_date, b.planned_release_date,
            (SELECT COUNT(*)::text FROM material_requirements mr
              WHERE mr.batch_id = b.id AND mr.is_active = true AND mr.status = 'Short') AS short_cnt,
            (SELECT COALESCE(SUM(mr.required_qty * COALESCE(i.std_cost_paise, 0)), 0)::text
               FROM material_requirements mr JOIN items i ON i.id = mr.rm_item_id
              WHERE mr.batch_id = b.id AND mr.is_active = true) AS std_cost_paise
       FROM batches b
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
      WHERE b.is_active = true AND b.status = 'Planned'
        AND o.is_active = true AND o.status IN ('Confirmed', 'Released', 'In production')
      ORDER BY b.planned_release_date ASC NULLS LAST, b.due_date ASC`,
  );
  const releaseQueue: ReleaseQueueRow[] = rqRes.rows.map((r) => {
    const relStr = r.planned_release_date ? asDateStr(r.planned_release_date) : null;
    return {
      batch_id: r.id,
      order_no: r.order_no,
      batch_no: r.batch_no,
      batch_code: r.batch_code,
      due_date: asDateStr(r.due_date),
      planned_release_date: r.planned_release_date ? new Date(r.planned_release_date).toISOString() : null,
      material_status: Number(r.short_cnt || 0) > 0 ? 'Short' : 'Covered',
      std_material_cost: Math.round((Number(r.std_cost_paise || 0) / 100) * 100) / 100,
      due_for_release: Boolean(relStr && relStr <= today),
    };
  });

  return {
    mode,
    pinned_resource: pinnedResource,
    banner: designated.banner,
    constraint_resource_key: constraintRow?.resource_key || null,
    constraint_load_pct: constraintRow?.load_pct || 0,
    overload_hours: overloadHours,
    horizon_days: horizonDays,
    idle_next_3_days_hours: idleNext3DaysHours,
    idle_reasons_summary: idleReasonsSummary,
    zone_counts: zoneCounts,
    load: loadRows,
    drum,
    buffers,
    release_queue: releaseQueue,
  };
}

/**
 * Idempotent Alert Evaluator (Section 18.1, A01–A23).
 * Creates an alert when its condition becomes true (unique per alert_type + entity_key)
 * and auto-resolves it when the condition becomes false.
 */
export async function runAlertEvaluator(
  runner: DbRunner = { query },
  now: Date = new Date(),
): Promise<{ raised: number; resolved: number }> {
  const settings = await loadSettingsMap(runner);
  const lowCoverDays = numSetting(settings, 'low_cover_days', 7);
  const pendingAlertDays = numSetting(settings, 'pending_alert_days', 3);

  const atRiskBufferHours = numSetting(settings, 'at_risk_buffer_hours', 8);
  const liveScenarioId = await getLiveScenarioId(runner);

  interface DesiredAlert {
    alert_type: string;
    entity_key: string;
    severity: 'Info' | 'Warning' | 'Critical';
    message: string;
    order_id?: string | null;
    job_id?: string | null;
    machine_id?: string | null;
    item_id?: string | null;
    batch_id?: string | null;
    operation_id?: string | null;
  }

  const desired: DesiredAlert[] = [];

  // A03: Short material requirements
  const shortMatRes = await runner.query<{
    id: string;
    order_id: string;
    job_id: string;
    batch_id: string;
    item_id: string;
    order_no: string;
    batch_no: number;
    step_code: string;
    step_name: string | null;
    required_qty: string;
    allocated_qty: string;
    uom: string;
    needed_by: Date | null;
  }>(
    `SELECT mr.id, o.id AS order_id, mr.job_id, mr.batch_id, mr.rm_item_id AS item_id,
            o.order_no, b.batch_no, mr.step_code,
            (SELECT op.name FROM operations op WHERE op.batch_id = mr.batch_id AND op.step_code = mr.step_code AND op.is_active = true LIMIT 1) AS step_name,
            mr.required_qty, mr.allocated_qty, i.uom, mr.needed_by
       FROM material_requirements mr
       JOIN batches b ON b.id = mr.batch_id
       JOIN jobs j ON j.id = mr.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       JOIN items i ON i.id = mr.rm_item_id
      WHERE mr.is_active = true AND mr.status = 'Short'
        AND o.is_active = true AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')`,
  );
  const shortMatOrderReasons = new Map<string, string>();
  for (const r of shortMatRes.rows) {
    const within24h = r.needed_by ? new Date(r.needed_by).getTime() - now.getTime() <= 86_400_000 : false;
    const byStr = r.needed_by ? formatIstDateTimeShort(r.needed_by) : 'soon';
    const shortQty = Math.max(0, Math.round((Number(r.required_qty) - Number(r.allocated_qty)) * 1000) / 1000);
    const stepLabel = r.step_name || r.step_code;
    desired.push({
      alert_type: 'A03',
      entity_key: `mr:${r.id}`,
      severity: within24h ? 'Critical' : 'Warning',
      message: ALERT_MESSAGES.A03Stage(r.order_no, r.batch_no, stepLabel, shortQty, r.uom, byStr),
      order_id: r.order_id,
      job_id: r.job_id,
      batch_id: r.batch_id,
      item_id: r.item_id,
    });
    if (!shortMatOrderReasons.has(r.order_id)) {
      shortMatOrderReasons.set(r.order_id, 'Short material');
    }
  }

  // A04: Scheduled operations in the next 3 days with fewer assigned operators than needed
  const understaffedOrderIds = new Set<string>();
  if (liveScenarioId) {
    const staffRes = await runner.query<{
      op_id: string;
      op_name: string;
      order_id: string;
      job_id: string;
      machine_id: string;
      machine_name: string;
      planned_start: Date;
      operators_needed: number;
      assigned_hc: string;
    }>(
      `SELECT op.id AS op_id, op.name AS op_name, o.id AS order_id, j.id AS job_id,
              os.machine_id, m.name AS machine_name, os.planned_start, op.operators_needed,
              COALESCE((SELECT SUM(a.headcount) FROM assignments a
                         WHERE a.operation_id = op.id AND a.scenario_id = $1 AND a.is_active = true), 0)::text AS assigned_hc
         FROM operations op
         JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
         JOIN machines m ON m.id = os.machine_id
         JOIN batches b ON b.id = op.batch_id
         JOIN jobs j ON j.id = b.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
        WHERE op.is_active = true AND o.is_active = true
          AND o.status IN ('Confirmed', 'Released', 'In production')
          AND op.status IN ('Scheduled', 'Ready')
          AND os.planned_start >= $2::timestamptz
          AND os.planned_start <= $2::timestamptz + interval '3 days'`,
      [liveScenarioId, now.toISOString()],
    );
    for (const s of staffRes.rows) {
      const have = Number(s.assigned_hc || 0);
      const need = Number(s.operators_needed || 0);
      if (need > 0 && have < need) {
        understaffedOrderIds.add(s.order_id);
        desired.push({
          alert_type: 'A04',
          entity_key: `op_staff:${s.op_id}`,
          severity: 'Warning',
          message: ALERT_MESSAGES.A04(s.op_name, s.machine_name, formatIstDateTimeShort(s.planned_start), have, need),
          order_id: s.order_id,
          job_id: s.job_id,
          machine_id: s.machine_id,
          operation_id: s.op_id,
        });
      }
    }
  }

  // A01 (Predicted late, R12) & A02 (At risk, R13)
  if (liveScenarioId) {
    const ordTimingRes = await runner.query<{
      order_id: string;
      order_no: string;
      due_date: Date | string;
      lead_time_buffer_min: number;
      max_end: Date | null;
      has_unscheduled: boolean;
    }>(
      `SELECT o.id AS order_id, o.order_no,
              MIN(b.due_date) AS due_date,
              MAX(COALESCE(i.lead_time_buffer_min, 0))::int AS lead_time_buffer_min,
              MAX(os.planned_end) AS max_end,
              BOOL_OR(os.planned_end IS NULL) AS has_unscheduled
         FROM orders o
         JOIN order_lines ol ON ol.order_id = o.id AND ol.is_active = true
         JOIN items i ON i.id = ol.item_id
         JOIN jobs j ON j.order_line_id = ol.id AND j.is_active = true
         JOIN batches b ON b.job_id = j.id AND b.is_active = true
         JOIN operations op ON op.batch_id = b.id AND op.is_active = true AND op.status <> 'Cancelled'
         LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
        WHERE o.is_active = true AND o.status IN ('Confirmed', 'Released', 'In production')
        GROUP BY o.id, o.order_no`,
      [liveScenarioId],
    );
    for (const o of ordTimingRes.rows) {
      const dueStr = asDateStr(o.due_date);
      const dueMs = Date.parse(`${dueStr}T23:59:00+05:30`);
      const bufMs = Math.max(0, Number(o.lead_time_buffer_min || 0)) * 60_000;
      const endMs = o.max_end ? new Date(o.max_end).getTime() : null;
      if (endMs !== null && endMs + bufMs > dueMs) {
        const daysLate = Math.max(1, Math.ceil((endMs + bufMs - dueMs) / 86_400_000));
        desired.push({
          alert_type: 'A01',
          entity_key: `late_ord:${o.order_id}`,
          severity: 'Critical',
          message: ALERT_MESSAGES.A01(o.order_no, daysLate),
          order_id: o.order_id,
        });
      } else {
        let riskReason: string | null = null;
        if (shortMatOrderReasons.has(o.order_id)) {
          riskReason = shortMatOrderReasons.get(o.order_id)!;
        } else if (understaffedOrderIds.has(o.order_id)) {
          riskReason = 'Understaffed operation';
        } else if (endMs !== null && endMs + bufMs > dueMs - atRiskBufferHours * 3_600_000) {
          riskReason = `Inside ${atRiskBufferHours}h risk buffer`;
        }
        if (riskReason) {
          desired.push({
            alert_type: 'A02',
            entity_key: `risk_ord:${o.order_id}`,
            severity: 'Warning',
            message: ALERT_MESSAGES.A02(o.order_no, riskReason),
            order_id: o.order_id,
          });
        }
      }
    }
  }

  // A05: Active downtime right now
  const dtNowRes = await runner.query<{ id: string; machine_id: string; machine_name: string; reason: string }>(
    `SELECT dt.id, dt.machine_id, m.name AS machine_name, dt.reason
       FROM machine_downtime dt JOIN machines m ON m.id = dt.machine_id
      WHERE dt.is_active = true AND dt.start_at <= $1::timestamptz AND dt.end_at >= $1::timestamptz`,
    [now.toISOString()],
  );
  for (const d of dtNowRes.rows) {
    desired.push({
      alert_type: 'A05',
      entity_key: `dt:${d.id}`,
      severity: 'Critical',
      message: ALERT_MESSAGES.A05(d.machine_name, d.reason),
      machine_id: d.machine_id,
    });
  }

  // A06: Planned start passed by >60 min and not started
  const lateStartRes = await runner.query<{
    id: string;
    name: string;
    machine_id: string;
    machine_name: string;
    order_id: string;
    job_id: string;
    planned_start: Date;
  }>(
    `SELECT op.id, op.name, os.machine_id, m.name AS machine_name, o.id AS order_id, j.id AS job_id, os.planned_start
       FROM operations op
       JOIN operation_schedules os ON os.operation_id = op.id AND os.is_active = true
       JOIN scenarios sc ON sc.id = os.scenario_id AND sc.is_live = true
       JOIN machines m ON m.id = os.machine_id
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
      WHERE op.is_active = true AND op.status IN ('Scheduled', 'Ready')
        AND os.planned_start < $1::timestamptz - interval '60 minutes'`,
    [now.toISOString()],
  );
  for (const ls of lateStartRes.rows) {
    desired.push({
      alert_type: 'A06',
      entity_key: `op_late_start:${ls.id}`,
      severity: 'Warning',
      message: ALERT_MESSAGES.A06(ls.name, ls.machine_name, formatIstDateTimeShort(ls.planned_start)),
      order_id: ls.order_id,
      job_id: ls.job_id,
      machine_id: ls.machine_id,
      operation_id: ls.id,
    });
  }

  // A12: Low days of cover
  const matCalc = await refreshTimePhasedMaterials(runner, now, false);
  const itemNamesRes = await runner.query<{ id: string; name: string }>(`SELECT id, name FROM items WHERE is_active = true`);
  const itemNameMap = new Map(itemNamesRes.rows.map((i) => [i.id, i.name]));
  for (const sum of matCalc.summaryByItem.values()) {
    if (sum.days_of_cover !== null && sum.days_of_cover < lowCoverDays) {
      desired.push({
        alert_type: 'A12',
        entity_key: `cover:${sum.item_id}`,
        severity: 'Warning',
        message: ALERT_MESSAGES.A12(itemNameMap.get(sum.item_id) || 'Item', sum.days_of_cover),
        item_id: sum.item_id,
      });
    }
  }

  // A17 & A18: Constraint Red zone batches and overloaded constraint
  const cState = await computePlantConstraintState(runner, undefined, now);
  for (const b of cState.buffers) {
    if (b.zone === 'Red') {
      desired.push({
        alert_type: 'A17',
        entity_key: `red_buf:${b.batch_id}`,
        severity: 'Critical',
        message: ALERT_MESSAGES.A17(b.batch_code, b.penetration_pct),
        batch_id: b.batch_id,
      });
    }
  }
  if (cState.constraint_resource_key && cState.constraint_load_pct >= 100) {
    const cName = cState.load.find((x) => x.resource_key === cState.constraint_resource_key)?.resource_name || cState.constraint_resource_key;
    desired.push({
      alert_type: 'A18',
      entity_key: `overload:${cState.constraint_resource_key}`,
      severity: 'Warning',
      message: ALERT_MESSAGES.A18(cName, cState.overload_hours),
    });
  }

  // A23: BOM or Route pending > pending_alert_days
  const pendRes = await runner.query<{
    id: string;
    order_id: string;
    order_no: string;
    line_no: number;
    bom_pending: boolean;
    bom_pending_since: Date | null;
    route_pending: boolean;
    route_pending_since: Date | null;
  }>(
    `SELECT ol.id, o.id AS order_id, o.order_no, ol.line_no,
            ol.bom_pending, ol.bom_pending_since, ol.route_pending, ol.route_pending_since
       FROM order_lines ol JOIN orders o ON o.id = ol.order_id
      WHERE ol.is_active = true AND o.is_active = true
        AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')
        AND (ol.bom_pending = true OR ol.route_pending = true)`,
  );
  for (const p of pendRes.rows) {
    if (p.bom_pending && p.bom_pending_since) {
      const days = Math.floor((now.getTime() - new Date(p.bom_pending_since).getTime()) / 86_400_000);
      if (days >= pendingAlertDays) {
        desired.push({
          alert_type: 'A23',
          entity_key: `bom_pend:${p.id}`,
          severity: 'Warning',
          message: ALERT_MESSAGES.A23(p.order_no, p.line_no, 'BOM', days),
          order_id: p.order_id,
        });
      }
    }
    if (p.route_pending && p.route_pending_since) {
      const days = Math.floor((now.getTime() - new Date(p.route_pending_since).getTime()) / 86_400_000);
      if (days >= pendingAlertDays) {
        desired.push({
          alert_type: 'A23',
          entity_key: `route_pend:${p.id}`,
          severity: 'Warning',
          message: ALERT_MESSAGES.A23(p.order_no, p.line_no, 'route', days),
          order_id: p.order_id,
        });
      }
    }
  }

  // A16: Constraint machine idle > 30 min inside working time while released constraint operation exists
  const constraintGroupMeta = cState.load.find((x) => x.resource_key === cState.constraint_resource_key && x.group_id);
  if (constraintGroupMeta?.group_id) {
    const releasedWaiting = cState.drum.filter((d) =>
      d.idle_reason === 'Waiting for material' ||
      d.idle_reason === 'Waiting for upstream' ||
      d.idle_reason === 'No operator' ||
      d.idle_reason === 'Not started',
    );
    const relBatchCheck = await runner.query<{ id: string }>(
      `SELECT op.id FROM operations op
         JOIN batches b ON b.id = op.batch_id
        WHERE op.is_active = true AND b.is_active = true
          AND b.status IN ('Released', 'In progress')
          AND op.machine_group_id = $1
          AND op.status IN ('Unscheduled', 'Scheduled', 'Ready')
        LIMIT 1`,
      [constraintGroupMeta.group_id],
    );
    if (relBatchCheck.rows.length > 0) {
      const todayStr = toIstDateOnly(now);
      const baseMs = Date.parse(`${todayStr}T00:00:00+05:30`);
      const nowMin = Math.round((now.getTime() - baseMs) / 60_000);
      const { calendars, machinesRaw } = await buildMachineCalendarMap(runner, todayStr, 2);
      const gMachines = machinesRaw.filter((m) => m.machine_group_id === constraintGroupMeta.group_id && m.status === 'Available');
      const downIds = new Set(dtNowRes.rows.map((d) => d.machine_id));
      for (const m of gMachines) {
        if (downIds.has(m.id)) continue;
        const cal = calendars.get(m.id);
        if (!cal || nowMin < 30 || cal.workingMinutes(nowMin - 30, nowMin) < 29) continue;
        const busyRes = await runner.query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt
             FROM operations op
             JOIN operation_schedules os ON os.operation_id = op.id AND os.is_active = true
            WHERE op.is_active = true AND os.machine_id = $1
              AND (op.status = 'Running' OR (op.actual_end IS NOT NULL AND op.actual_end >= $2::timestamptz - interval '30 minutes'))`,
          [m.id, now.toISOString()],
        );
        if (Number(busyRes.rows[0]?.cnt || 0) === 0) {
          const reason = releasedWaiting[0]?.idle_reason || 'No work planned';
          desired.push({
            alert_type: 'A16',
            entity_key: `constraint_idle:${m.id}`,
            severity: 'Critical',
            message: ALERT_MESSAGES.A16(m.name, reason),
            machine_id: m.id,
          });
        }
      }
    }
  }

  // A07: Operation running longer than planned_minutes
  const overrunRes = await runner.query<{
    id: string;
    name: string;
    actual_start: Date;
    planned_minutes: number;
    machine_id: string | null;
    machine_name: string | null;
    order_id: string;
    job_id: string;
  }>(
    `SELECT op.id, op.name, op.actual_start, op.planned_minutes, os.machine_id,
            COALESCE(m.name, mg.name) AS machine_name, o.id AS order_id, j.id AS job_id
       FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       JOIN machine_groups mg ON mg.id = op.machine_group_id
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
       LEFT JOIN machines m ON m.id = os.machine_id
      WHERE op.is_active = true AND op.status = 'Running' AND op.actual_start IS NOT NULL AND op.planned_minutes > 0`,
    [liveScenarioId],
  );
  for (const ov of overrunRes.rows) {
    const elapsedMin = Math.round((now.getTime() - new Date(ov.actual_start).getTime()) / 60_000);
    if (elapsedMin > ov.planned_minutes) {
      const pct = Math.max(1, Math.round(((elapsedMin - ov.planned_minutes) / Math.max(1, ov.planned_minutes)) * 100));
      desired.push({
        alert_type: 'A07',
        entity_key: `op_overrun:${ov.id}`,
        severity: 'Warning',
        message: ALERT_MESSAGES.A07(ov.name, ov.machine_name || 'Machine', pct),
        order_id: ov.order_id,
        job_id: ov.job_id,
        machine_id: ov.machine_id,
        operation_id: ov.id,
      });
    }
  }

  // A10: Order line completed waiting for despatch > despatch_prep_days
  const despPrepDays = numSetting(settings, 'despatch_prep_days', 2);
  const waitDespRes = await runner.query<{
    order_line_id: string;
    order_id: string;
    order_no: string;
    line_no: number;
    completed_at: Date;
  }>(
    `SELECT ol.id AS order_line_id, o.id AS order_id, o.order_no, ol.line_no,
            MAX(op.actual_end) AS completed_at
       FROM order_lines ol
       JOIN orders o ON o.id = ol.order_id
       JOIN jobs j ON j.order_line_id = ol.id AND j.is_active = true
       JOIN batches b ON b.job_id = j.id AND b.is_active = true AND b.status <> 'Cancelled'
       JOIN operations op ON op.batch_id = b.id AND op.is_active = true AND op.status <> 'Cancelled'
      WHERE ol.is_active = true AND o.is_active = true
        AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched', 'Draft')
      GROUP BY ol.id, o.id, o.order_no, ol.line_no
     HAVING BOOL_AND(op.status = 'Completed')
        AND COALESCE((SELECT SUM(dl.qty) FROM despatch_lines dl JOIN despatches d ON d.id = dl.despatch_id
                       WHERE dl.order_line_id = ol.id AND dl.is_active = true AND d.is_active = true), 0) < MIN(ol.qty)
        AND MAX(op.actual_end) IS NOT NULL`,
  );
  for (const w of waitDespRes.rows) {
    const waitDays = Math.floor((now.getTime() - new Date(w.completed_at).getTime()) / 86_400_000);
    if (waitDays > despPrepDays) {
      desired.push({
        alert_type: 'A10',
        entity_key: `wait_desp:${w.order_line_id}`,
        severity: 'Warning',
        message: ALERT_MESSAGES.A10(w.order_no, w.line_no, waitDays),
        order_id: w.order_id,
      });
    }
  }

  // A11: Material issued for unstarted batch > 3 days
  const idleMatRes = await runner.query<{
    id: string;
    qty: string;
    uom: string;
    item_id: string;
    item_name: string;
    job_id: string;
    job_no: string;
    batch_id: string;
    order_id: string;
    issued_at: Date;
  }>(
    `SELECT mi.id, mi.qty, i.uom, mi.rm_item_id AS item_id, i.name AS item_name,
            mi.job_id, j.job_no, mi.batch_id, o.id AS order_id, mi.issued_at
       FROM material_issues mi
       JOIN items i ON i.id = mi.rm_item_id
       JOIN jobs j ON j.id = mi.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
      WHERE mi.is_active = true AND mi.is_return = false AND mi.qty > 0
        AND o.is_active = true AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')
        AND mi.issued_at <= $1::timestamptz - interval '3 days'
        AND NOT EXISTS (
          SELECT 1 FROM operations op WHERE op.batch_id = mi.batch_id AND op.is_active = true AND op.actual_start IS NOT NULL
        )`,
    [now.toISOString()],
  );
  for (const im of idleMatRes.rows) {
    const days = Math.max(3, Math.floor((now.getTime() - new Date(im.issued_at).getTime()) / 86_400_000));
    desired.push({
      alert_type: 'A11',
      entity_key: `idle_mat:${im.id}`,
      severity: 'Warning',
      message: ALERT_MESSAGES.A11(Number(im.qty), im.uom, im.item_name, im.job_no, days),
      order_id: im.order_id,
      job_id: im.job_id,
      batch_id: im.batch_id,
      item_id: im.item_id,
    });
  }

  // A20: Missing End-of-Shift quantity update on running OVERLAP step
  const progressFreq = String(settings.progress_entry_frequency || 'End of each shift');
  if (progressFreq === 'End of each shift' && liveScenarioId) {
    const ovMissRes = await runner.query<{
      op_id: string;
      step_name: string;
      batch_code: string;
      batch_id: string;
      order_id: string;
      planned_start: Date;
    }>(
      `SELECT DISTINCT op.id AS op_id, op.name AS step_name, b.batch_code, b.id AS batch_id, o.id AS order_id, os.planned_start
         FROM operations op
         JOIN operation_links olk ON olk.predecessor_operation_id = op.id AND olk.is_active = true AND olk.link_type = 'OVERLAP'
         JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
         JOIN batches b ON b.id = op.batch_id
         JOIN jobs j ON j.id = b.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
        WHERE op.is_active = true AND op.status = 'Running'
          AND os.planned_start <= $2::timestamptz - interval '8 hours'
          AND NOT EXISTS (
            SELECT 1 FROM progress_logs pl
             WHERE pl.operation_id = op.id AND pl.is_active = true
               AND pl.event IN ('Quantity update', 'Completed')
               AND pl.at >= $2::timestamptz - interval '8 hours'
          )`,
      [liveScenarioId, now.toISOString()],
    );
    const shiftEndStr = formatIstDateTimeShort(now);
    for (const om of ovMissRes.rows) {
      desired.push({
        alert_type: 'A20',
        entity_key: `ov_shift:${om.op_id}`,
        severity: 'Warning',
        message: ALERT_MESSAGES.A20(om.step_name, om.batch_code, shiftEndStr),
        order_id: om.order_id,
        batch_id: om.batch_id,
        operation_id: om.op_id,
      });
    }
  }

  // Upsert desired alerts & resolve stale auto-managed ones
  const managedTypes = ['A01', 'A02', 'A03', 'A04', 'A05', 'A06', 'A07', 'A10', 'A11', 'A12', 'A16', 'A17', 'A18', 'A20', 'A23'];
  const activeKeys = new Set<string>();
  let raised = 0;

  for (const a of desired) {
    const k = `${a.alert_type}|${a.entity_key}`;
    activeKeys.add(k);
    const ins = await runner.query(
      `INSERT INTO alerts (alert_type, entity_key, severity, message, order_id, job_id, machine_id, item_id, batch_id, operation_id, raised_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (alert_type, entity_key) WHERE is_active = true AND resolved_at IS NULL AND entity_key IS NOT NULL
       DO UPDATE SET severity = EXCLUDED.severity, message = EXCLUDED.message, updated_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [
        a.alert_type, a.entity_key, a.severity, a.message,
        a.order_id || null, a.job_id || null, a.machine_id || null,
        a.item_id || null, a.batch_id || null, a.operation_id || null,
        now.toISOString(),
      ],
    );
    if ((ins.rows[0] as { inserted?: boolean } | undefined)?.inserted) raised += 1;
  }

  const openAutoRes = await runner.query<{ id: string; alert_type: string; entity_key: string | null }>(
    `SELECT id, alert_type, entity_key FROM alerts
      WHERE is_active = true AND resolved_at IS NULL AND entity_key IS NOT NULL
        AND alert_type = ANY($1::text[])`,
    [managedTypes],
  );
  let resolved = 0;
  for (const o of openAutoRes.rows) {
    if (!activeKeys.has(`${o.alert_type}|${o.entity_key}`)) {
      await runner.query(`UPDATE alerts SET resolved_at = $2, updated_at = now() WHERE id = $1`, [o.id, now.toISOString()]);
      resolved += 1;
    }
  }

  return { raised, resolved };
}
