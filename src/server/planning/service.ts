import type pg from 'pg';
import { query, withTransaction } from '../db/pool.js';
import { writeAuditLog } from '../audit.js';
import {
  ENGINE_VERSION,
  MachineCalendar,
  buildR17Summary,
  computeBatchAtRiskR13,
  computeInputHash,
  plan,
  planWithDbr,
  ropeGates,
  runLocalSearch,
  type CalendarConfig,
  type CalendarException,
  type DowntimeWindow,
  type FixedOperation,
  type MachineInput,
  type OrderLineInput,
  type OrderPriorityLevel,
  type PriorityCode,
  type RoutingLink,
  type RoutingStepInput,
  type ScheduleInput,
  type SchedulerSettings,
  type ShiftDefinition,
  type SkillPoolInput,
  type StockItem,
} from '../../engine/index.js';
import { HttpError, getLiveScenarioId, getNumberSetting, getBooleanSetting } from '../orders/service.js';
import { toIstDateOnly, formatIstShortDate } from '../../shared/orders.js';
import { ALERT_MESSAGES } from '../../shared/stage5.js';
import {
  MOVE_MESSAGES,
  checkSuccessorLinkViolations,
  computeShiftTargets,
  formatIstDateTimeShort,
  formatWhyHere,
  isOpAvailableForMachine,
  sequenceMachineCandidates,
  snapToMinutes,
  type RuleFailure,
} from '../../shared/planning.js';

interface DbRunner {
  query: <T extends pg.QueryResultRow = pg.QueryResultRow>(
    text: string,
    params?: unknown[],
  ) => Promise<{ rows: T[] }>;
}

const DEFAULT_FALLBACK_SETTINGS: SchedulerSettings = {
  operatorMode: 'Pool',
  setupByFamilyGroups: [],
  minSplitLotQty: 25,
  splitMinGainMin: 15,
  splitShowGainMin: 60,
  releaseLeadWorkingDays: 1,
  campaignWindowDays: 3,
  despatchPrepDays: 1,
  planningHorizonDays: 28,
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

function toMin(ts: Date | string, baseDateMs: number): number {
  const ms = ts instanceof Date ? ts.getTime() : Date.parse(ts);
  return Math.round((ms - baseDateMs) / 60_000);
}

function fromMin(min: number, baseDateMs: number): Date {
  return new Date(baseDateMs + min * 60_000);
}

function parseTimeStrToMin(t: string): number {
  const [h, m] = String(t || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function priorityRank(p: string): number {
  if (p === 'Urgent') return 0;
  if (p === 'High') return 1;
  if (p === 'Normal') return 2;
  return 3;
}

function mapPriorityClass(p: string | null | undefined): PriorityCode {
  if (p === 'A') return 'A';
  if (p === 'C') return 'C';
  return 'B';
}

export async function loadSettingsMap(runner: DbRunner): Promise<Record<string, unknown>> {
  const r = await runner.query<{ key: string; value: unknown }>(`SELECT key, value FROM settings WHERE is_active = true`);
  const map: Record<string, unknown> = {};
  for (const row of r.rows) map[row.key] = row.value;
  return map;
}

export function toSchedulerSettings(raw: Record<string, unknown>): SchedulerSettings {
  const num = (k: string, d: number) => {
    const n = Number(raw[k]);
    return Number.isFinite(n) ? n : d;
  };
  const str = (k: string, d: string) => (typeof raw[k] === 'string' ? (raw[k] as string) : d);
  const famRaw = raw.setup_by_family_groups;
  const famList = Array.isArray(famRaw)
    ? famRaw.map(String)
    : typeof famRaw === 'string'
      ? famRaw.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
  return {
    ...DEFAULT_FALLBACK_SETTINGS,
    operatorMode: str('operator_mode', 'Pool') === 'Named' ? 'Named' : 'Pool',
    setupByFamilyGroups: famList,
    minSplitLotQty: num('min_split_lot_qty', 25),
    splitMinGainMin: num('split_min_gain_min', 15),
    splitShowGainMin: num('split_show_gain_min', 60),
    releaseLeadWorkingDays: num('release_lead_working_days', 1),
    campaignWindowDays: num('campaign_window_days', 3),
    despatchPrepDays: num('despatch_prep_days', 1),
    planningHorizonDays: num('planning_horizon_days', 28),
    snapMinutes: num('snap_minutes', 15),
    solverTickMin: num('solver_tick_min', 15),
    wWaitConstraint: num('w_wait_constraint', 10),
    wWait: num('w_wait', 2),
    constraintLoadThresholdPct: num('constraint_load_threshold_pct', 90),
    nearConstraintLoadPct: num('near_constraint_load_pct', 80),
    constraintBufferHours: num('constraint_buffer_hours', 16),
    shippingBufferHours: num('shipping_buffer_hours', 16),
    assemblyBufferHours: num('assembly_buffer_hours', 8),
    materialBufferHours: num('material_buffer_hours', 4),
    frozenWindowHours: num('frozen_window_hours', 24),
    atRiskBufferHours: num('at_risk_buffer_hours', 8),
    capitalCostRatePct: num('capital_cost_rate_pct', 12),
    solverEnabled: Boolean(raw.solver_enabled === true || raw.solver_enabled === 'true'),
    constraintPriorityRule: (str('constraint_priority_rule', 'Due date') as SchedulerSettings['constraintPriorityRule']),
    wSetupHour: num('w_setup', 10),
    wConstraintIdleHour: num('w_constraint_idle', 200),
    wLateHour: num('w_late', 1000),
    wShortMaterial: num('w_material', 500),
    wUnderstaffed: num('w_operators', 500),
    wMachineChange: num('w_machine_change', 20),
    wIdleHour: num('w_idle', 5),
    wMakespanHour: num('w_makespan', 1),
  };
}

export function getPinnedConstraintKey(rawSettings: Record<string, unknown>): string | null {
  const mode = typeof rawSettings.constraint_mode === 'string' ? rawSettings.constraint_mode : 'Auto';
  const pinned = typeof rawSettings.constraint_pinned_resource === 'string' ? rawSettings.constraint_pinned_resource.trim() : '';
  return mode === 'Pinned' && pinned ? pinned : null;
}

export function isGroupConstraint(group: { id?: string | null; code?: string | null }, pinnedKey: string | null): boolean {
  if (!pinnedKey) return false;
  const target = pinnedKey.toUpperCase();
  return (Boolean(group.code) && String(group.code).toUpperCase() === target)
    || (Boolean(group.id) && String(group.id).toUpperCase() === target);
}

/**
 * Load all active machine calendars from DB for a given date window.
 * Never hardcodes shifts, breaks, or holidays.
 */
export async function buildMachineCalendarMap(
  runner: DbRunner,
  baseDate: string,
  horizonDays: number,
  machineIds?: string[],
): Promise<{
  calendars: Map<string, MachineCalendar>;
  shiftsDef: ShiftDefinition[];
  holidays: number[];
  machinesRaw: Array<{
    id: string;
    code: string;
    name: string;
    machine_group_id: string;
    machine_group_code: string;
    machine_group_name: string;
    department_id: string | null;
    department_name: string | null;
    calendar_id: string;
    speed_factor: number;
    oee_pct: number;
    status: string;
    is_constraint: boolean;
  }>;
  downtimeRows: Array<{
    id: string;
    machine_id: string;
    reason: string;
    start_time: Date;
    end_time: Date;
    note: string | null;
  }>;
}> {
  const baseDateMs = Date.parse(`${baseDate}T00:00:00+05:30`);
  const endDateMs = baseDateMs + (horizonDays + 2) * 86_400_000;
  const endDateOnly = toIstDateOnly(new Date(endDateMs));

  // Sequential awaits so a single pg.PoolClient never runs overlapping queries.
  const rawSettings = await loadSettingsMap(runner);
  const mRes = await runner.query<{
    id: string;
    code: string;
    name: string;
    machine_group_id: string;
    machine_group_code: string;
    machine_group_name: string;
    department_id: string | null;
    department_name: string | null;
    calendar_id: string;
    speed_factor: string;
    oee_pct: string;
    status: string;
  }>(
    `SELECT m.id, m.code, m.name, m.machine_group_id,
            mg.code AS machine_group_code, mg.name AS machine_group_name,
            m.department_id, d.name AS department_name,
            m.calendar_id, m.speed_factor, m.oee_pct, m.status
       FROM machines m
       JOIN machine_groups mg ON mg.id = m.machine_group_id
       LEFT JOIN departments d ON d.id = m.department_id
      WHERE m.is_active = true
        ${machineIds && machineIds.length > 0 ? 'AND m.id = ANY($1::uuid[])' : ''}
      ORDER BY mg.code, m.code`,
    machineIds && machineIds.length > 0 ? [machineIds] : [],
  );
  const shRes = await runner.query<{ id: string; calendar_id: string; shift_code: string; weekday: number; start_time: string; end_time: string }>(
    `SELECT id, calendar_id, shift_code, weekday, start_time::text, end_time::text FROM shifts WHERE is_active = true`,
  );
  const brRes = await runner.query<{ shift_id: string; start_time: string; end_time: string; is_paid: boolean }>(
    `SELECT shift_id, break_start::text AS start_time, break_end::text AS end_time, paid AS is_paid
       FROM shift_breaks
      WHERE is_active = true
      ORDER BY break_start`,
  );
  const holRes = await runner.query<{ calendar_id: string | null; holiday_date: Date | string }>(
    `SELECT calendar_id, holiday_date FROM holidays WHERE is_active = true`,
  );
  const dtRes = await runner.query<{ id: string; machine_id: string; reason: string; start_time: Date; end_time: Date; note: string | null }>(
    `SELECT id, machine_id, reason, start_at AS start_time, end_at AS end_time, note
       FROM machine_downtime
      WHERE is_active = true AND end_at >= $1 AND start_at <= $2
      ORDER BY start_at`,
    [new Date(baseDateMs).toISOString(), new Date(endDateMs).toISOString()],
  );
  const exRes = await runner.query<{
    machine_id: string | null;
    machine_group_id: string | null;
    exception_date: Date | string;
    exception_type: string;
    start_time: string;
    end_time: string;
  }>(
    `SELECT machine_id, machine_group_id, exception_date, exception_type,
            start_time::text AS start_time, end_time::text AS end_time
       FROM calendar_exceptions
      WHERE is_active = true
        AND exception_date >= $1::date
        AND exception_date <= $2::date`,
    [baseDate, endDateOnly],
  );

  const pinnedConstraintKey = getPinnedConstraintKey(rawSettings);

  const breaksByShift = new Map<string, Array<[number, number]>>();
  for (const br of brRes.rows) {
    if (br.is_paid) continue;
    if (!breaksByShift.has(br.shift_id)) breaksByShift.set(br.shift_id, []);
    breaksByShift.get(br.shift_id)!.push([parseTimeStrToMin(br.start_time), parseTimeStrToMin(br.end_time)]);
  }

  // Group shifts by calendar_id
  const shiftsByCal = new Map<string, ShiftDefinition[]>();
  const globalShifts: ShiftDefinition[] = [];
  for (const sh of shRes.rows) {
    const startMin = parseTimeStrToMin(sh.start_time);
    let endMin = parseTimeStrToMin(sh.end_time);
    if (endMin <= startMin) endMin += 1440;
    const def: ShiftDefinition = {
      code: `${sh.calendar_id}:${sh.shift_code}:${sh.weekday}`,
      startMin,
      endMin,
      breaks: breaksByShift.get(sh.id) || [],
      weekdays: [sh.weekday],
    };
    if (!shiftsByCal.has(sh.calendar_id)) shiftsByCal.set(sh.calendar_id, []);
    shiftsByCal.get(sh.calendar_id)!.push(def);
    if (!globalShifts.some((g) => g.code === sh.shift_code && g.startMin === startMin && g.endMin === endMin)) {
      globalShifts.push({ code: sh.shift_code, startMin, endMin, breaks: def.breaks });
    }
  }

  const calendars = new Map<string, MachineCalendar>();
  const machinesRaw = mRes.rows.map((m) => ({
    ...m,
    speed_factor: Number(m.speed_factor || 1),
    oee_pct: Number(m.oee_pct || 100),
    is_constraint: isGroupConstraint({ id: m.machine_group_id, code: m.machine_group_code }, pinnedConstraintKey),
  }));

  for (const m of machinesRaw) {
    const calShifts = shiftsByCal.get(m.calendar_id) || [];
    const activeCodes = calShifts.map((s) => s.code);
    const holidays: number[] = [];
    for (const h of holRes.rows) {
      if (h.calendar_id === null || h.calendar_id === m.calendar_id) {
        const dStr = typeof h.holiday_date === 'string' ? h.holiday_date.slice(0, 10) : toIstDateOnly(h.holiday_date);
        const dayOff = Math.round((Date.parse(`${dStr}T00:00:00+05:30`) - baseDateMs) / 86_400_000);
        if (dayOff >= 0 && dayOff <= horizonDays) holidays.push(dayOff);
      }
    }
    const downtime: DowntimeWindow[] = [];
    for (const d of dtRes.rows) {
      if (d.machine_id !== m.id) continue;
      const sOff = Math.max(0, toMin(d.start_time, baseDateMs));
      const eOff = Math.max(0, toMin(d.end_time, baseDateMs));
      if (eOff <= sOff) continue;
      const sDay = Math.floor(sOff / 1440);
      const eDay = Math.floor((eOff - 1) / 1440);
      for (let day = sDay; day <= eDay; day++) {
        const ds = Math.max(0, sOff - day * 1440);
        const de = Math.min(1440, eOff - day * 1440);
        if (de > ds) downtime.push({ machineId: m.id, day, startMin: ds, endMin: de, reason: d.reason });
      }
    }
    const exceptions: CalendarException[] = [];
    for (const e of exRes.rows) {
      if (e.machine_id !== m.id && e.machine_group_id !== m.machine_group_id) continue;
      const exDateStr = typeof e.exception_date === 'string' ? e.exception_date.slice(0, 10) : toIstDateOnly(e.exception_date);
      const dayOff = Math.round((Date.parse(`${exDateStr}T00:00:00+05:30`) - baseDateMs) / 86_400_000);
      if (dayOff < 0 || dayOff > horizonDays) continue;
      const ds = parseTimeStrToMin(e.start_time);
      let de = parseTimeStrToMin(e.end_time);
      if (de <= ds) de += 1440;
      const exType: CalendarException['type'] = e.exception_type === 'Closed' ? 'Closed' : 'Extra time';
      if (de > 1440) {
        exceptions.push({ machineId: m.id, day: dayOff, startMin: ds, endMin: 1440, type: exType });
        if (dayOff + 1 <= horizonDays) {
          exceptions.push({ machineId: m.id, day: dayOff + 1, startMin: 0, endMin: de - 1440, type: exType });
        }
      } else if (de > ds) {
        exceptions.push({ machineId: m.id, day: dayOff, startMin: ds, endMin: de, type: exType });
      }
    }

    const calCfg: CalendarConfig = {
      baseDate,
      horizonDays,
      shifts: calShifts,
      holidays,
      downtime,
      exceptions,
    };
    const mInput: MachineInput = {
      id: m.id,
      group: m.machine_group_id,
      activeShifts: activeCodes,
      oee: m.oee_pct / 100,
      speedFactor: m.speed_factor,
      status: (m.status === 'Under maintenance' || m.status === 'Retired' ? m.status : 'Available'),
    };
    calendars.set(m.id, new MachineCalendar(mInput, calCfg, true));
  }

  const globalHolidaySet = new Set<number>();
  for (const h of holRes.rows) {
    const dStr = typeof h.holiday_date === 'string' ? h.holiday_date.slice(0, 10) : toIstDateOnly(h.holiday_date);
    const dayOff = Math.round((Date.parse(`${dStr}T00:00:00+05:30`) - baseDateMs) / 86_400_000);
    if (dayOff >= 0 && dayOff <= horizonDays && h.calendar_id === null) globalHolidaySet.add(dayOff);
  }
  return { calendars, shiftsDef: globalShifts, holidays: Array.from(globalHolidaySet).sort((a, b) => a - b), machinesRaw, downtimeRows: dtRes.rows };
}

/**
 * R17 (Section 5.4): Recompute predicted finish, late/at-risk flags, and alerts on Live (or specified scenario).
 * Runs quickly using pure SQL aggregation + engine computeBatchAtRiskR13.
 */
export async function recalculateLiveSchedule(
  scenarioId: string | null,
  trigger:
    | 'move' | 'lock' | 'assignment' | 'downtime' | 'leave' | 'stock'
    | 'progress' | 'order_change' | 'batch_change' | 'flag_change'
    | 'proposal_save' | 'auto_plan' | 'publish',
  runner: DbRunner = { query },
) {
  const targetScenario = scenarioId || (await getLiveScenarioId(runner));
  if (!targetScenario) return null;

  const settings = toSchedulerSettings(await loadSettingsMap(runner));
  const riskMin = settings.atRiskBufferHours * 60;

  const batchRows = await runner.query<{
    batch_id: string;
    due_date: Date | string;
    latest_end: Date | null;
    short_mat_cnt: number;
    short_op_cnt: number;
  }>(
    `SELECT b.id AS batch_id,
            b.due_date,
            MAX(os.planned_end) AS latest_end,
            (SELECT COUNT(*)::int FROM material_requirements mr WHERE mr.batch_id = b.id AND mr.is_active = true AND mr.status = 'Short') AS short_mat_cnt,
            (SELECT COUNT(*)::int FROM operations op2
               LEFT JOIN (SELECT operation_id, COUNT(*)::int AS cnt FROM assignments WHERE scenario_id = $1 AND is_active = true GROUP BY operation_id) a
                 ON a.operation_id = op2.id
              WHERE op2.batch_id = b.id AND op2.is_active = true AND op2.status <> 'Cancelled'
                AND COALESCE(a.cnt, 0) < op2.operators_needed) AS short_op_cnt
       FROM batches b
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       LEFT JOIN operations op ON op.batch_id = b.id AND op.is_active = true AND op.status <> 'Cancelled'
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
      WHERE b.is_active = true AND o.is_active = true AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')
      GROUP BY b.id, b.due_date`,
    [targetScenario],
  );

  const summaryBatches = batchRows.rows.map((r) => {
    const dueStr = typeof r.due_date === 'string' ? r.due_date.slice(0, 10) : toIstDateOnly(r.due_date);
    const dueEndMs = Date.parse(`${dueStr}T23:59:00+05:30`);
    const endMs = r.latest_end ? new Date(r.latest_end).getTime() : null;
    const isLate = endMs !== null && endMs > dueEndMs;
    const r13 = computeBatchAtRiskR13({
      isLate,
      plannedFinishMin: endMs !== null ? Math.round(endMs / 60_000) : null,
      dueEndMin: Math.round(dueEndMs / 60_000),
      atRiskBufferHours: settings.atRiskBufferHours,
      workingMinutesToDue: endMs !== null ? Math.round((dueEndMs - endMs) / 60_000) : null,
      hasShortMaterial: r.short_mat_cnt > 0,
      hasUnderstaffedOp: r.short_op_cnt > 0,
      bufferZone: isLate ? 'Red' : endMs !== null && dueEndMs - endMs < riskMin * 60_000 ? 'Yellow' : 'Green',
    });
    return {
      isLate,
      r13,
      bufferZone: (isLate ? 'Red' : r13.atRisk ? 'Yellow' : 'Green') as 'Green' | 'Yellow' | 'Red',
    };
  });

  const shortMatTotal = batchRows.rows.reduce((s, r) => s + Number(r.short_mat_cnt || 0), 0);
  const shortOpTotal = batchRows.rows.reduce((s, r) => s + Number(r.short_op_cnt || 0), 0);
  return buildR17Summary(trigger, summaryBatches, shortMatTotal, shortOpTotal);
}

/**
 * Shared schedule-move validator + saver (Section 5.4, 7.3, 7.5, 17.3, T01-T04, T07, T17).
 * Uses the exact same MachineCalendar working-time rules as the scheduler engine.
 */
export async function validateAndMoveOperationTx(
  client: pg.PoolClient,
  params: {
    operationId: string;
    scenarioId: string;
    machineId: string;
    plannedStartIso: string;
    force?: boolean;
    overrideFrozenReason?: string;
    expectedUpdatedAt?: string | null;
    userId: string;
    userRole: string;
    now?: Date;
    dryRun?: boolean;
  },
): Promise<{
  ok: true;
  operation_id: string;
  machine_id: string;
  planned_start: string;
  planned_end: string;
  warnings: RuleFailure[];
  downstream_violations: string[];
}> {
  const now = params.now ?? new Date();
  const settings = toSchedulerSettings(await loadSettingsMap(client));

  const opRes = await client.query<{
    id: string;
    batch_id: string;
    step_code: string;
    name: string;
    machine_group_id: string;
    needed_group_name: string;
    planned_minutes: number;
    setup_applied_min: number;
    waiting_min: number;
    input_qty: string;
    operators_needed: number;
    crew_json: unknown;
    status: string;
    actual_start: Date | null;
    order_id: string;
    job_id: string;
    order_no: string;
    order_status: string;
    updated_at: Date;
    prev_sched_id: string | null;
    prev_machine_id: string | null;
    prev_start: Date | null;
    prev_end: Date | null;
    prev_locked: boolean | null;
  }>(
    `SELECT op.id, op.batch_id, op.step_code, op.name, op.machine_group_id,
            mg.name AS needed_group_name,
            op.planned_minutes, op.setup_applied_min, op.waiting_min, op.input_qty,
            op.operators_needed, op.crew_json, op.status, op.actual_start,
            o.id AS order_id, j.id AS job_id, o.order_no, o.status AS order_status, op.updated_at,
            os.id AS prev_sched_id, os.machine_id AS prev_machine_id,
            os.planned_start AS prev_start, os.planned_end AS prev_end, os.locked AS prev_locked
       FROM operations op
       JOIN machine_groups mg ON mg.id = op.machine_group_id
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
      WHERE op.id = $1 AND op.is_active = true`,
    [params.operationId, params.scenarioId],
  );
  const op = opRes.rows[0];
  if (!op) throw new HttpError(404, 'not_found', 'Operation not found.');

  // Optimistic concurrency check (T17)
  if (params.expectedUpdatedAt) {
    const serverMs = new Date(op.updated_at).getTime();
    const clientMs = Date.parse(params.expectedUpdatedAt);
    if (!Number.isNaN(clientMs) && Math.abs(serverMs - clientMs) > 1000) {
      throw new HttpError(
        409,
        'stale_version',
        'This operation was changed by another user. Reload and try again.',
      );
    }
  }

  // Cannot move Running/Paused/Completed/Cancelled operations
  if (['Running', 'Paused', 'Completed', 'Cancelled'].includes(op.status)) {
    throw new HttpError(409, 'invalid_status', `Cannot move an operation with status ${op.status}.`);
  }

  // Target machine check + R5
  const machRes = await client.query<{
    id: string;
    code: string;
    name: string;
    machine_group_id: string;
    group_name: string;
    status: string;
    speed_factor: string;
    oee_pct: string;
  }>(
    `SELECT m.id, m.code, m.name, m.machine_group_id, mg.name AS group_name, m.status, m.speed_factor, m.oee_pct
       FROM machines m JOIN machine_groups mg ON mg.id = m.machine_group_id
      WHERE m.id = $1 AND m.is_active = true`,
    [params.machineId],
  );
  const mach = machRes.rows[0];
  if (!mach) throw new HttpError(404, 'not_found', 'Target machine not found.');
  if (mach.status !== 'Available') {
    throw new HttpError(409, 'R4', `${mach.name} is ${mach.status} and cannot take scheduled work.`);
  }
  if (mach.machine_group_id !== op.machine_group_id) {
    throw new HttpError(409, 'R5', MOVE_MESSAGES.R5(op.needed_group_name, mach.name, mach.group_name));
  }

  // Snap start time & check R18 (past)
  const rawStart = new Date(params.plannedStartIso);
  if (Number.isNaN(rawStart.getTime())) {
    throw new HttpError(422, 'validation_error', 'Invalid start date and time.');
  }
  const snappedStart = snapToMinutes(rawStart, settings.snapMinutes, 'round');
  const nowSnapped = snapToMinutes(now, settings.snapMinutes, 'floor');
  if (!op.actual_start && snappedStart.getTime() < nowSnapped.getTime()) {
    throw new HttpError(409, 'R18', MOVE_MESSAGES.R18());
  }

  // Check R9 (frozen window)
  const frozenEndMs = now.getTime() + settings.frozenWindowHours * 3_600_000;
  const insideFrozenNew = snappedStart.getTime() < frozenEndMs;
  const insideFrozenOld = op.prev_start ? new Date(op.prev_start).getTime() < frozenEndMs : false;
  if (insideFrozenNew || insideFrozenOld) {
    const canOverride = params.userRole === 'Supervisor' || params.userRole === 'Admin';
    const reason = (params.overrideFrozenReason || '').trim();
    if (!canOverride || reason.length < 5) {
      throw new HttpError(
        409,
        'R9',
        MOVE_MESSAGES.R9(settings.frozenWindowHours),
      );
    }
    if (!params.dryRun) {
      const uRes = await client.query<{ name: string }>(`SELECT name FROM users WHERE id = $1`, [params.userId]);
      const userName = uRes.rows[0]?.name || 'Supervisor';
      await client.query(
        `INSERT INTO alerts (alert_type, entity_key, severity, order_id, job_id, machine_id, operation_id, message, created_by, updated_by)
         VALUES ('A09', $1, 'Info', $2, $3, $4, $5, $6, $7, $7)
         ON CONFLICT (alert_type, entity_key) WHERE is_active = true AND resolved_at IS NULL AND entity_key IS NOT NULL
         DO UPDATE SET message = EXCLUDED.message, updated_at = now(), updated_by = $7`,
        [`frozen:${op.id}`, op.order_id, op.job_id, mach.id, op.id, ALERT_MESSAGES.A09(userName, op.name, reason), params.userId],
      );
    }
  }

  // R3 & R6 via engine MachineCalendar
  const baseDate = toIstDateOnly(new Date(snappedStart.getTime() - 86_400_000));
  const baseDateMs = Date.parse(`${baseDate}T00:00:00+05:30`);
  const { calendars } = await buildMachineCalendarMap(client, baseDate, 30, [mach.id]);
  const mCal = calendars.get(mach.id);
  const startMin = toMin(snappedStart, baseDateMs);
  const rawWorkMin = Math.max(1, op.planned_minutes || 1);
  const machineMin = Math.ceil(rawWorkMin / Math.max(0.01, Number(mach.speed_factor || 1)) / Math.max(0.01, Number(mach.oee_pct || 100) / 100));

  let plannedStart = snappedStart;
  let plannedEnd = new Date(snappedStart.getTime() + machineMin * 60_000);

  if (mCal && mCal.workingMinutes(0, 30 * 1440) > 0) {
    const nextWorkMin = mCal.nextWork(startMin);
    if (Number.isFinite(nextWorkMin) && nextWorkMin > startMin) {
      throw new HttpError(409, 'R3', MOVE_MESSAGES.R3(formatIstDateTimeShort(fromMin(nextWorkMin, baseDateMs))));
    }
    const endMin = mCal.advance(startMin, machineMin);
    if (!Number.isFinite(endMin)) {
      throw new HttpError(409, 'R3', 'Operation does not fit inside available working time.');
    }
    plannedEnd = fromMin(endMin, baseDateMs);
  }

  // R2: check machine overlap in this scenario
  const overlapRes = await client.query<{ order_no: string; planned_start: Date; planned_end: Date }>(
    `SELECT o.order_no, os.planned_start, os.planned_end
       FROM operation_schedules os
       JOIN operations op2 ON op2.id = os.operation_id
       JOIN batches b2 ON b2.id = op2.batch_id
       JOIN jobs j2 ON j2.id = b2.job_id
       JOIN order_lines ol2 ON ol2.id = j2.order_line_id
       JOIN orders o ON o.id = ol2.order_id
      WHERE os.scenario_id = $1
        AND os.machine_id = $2
        AND os.operation_id <> $3
        AND os.is_active = true
        AND tstzrange(os.planned_start, os.planned_end, '[)') && tstzrange($4::timestamptz, $5::timestamptz, '[)')
      LIMIT 1`,
    [params.scenarioId, mach.id, op.id, plannedStart.toISOString(), plannedEnd.toISOString()],
  );
  if (overlapRes.rows[0]) {
    throw new HttpError(409, 'R2', MOVE_MESSAGES.R2(overlapRes.rows[0].order_no, mach.name));
  }

  // R1a–R1f predecessor links
  const predRes = await client.query<{
    link_type: string;
    lag_min: number;
    lag_basis: string;
    transfer_qty: string | null;
    transfer_pct: string | null;
    ff_lag_min: string | null;
    pred_name: string;
    pred_qty: string;
    pred_start: Date | null;
    pred_end: Date | null;
  }>(
    `SELECT olk.link_type, olk.lag_min, olk.lag_basis, olk.transfer_qty, olk.transfer_pct, olk.ff_lag_min,
            p.name AS pred_name, p.input_qty AS pred_qty,
            ps.planned_start AS pred_start, ps.planned_end AS pred_end
       FROM operation_links olk
       JOIN operations p ON p.id = olk.predecessor_operation_id
       LEFT JOIN operation_schedules ps ON ps.operation_id = p.id AND ps.scenario_id = $2 AND ps.is_active = true
      WHERE olk.successor_operation_id = $1 AND olk.is_active = true AND p.is_active = true`,
    [op.id, params.scenarioId],
  );
  for (const lk of predRes.rows) {
    if (!lk.pred_start || !lk.pred_end) continue;
    const lagMs = Number(lk.lag_min || 0) * 60_000;
    const predStartMs = new Date(lk.pred_start).getTime();
    const predEndMs = new Date(lk.pred_end).getTime();
    if (lk.link_type === 'FS') {
      if (plannedStart.getTime() < predEndMs + lagMs) {
        throw new HttpError(409, 'R1a', MOVE_MESSAGES.R1a(lk.pred_name, formatIstDateTimeShort(new Date(predEndMs + lagMs))));
      }
    } else if (lk.link_type === 'SS') {
      if (plannedStart.getTime() < predStartMs + lagMs) {
        throw new HttpError(409, 'R1b', MOVE_MESSAGES.R1b(lk.pred_name, formatIstDateTimeShort(new Date(predStartMs + lagMs))));
      }
    } else if (lk.link_type === 'FF') {
      if (plannedEnd.getTime() < predEndMs + lagMs) {
        throw new HttpError(409, 'R1c', MOVE_MESSAGES.R1c(lk.pred_name, formatIstDateTimeShort(new Date(predEndMs + lagMs))));
      }
    } else if (lk.link_type === 'OVERLAP' || lk.link_type === 'SS_FF') {
      const predDurMs = Math.max(60_000, predEndMs - predStartMs);
      const predQty = Math.max(1, Number(lk.pred_qty || 1));
      const tQty = lk.transfer_qty ? Number(lk.transfer_qty) : lk.transfer_pct ? (predQty * Number(lk.transfer_pct)) / 100 : 1;
      const frac = Math.min(1, Math.max(0, tQty / predQty));
      const earliestStartMs = predStartMs + frac * predDurMs + lagMs;
      if (plannedStart.getTime() < earliestStartMs - 60_000) {
        const arrived = Math.floor(((Math.max(0, plannedStart.getTime() - predStartMs)) / predDurMs) * predQty);
        throw new HttpError(
          409,
          'R1d',
          MOVE_MESSAGES.R1d(arrived, lk.pred_name, formatIstDateTimeShort(plannedStart), formatIstDateTimeShort(new Date(earliestStartMs))),
        );
      }
      if (lk.link_type === 'SS_FF' && lk.ff_lag_min !== null) {
        const minEndMs = predEndMs + Math.ceil(Number(lk.ff_lag_min)) * 60_000;
        if (plannedEnd.getTime() < minEndMs - 60_000) {
          throw new HttpError(409, 'R1f', MOVE_MESSAGES.R1f(lk.pred_name, formatIstDateTimeShort(new Date(minEndMs))));
        }
      }
    }
  }

  // R1a–R1f successor links: a move must not break any link to a following operation.
  const succRes = await client.query<{
    id: string;
    name: string;
    link_type: string;
    lag_min: number;
    transfer_qty: string | null;
    transfer_pct: string | null;
    ff_lag_min: string | null;
    planned_start: Date | null;
    planned_end: Date | null;
  }>(
    `SELECT s.id, s.name, olk.link_type, olk.lag_min, olk.transfer_qty, olk.transfer_pct, olk.ff_lag_min,
            ss.planned_start, ss.planned_end
       FROM operation_links olk
       JOIN operations s ON s.id = olk.successor_operation_id
       LEFT JOIN operation_schedules ss ON ss.operation_id = s.id AND ss.scenario_id = $2 AND ss.is_active = true
      WHERE olk.predecessor_operation_id = $1 AND olk.is_active = true AND s.is_active = true`,
    [op.id, params.scenarioId],
  );
  const succViolation = checkSuccessorLinkViolations({
    opName: op.name,
    opInputQty: Math.max(1, Number(op.input_qty || 1)),
    plannedStartMs: plannedStart.getTime(),
    plannedEndMs: plannedEnd.getTime(),
    links: succRes.rows.map((s) => ({
      id: s.id,
      succName: s.name,
      linkType: s.link_type,
      lagMin: Number(s.lag_min || 0),
      transferQty: s.transfer_qty !== null ? Number(s.transfer_qty) : null,
      transferPct: s.transfer_pct !== null ? Number(s.transfer_pct) : null,
      ffLagMin: s.ff_lag_min !== null ? Number(s.ff_lag_min) : null,
      succStartMs: s.planned_start ? new Date(s.planned_start).getTime() : null,
      succEndMs: s.planned_end ? new Date(s.planned_end).getTime() : null,
    })),
  });
  if (succViolation) {
    throw new HttpError(409, succViolation.code, succViolation.message);
  }

  // Soft rules R7 & R8
  const warnings: RuleFailure[] = [];
  const matShortRes = await client.query<{ item_name: string; required_qty: string; allocated_qty: string; uom: string }>(
    `SELECT i.name AS item_name, mr.required_qty, mr.allocated_qty, i.uom
       FROM material_requirements mr
       JOIN items i ON i.id = mr.rm_item_id
      WHERE mr.batch_id = $1 AND mr.step_code = $2 AND mr.is_active = true AND mr.status = 'Short'
      LIMIT 1`,
    [op.batch_id, op.step_code],
  );
  if (matShortRes.rows[0]) {
    const ms = matShortRes.rows[0];
    warnings.push({
      code: 'R8',
      soft: true,
      message: MOVE_MESSAGES.R8(ms.item_name, Number(ms.required_qty), ms.uom, Number(ms.allocated_qty)),
    });
  }

  const assignedCntRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM assignments WHERE operation_id = $1 AND scenario_id = $2 AND is_active = true`,
    [op.id, params.scenarioId],
  );
  const assignedCnt = Number(assignedCntRes.rows[0]?.cnt || 0);
  if (op.operators_needed > 0 && assignedCnt < op.operators_needed && settings.operatorMode === 'Named') {
    warnings.push({
      code: 'R7',
      soft: true,
      message: MOVE_MESSAGES.R7('Operator', 1, op.operators_needed - assignedCnt),
    });
  }

  if (warnings.length > 0 && !params.force) {
    throw new HttpError(409, warnings[0].code, warnings[0].message, { soft: true, warnings });
  }

  const downstreamViolations: string[] = [];

  if (!params.dryRun) {
    if (op.prev_sched_id) {
      await client.query(
        `UPDATE operation_schedules
            SET machine_id = $2, planned_start = $3, planned_end = $4, updated_at = now(), updated_by = $5
          WHERE id = $1`,
        [op.prev_sched_id, mach.id, plannedStart.toISOString(), plannedEnd.toISOString(), params.userId],
      );
    } else {
      await client.query(
        `INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end, locked, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, false, $6, $6)`,
        [op.id, params.scenarioId, mach.id, plannedStart.toISOString(), plannedEnd.toISOString(), params.userId],
      );
    }
    await client.query(
      `UPDATE operations
          SET status = CASE WHEN status = 'Unscheduled' THEN 'Scheduled' ELSE status END,
              plan_source = 'manual', planned_by = $2, planned_at = now(),
              updated_at = now(), updated_by = $2
        WHERE id = $1`,
      [op.id, params.userId],
    );
    if (warnings.length > 0 && params.force) {
      const uRes = await client.query<{ name: string }>(`SELECT name FROM users WHERE id = $1`, [params.userId]);
      const userName = uRes.rows[0]?.name || 'Planner';
      for (const w of warnings) {
        await client.query(
          `INSERT INTO alerts (alert_type, entity_key, severity, order_id, job_id, machine_id, operation_id, message, created_by, updated_by)
           VALUES ('A08', $1, 'Info', $2, $3, $4, $5, $6, $7, $7)
           ON CONFLICT (alert_type, entity_key) WHERE is_active = true AND resolved_at IS NULL AND entity_key IS NOT NULL
           DO UPDATE SET message = EXCLUDED.message, updated_at = now(), updated_by = $7`,
          [`forced:${op.id}:${w.code}`, op.order_id, op.job_id, mach.id, op.id, ALERT_MESSAGES.A08(userName, op.name, w.message), params.userId],
        );
      }
    }
    await writeAuditLog(
      {
        userId: params.userId,
        entity: 'operation_schedule',
        entityId: op.id,
        action: 'Schedule',
        before: op.prev_sched_id
          ? { machine_id: op.prev_machine_id, planned_start: op.prev_start, planned_end: op.prev_end }
          : null,
        after: { machine_id: mach.id, planned_start: plannedStart.toISOString(), planned_end: plannedEnd.toISOString(), forced: Boolean(params.force) },
      },
      client,
    );
  }

  return {
    ok: true,
    operation_id: op.id,
    machine_id: mach.id,
    planned_start: plannedStart.toISOString(),
    planned_end: plannedEnd.toISOString(),
    warnings,
    downstream_violations: downstreamViolations,
  };
}

/**
 * Load ScheduleInput for the pure TS scheduler engine from DB (zero hardcoded shifts/machines/products).
 */
export async function buildEngineInputForScenario(
  runner: DbRunner,
  scenarioId: string,
  baseDate: string,
  scopeOpIds?: string[],
  now: Date = new Date(),
): Promise<{
  input: ScheduleInput;
  baseDateMs: number;
  opIdByJobStep: Map<string, string>;
  fixedOps: FixedOperation[];
  machineNameById: Map<string, string>;
}> {
  const settingsRaw = await loadSettingsMap(runner);
  const settings = toSchedulerSettings(settingsRaw);
  const horizonDays = Math.max(14, settings.planningHorizonDays || 28);
  const baseDateMs = Date.parse(`${baseDate}T00:00:00+05:30`);

  const { machinesRaw, shiftsDef, holidays, downtimeRows } = await buildMachineCalendarMap(runner, baseDate, horizonDays);
  const machineNameById = new Map(machinesRaw.map((m) => [m.id, m.name]));

  // Sequential awaits so a single pg.PoolClient never runs overlapping queries.
  const skRes = await runner.query<{ id: string; code: string }>(`SELECT id, code FROM skills WHERE is_active = true`);
  const poolRes = await runner.query<{ skill_id: string; shift_code: string; headcount: number }>(`SELECT skill_id, shift_code, headcount FROM skill_pool_headcounts WHERE is_active = true`);
  const opsRes = await runner.query<{
    op_id: string;
    batch_id: string;
    batch_code: string;
    batch_qty: string;
    batch_due: Date | string;
    step_code: string;
    routing_seq: number;
    op_name: string;
    machine_group_id: string;
    planned_minutes: number;
    setup_applied_min: number;
    setup_family: string | null;
    input_qty: string;
    output_qty: string;
    status: string;
    order_id: string;
    order_no: string;
    order_priority: string;
    customer_id: string;
    customer_priority: string | null;
    confirmed_at: Date | null;
    item_id: string;
    machine_id: string | null;
    planned_start: Date | null;
    planned_end: Date | null;
    locked: boolean | null;
  }>(
    `SELECT op.id AS op_id, b.id AS batch_id, b.batch_code, b.qty AS batch_qty, b.due_date AS batch_due,
            op.step_code, op.routing_seq, op.name AS op_name, op.machine_group_id,
            op.planned_minutes, op.setup_applied_min, op.setup_family,
            op.input_qty, op.output_qty, op.status,
            o.id AS order_id, o.order_no, o.priority AS order_priority,
            o.customer_id, c.priority_class AS customer_priority, o.confirmed_at,
            ol.item_id,
            os.machine_id, os.planned_start, os.planned_end, os.locked
       FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       JOIN customers c ON c.id = o.customer_id
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
      WHERE op.is_active = true AND b.is_active = true AND o.is_active = true
        AND op.status <> 'Cancelled'
        AND o.status IN ('Confirmed', 'Released', 'In production')`,
    [scenarioId],
  );
  const linksRes = await runner.query<{
    batch_id: string;
    pred_id: string;
    succ_id: string;
    link_type: string;
    lag_min: number;
    transfer_qty: string | null;
    transfer_pct: string | null;
    ff_lag_min: string | null;
    release_set_qty: string | null;
  }>(
    `SELECT batch_id, predecessor_operation_id AS pred_id, successor_operation_id AS succ_id,
            link_type, lag_min, transfer_qty, transfer_pct, ff_lag_min, release_set_qty
       FROM operation_links WHERE is_active = true`,
  );
  const stockRes = await runner.query<{ item_id: string; code: string; on_hand: string }>(
    `SELECT sb.item_id, i.code, SUM(sb.on_hand_qty)::text AS on_hand
       FROM stock_balances sb JOIN items i ON i.id = sb.item_id
      WHERE sb.is_active = true GROUP BY sb.item_id, i.code`,
  );
  const poRes = await runner.query<{ code: string; qty: string; expected_date: Date | string }>(
    `SELECT i.code, pr.qty, pr.expected_date
       FROM purchase_receipts_expected pr JOIN items i ON i.id = pr.item_id
      WHERE pr.is_active = true AND pr.status = 'Open'`,
  );

  const machines: MachineInput[] = machinesRaw.map((m) => ({
    id: m.id,
    group: m.machine_group_id,
    activeShifts: shiftsDef.map((s) => s.code),
    oee: Math.max(0.01, m.oee_pct / 100),
    speedFactor: Math.max(0.01, m.speed_factor),
    status: m.status === 'Under maintenance' || m.status === 'Retired' ? m.status : 'Available',
  }));

  const skills: SkillPoolInput[] = skRes.rows.map((sk) => {
    const capacityByShift: Record<string, number> = {};
    for (const p of poolRes.rows.filter((x) => x.skill_id === sk.id)) {
      capacityByShift[p.shift_code] = Number(p.headcount || 0);
    }
    return { skill: sk.code, capacityByShift };
  });

  const availMachinesByGroup = new Map<string, string[]>();
  for (const m of machines) {
    if (m.status !== 'Available') continue;
    if (!availMachinesByGroup.has(m.group)) availMachinesByGroup.set(m.group, []);
    availMachinesByGroup.get(m.group)!.push(m.id);
  }

  const scopeSet = scopeOpIds && scopeOpIds.length > 0 ? new Set(scopeOpIds) : null;
  const nowMin = Math.max(0, toMin(now, baseDateMs));
  const frozenMin = nowMin + settings.frozenWindowHours * 60;

  const opIdByJobStep = new Map<string, string>();
  const opNoById = new Map<string, number>();
  const opsByBatch = new Map<string, typeof opsRes.rows>();
  for (const row of opsRes.rows) {
    if (!opsByBatch.has(row.batch_id)) opsByBatch.set(row.batch_id, []);
    opsByBatch.get(row.batch_id)!.push(row);
    opNoById.set(row.op_id, row.routing_seq);
  }

  const routing: RoutingStepInput[] = [];
  const orders: OrderLineInput[] = [];
  const fixedOps: FixedOperation[] = [];

  const linksByBatchAndSucc = new Map<string, typeof linksRes.rows>();
  for (const lk of linksRes.rows) {
    const key = `${lk.batch_id}|${lk.succ_id}`;
    const arr = linksByBatchAndSucc.get(key);
    if (arr) arr.push(lk);
    else linksByBatchAndSucc.set(key, [lk]);
  }

  for (const [batchId, bOps] of opsByBatch.entries()) {
    const sample = bOps[0];
    const prodKey = `BATCH:${batchId}`;
    const dueStr = typeof sample.batch_due === 'string' ? sample.batch_due.slice(0, 10) : toIstDateOnly(sample.batch_due);
    const dueDay = Math.max(0, Math.round((Date.parse(`${dueStr}T00:00:00+05:30`) - baseDateMs) / 86_400_000));

    orders.push({
      orderLine: batchId,
      orderId: sample.order_no,
      customer: sample.customer_id,
      productId: prodKey,
      qty: Math.max(1, Number(sample.batch_qty || 1)),
      dueDay,
      priority: mapPriorityClass(sample.customer_priority),
      orderPriority: (['Urgent', 'High', 'Normal', 'Low'].includes(sample.order_priority)
        ? sample.order_priority
        : 'Normal') as OrderPriorityLevel,
      confirmedAtMin: sample.confirmed_at ? Math.max(0, toMin(sample.confirmed_at, baseDateMs)) : 0,
    });

    for (const op of bOps) {
      const opNo = op.routing_seq;
      opIdByJobStep.set(`${batchId}|${opNo}`, op.op_id);
      const inLinks = linksByBatchAndSucc.get(`${batchId}|${op.op_id}`) || [];
      const preds = inLinks.map((l) => opNoById.get(l.pred_id)).filter((n): n is number => n !== undefined);
      const firstLink = inLinks[0];
      const runPerUnit = Math.max(0.01, (op.planned_minutes - op.setup_applied_min) / Math.max(1, Number(op.input_qty || sample.batch_qty || 1)));
      routing.push({
        productId: prodKey,
        opNo,
        name: op.op_name,
        group: op.machine_group_id,
        eligibleMachines: availMachinesByGroup.get(op.machine_group_id) || [],
        setupMin: Math.max(0, op.setup_applied_min || 0),
        repeatSetupMin: Math.max(0, Math.floor((op.setup_applied_min || 0) / 2)),
        runMinPerUnit: runPerUnit,
        yieldPct: 1,
        predecessors: preds,
        relation: !firstLink ? 'Start' : (firstLink.link_type as RoutingStepInput['relation']),
        links: inLinks.map((l) => ({
          predecessorOp: opNoById.get(l.pred_id) || 0,
          relation: l.link_type as RoutingStepInput['relation'],
          lagMin: l.lag_min || 0,
          transferBatch: l.transfer_qty ? Number(l.transfer_qty) : undefined,
          ffLagMin: l.ff_lag_min ? Number(l.ff_lag_min) : undefined,
          releaseSetQty: l.release_set_qty ? Number(l.release_set_qty) : undefined,
        })).filter((l) => l.predecessorOp > 0),
        transferBatch: firstLink?.transfer_qty ? Number(firstLink.transfer_qty) : undefined,
        ffLagMin: firstLink?.ff_lag_min ? Number(firstLink.ff_lag_min) : undefined,
        releaseSetQty: firstLink?.release_set_qty ? Number(firstLink.release_set_qty) : undefined,
        setupFamily: op.setup_family || undefined,
      });

      const isPinned =
        Boolean(op.machine_id && op.planned_start && op.planned_end) &&
        (op.locked === true ||
          ['Running', 'Paused', 'Completed'].includes(op.status) ||
          (op.planned_start ? toMin(op.planned_start, baseDateMs) < frozenMin : false) ||
          (scopeSet !== null && !scopeSet.has(op.op_id)));

      if (isPinned && op.machine_id && op.planned_start && op.planned_end) {
        const fixedStatus: FixedOperation['status'] =
          op.status === 'Running' || op.status === 'Paused' || op.status === 'Completed' || op.status === 'Scheduled'
            ? op.status
            : undefined;
        fixedOps.push({
          jobId: batchId,
          opNo,
          machineId: op.machine_id,
          start: Math.max(0, toMin(op.planned_start, baseDateMs)),
          end: Math.max(1, toMin(op.planned_end, baseDateMs)),
          locked: Boolean(op.locked),
          frozen: op.planned_start ? toMin(op.planned_start, baseDateMs) < frozenMin : false,
          status: fixedStatus,
        });
      }
    }
  }

  const downtime: DowntimeWindow[] = [];
  for (const d of downtimeRows) {
    const sOff = Math.max(0, toMin(d.start_time, baseDateMs));
    const eOff = Math.max(0, toMin(d.end_time, baseDateMs));
    if (eOff <= sOff) continue;
    const sDay = Math.floor(sOff / 1440);
    const eDay = Math.floor((eOff - 1) / 1440);
    for (let day = sDay; day <= eDay; day++) {
      const ds = Math.max(0, sOff - day * 1440);
      const de = Math.min(1440, eOff - day * 1440);
      if (de > ds) downtime.push({ machineId: d.machine_id, day, startMin: ds, endMin: de, reason: d.reason });
    }
  }

  const stock: StockItem[] = stockRes.rows.map((s) => {
    const po = poRes.rows.find((p) => p.code === s.code);
    let poDueDay: number | null = null;
    if (po) {
      const poDateStr = typeof po.expected_date === 'string' ? po.expected_date.slice(0, 10) : toIstDateOnly(po.expected_date);
      poDueDay = Math.max(0, Math.round((Date.parse(`${poDateStr}T00:00:00+05:30`) - baseDateMs) / 86_400_000));
    }
    return {
      materialCode: s.code,
      available: Number(s.on_hand || 0),
      openPoQty: po ? Number(po.qty || 0) : null,
      poDueDay,
      poDueTimeMin: po ? 480 : null,
    };
  });

  let pinnedConstraintGroup: string | null = null;
  if (settingsRaw.constraint_mode === 'Pinned') {
    const rawKey = String(settingsRaw.constraint_pinned_resource || '');
    if (rawKey.startsWith('group:')) {
      const grpCode = rawKey.slice(6);
      const grpRes = await runner.query<{ id: string }>(
        `SELECT id FROM machine_groups WHERE is_active = true AND UPPER(code) = UPPER($1) LIMIT 1`,
        [grpCode],
      );
      pinnedConstraintGroup = grpRes.rows[0]?.id ?? null;
    }
  }

  const input: ScheduleInput = {
    calendar: {
      baseDate,
      horizonDays,
      shifts: shiftsDef.length > 0 ? shiftsDef : [],
      holidays,
      downtime,
    },
    settings,
    machines,
    skills,
    routing,
    crew: [],
    bom: [],
    stock,
    committedLoad: [],
    orders,
    pinnedConstraintGroup,
  };

  return { input, baseDateMs, opIdByJobStep, fixedOps, machineNameById };
}

/**
 * Execute Auto-plan (Sections 7.7, 9.2, 15.1, T19, T82, T83) using the pure TS engine.
 * Returns preview results (nothing written until Apply!).
 */
export async function executeAutoPlanComputation(
  scenarioId: string,
  opts: {
    scope: 'all' | 'late_only' | 'group' | 'machine' | 'order';
    machineId?: string;
    groupId?: string;
    orderNo?: string;
    allowMoveGroup?: boolean;
    timeLimitSec?: number;
    now?: Date;
  },
  userId: string,
) {
  const effectiveNow = opts.now ?? new Date();
  const baseDate = toIstDateOnly(effectiveNow);
  const baseDateMs = Date.parse(`${baseDate}T00:00:00+05:30`);

  // Determine scope op IDs
  const whereClauses = [`op.is_active = true`, `op.status NOT IN ('Cancelled', 'Running', 'Paused', 'Completed')`, `o.status IN ('Confirmed', 'Released', 'In production')`];
  const params: unknown[] = [scenarioId];
  if (opts.scope === 'machine' && opts.machineId) {
    params.push(opts.machineId);
    whereClauses.push(`os.machine_id = $${params.length}`);
  } else if (opts.scope === 'group' && opts.groupId) {
    params.push(opts.groupId);
    whereClauses.push(`op.machine_group_id = $${params.length}`);
  } else if (opts.scope === 'order' && opts.orderNo) {
    params.push(opts.orderNo.toUpperCase());
    whereClauses.push(`UPPER(o.order_no) = $${params.length}`);
  } else if (opts.scope === 'late_only') {
    whereClauses.push(`(os.planned_end IS NULL OR os.planned_end > (b.due_date::text || 'T23:59:00+05:30')::timestamptz)`);
  }

  const scopeRes = await query<{ id: string }>(
    `SELECT op.id FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
      WHERE ${whereClauses.join(' AND ')} AND COALESCE(os.locked, false) = false`,
    params,
  );
  const scopeIds = scopeRes.rows.map((r) => r.id);

  // Capture before metrics
  const beforeR17 = await recalculateLiveSchedule(scenarioId, 'auto_plan');

  if (scopeIds.length === 0 || scopeRes.rows.length === 0) {
    return {
      placements: [],
      before: {
        late_ops: beforeR17?.lateBatches ?? 0,
        late_orders: beforeR17?.lateBatches ?? 0,
        on_time_pct: 100,
        setup_minutes: 0,
        unscheduled: 0,
        material_short: beforeR17?.shortMaterialOps ?? 0,
        operators_short: beforeR17?.understaffedOps ?? 0,
        avg_load_pct: 0,
      },
      after: {
        late_ops: beforeR17?.lateBatches ?? 0,
        late_orders: beforeR17?.lateBatches ?? 0,
        on_time_pct: 100,
        setup_minutes: 0,
        unscheduled: 0,
        material_short: beforeR17?.shortMaterialOps ?? 0,
        operators_short: beforeR17?.understaffedOps ?? 0,
        avg_load_pct: 0,
      },
      fallback_used: null,
      note: 'No eligible operations to plan.',
      toast: 'No eligible operations to plan.',
      plan_run_id: null,
    };
  }

  const { input, opIdByJobStep, fixedOps } = await buildEngineInputForScenario(
    { query },
    scenarioId,
    baseDate,
    scopeIds,
    effectiveNow,
  );

  // Check if any calendar has shifts — otherwise fallback gracefully
  const timeLimitSec = Math.max(1, Number(opts.timeLimitSec || (await getNumberSetting({ query }, 'optimiser_time_limit_sec', 30))));
  const startWallMs = Date.now();
  const seed = 42;
  let fallbackUsed: string | null = null;
  let chosenJobs: ReturnType<typeof planWithDbr>['jobs'] = [];
  let dbrConstraintGroupId: string | null = null;
  let dbrBuffers: ReturnType<typeof planWithDbr>['buffers'] = [];
  let dbrRelease: Record<string, number> = {};

  try {
    if (input.calendar.shifts.length === 0 || input.orders.length === 0) {
      fallbackUsed = 'G1';
    } else {
      const dbr = planWithDbr(input, { fixedOps, rule: 'R14', oeeOn: true });
      chosenJobs = dbr.jobs;
      dbrConstraintGroupId = dbr.constraintGroup;
      dbrBuffers = dbr.buffers;
      dbrRelease = dbr.ropeRelease;
      const elapsedSec = (Date.now() - startWallMs) / 1000;
      if (elapsedSec < Math.max(0.5, timeLimitSec * 0.5) && input.orders.length <= 80 && dbr.jobs.length > 0) {
        const ls = runLocalSearch(input, { fixedOps, rule: 'R14', oeeOn: true, maxIterations: 25 });
        if (ls.objective.total < dbr.objective.total - 1e-6) {
          chosenJobs = ls.jobs;
          dbrRelease = ropeGates(input, ls).release;
        }
      } else if (elapsedSec >= timeLimitSec) {
        fallbackUsed = 'G1';
      }
    }
  } catch {
    fallbackUsed = 'G1';
    const quick = plan(input, { fixedOps, rule: 'R14', oeeOn: true });
    chosenJobs = quick.jobs;
    dbrRelease = ropeGates(input, quick).release;
  }

  const placements: Array<{
    operation_id: string;
    machine_id: string;
    planned_start: string;
    planned_end: string;
  }> = [];
  const scopeIdSet = new Set(scopeIds);
  for (const job of chosenJobs) {
    for (const [opNoStr, op] of Object.entries(job.ops)) {
      if (!op.machine || op.start === null || op.end === null) continue;
      const opId = opIdByJobStep.get(`${job.id}|${opNoStr}`);
      if (!opId || !scopeIdSet.has(opId)) continue;
      const sDate = fromMin(op.start, baseDateMs);
      const eDate = fromMin(op.end, baseDateMs);
      if (eDate.getTime() <= sDate.getTime()) continue;
      placements.push({
        operation_id: opId,
        machine_id: op.machine,
        planned_start: sDate.toISOString(),
        planned_end: eDate.toISOString(),
      });
    }
  }

  const validBatchIds = new Set(input.orders.map((o) => o.orderLine));
  const batchReleases = Object.entries(dbrRelease)
    .filter(([batchId]) => validBatchIds.has(batchId))
    .map(([batchId, relMin]) => ({
      batch_id: batchId,
      planned_release_date: fromMin(relMin, baseDateMs).toISOString(),
    }));

  let constraintGroupKey: string | null = null;
  if (dbrConstraintGroupId) {
    const cgRes = await query<{ code: string }>(`SELECT code FROM machine_groups WHERE id = $1`, [dbrConstraintGroupId]);
    if (cgRes.rows[0]?.code) constraintGroupKey = `group:${cgRes.rows[0].code}`;
  }
  const bufferZones = {
    Green: dbrBuffers.filter((b) => b.zone === 'Green').length,
    Yellow: dbrBuffers.filter((b) => b.zone === 'Yellow').length,
    Red: dbrBuffers.filter((b) => b.zone === 'Red').length,
  };

  const inputHash = computeInputHash(input);
  const runRow = await query<{ id: string }>(
    `INSERT INTO plan_runs (engine_version, input_hash, seed, parameters, gates, fallback_used, created_by, updated_by)
     VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $7) RETURNING id`,
    [
      ENGINE_VERSION,
      inputHash,
      seed,
      JSON.stringify({ scope: opts.scope, machineId: opts.machineId, groupId: opts.groupId, orderNo: opts.orderNo, timeLimitSec }),
      JSON.stringify({ G1: fallbackUsed ? 'fallback' : 'ok', constraint_group: constraintGroupKey, buffer_zones: bufferZones }),
      fallbackUsed,
      userId,
    ],
  );

  // Estimate after late count using placements against batch due dates
  const lateAfter = chosenJobs.filter((j) => {
    const ends = Object.values(j.ops).map((o) => o.end).filter((x): x is number => x !== null);
    if (ends.length === 0) return false;
    return Math.max(...ends) > j.dueDay * 1440 + 1439;
  }).length;

  const totalJobs = Math.max(1, chosenJobs.length);
  const lateBeforeCount = beforeR17?.lateBatches ?? 0;
  const onTimeBefore = Math.max(0, Math.round(((totalJobs - Math.min(totalJobs, lateBeforeCount)) / totalJobs) * 100));
  const onTimeAfter = Math.max(0, Math.round(((totalJobs - Math.min(totalJobs, lateAfter)) / totalJobs) * 100));
  const unscheduledAfter = Math.max(0, scopeIds.length - placements.length);
  const setupAfter = chosenJobs.reduce(
    (sum, j) => sum + Object.values(j.ops).reduce((s, o) => s + Number(o.setup || 0), 0),
    0,
  );
  const msg = fallbackUsed ? 'Plan made by the fast method.' : `Planned ${placements.length} operations.`;

  return {
    placements,
    constraint_group: constraintGroupKey,
    buffer_zones: bufferZones,
    batch_releases: batchReleases,
    before: {
      late_ops: lateBeforeCount,
      late_orders: lateBeforeCount,
      on_time_pct: onTimeBefore,
      setup_minutes: setupAfter,
      unscheduled: scopeIds.length,
      material_short: beforeR17?.shortMaterialOps ?? 0,
      operators_short: beforeR17?.understaffedOps ?? 0,
      avg_load_pct: 0,
    },
    after: {
      late_ops: lateAfter,
      late_orders: lateAfter,
      on_time_pct: onTimeAfter,
      setup_minutes: setupAfter,
      unscheduled: unscheduledAfter,
      material_short: beforeR17?.shortMaterialOps ?? 0,
      operators_short: beforeR17?.understaffedOps ?? 0,
      avg_load_pct: 0,
    },
    fallback_used: fallbackUsed,
    note: msg,
    toast: msg,
    plan_run_id: runRow.rows[0]?.id ?? null,
    engine_version: ENGINE_VERSION,
    input_hash: inputHash,
    seed,
  };
}

/**
 * Apply an auto-plan job's placements to a scenario (atomically, with audit entries & R17).
 */
export async function applyAutoPlanPlacementsTx(
  client: pg.PoolClient,
  scenarioId: string,
  placements: Array<{ operation_id: string; machine_id: string; planned_start: string; planned_end: string }>,
  userId: string,
  batchReleases?: Array<{ batch_id: string; planned_release_date: string }>,
) {
  let applied = 0;
  for (const p of placements) {
    // Never overwrite locked/running/paused/completed ops
    const cur = await client.query<{ id: string; status: string; locked: boolean | null; sched_id: string | null }>(
      `SELECT op.id, op.status, os.locked, os.id AS sched_id
         FROM operations op
         LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
        WHERE op.id = $1 AND op.is_active = true`,
      [p.operation_id, scenarioId],
    );
    const row = cur.rows[0];
    if (!row || row.locked || ['Running', 'Paused', 'Completed', 'Cancelled'].includes(row.status)) continue;

    // Deactivate overlapping conflict inside safe savepoint to honor ex_op_sched_no_machine_overlap
    await client.query(`SAVEPOINT sp_apply_op`);
    try {
      if (row.sched_id) {
        await client.query(
          `UPDATE operation_schedules SET machine_id = $2, planned_start = $3, planned_end = $4, updated_at = now(), updated_by = $5 WHERE id = $1`,
          [row.sched_id, p.machine_id, p.planned_start, p.planned_end, userId],
        );
      } else {
        await client.query(
          `INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end, locked, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, false, $6, $6)`,
          [p.operation_id, scenarioId, p.machine_id, p.planned_start, p.planned_end, userId],
        );
      }
      await client.query(
        `UPDATE operations SET status = CASE WHEN status = 'Unscheduled' THEN 'Scheduled' ELSE status END, plan_source = 'auto_plan', planned_by = $2, planned_at = now(), updated_at = now(), updated_by = $2 WHERE id = $1`,
        [p.operation_id, userId],
      );
      await writeAuditLog({ userId, entity: 'operation_schedule', entityId: p.operation_id, action: 'Schedule', after: p }, client);
      await client.query(`RELEASE SAVEPOINT sp_apply_op`);
      applied++;
    } catch {
      await client.query(`ROLLBACK TO SAVEPOINT sp_apply_op`);
    }
  }
  let releaseDatesUpdated = 0;
  if (batchReleases && batchReleases.length > 0) {
    for (const rel of batchReleases) {
      const upd = await client.query<{ id: string }>(
        `UPDATE batches
            SET planned_release_date = $2::timestamptz, updated_at = now(), updated_by = $3
          WHERE id = $1 AND is_active = true AND status = 'Planned'
          RETURNING id`,
        [rel.batch_id, rel.planned_release_date, userId],
      );
      if (upd.rows[0]) {
        await writeAuditLog(
          { userId, entity: 'batch', entityId: rel.batch_id, action: 'Update', after: { planned_release_date: rel.planned_release_date, source: 'auto_plan_rope' } },
          client,
        );
        releaseDatesUpdated += 1;
      }
    }
  }
  await recalculateLiveSchedule(scenarioId, 'auto_plan', client);
  return { applied, release_dates_updated: releaseDatesUpdated };
}

/**
 * Create a Proposal (Section 30.8–30.11, T54, T56, T57, T60).
 */
export async function generateProposalInDb(
  params: {
    scenarioId: string;
    userId: string;
    mode: 'machine' | 'division' | 'order';
    machineId?: string;
    operationIds?: string[];
    orderNos?: string[];
    divisionIds?: string[];
    windowFrom: string;
    windowTo: string;
    options: {
      suggest_operators?: boolean;
      respect_material?: boolean;
      include_planned?: boolean;
      include_unplanned_predecessors?: boolean;
      method?: 'all_at_once' | 'machine_by_machine';
      backward?: boolean;
    };
  },
) {
  const settings = toSchedulerSettings(await loadSettingsMap({ query }));
  const expiryMin = await getNumberSetting({ query }, 'proposal_expiry_minutes', 60);
  const expiresAt = new Date(Date.now() + expiryMin * 60_000);
  const windowStartMs = Date.parse(`${params.windowFrom}T08:00:00+05:30`);
  const windowEndMs = Date.parse(`${params.windowTo}T23:59:00+05:30`);

  const whereParts = [
    `op.is_active = true`,
    `o.is_active = true`,
    `op.status <> 'Cancelled'`,
    `o.status IN ('Confirmed', 'Released', 'In production')`,
    `ol.route_pending = false`,
  ];
  const args: unknown[] = [params.scenarioId];
  if (params.operationIds && params.operationIds.length > 0) {
    args.push(params.operationIds);
    whereParts.push(`op.id = ANY($${args.length}::uuid[])`);
  } else if (params.orderNos && params.orderNos.length > 0) {
    args.push(params.orderNos.map((x) => x.toUpperCase()));
    whereParts.push(`UPPER(o.order_no) = ANY($${args.length}::text[])`);
  } else if (params.divisionIds && params.divisionIds.length > 0) {
    args.push(params.divisionIds);
    whereParts.push(`o.division_id = ANY($${args.length}::uuid[])`);
  }
  if (!params.options.include_planned) {
    whereParts.push(`op.status = 'Unscheduled'`);
  } else {
    whereParts.push(`(op.status = 'Unscheduled' OR (op.status = 'Scheduled' AND COALESCE(os.locked, false) = false AND op.actual_start IS NULL))`);
  }

  const candRes = await query<{
    id: string;
    order_no: string;
    batch_code: string;
    item_id: string;
    machine_group_id: string;
    priority: string;
    due_date: Date | string;
    planned_minutes: number;
    setup_applied_min: number;
    setup_family: string | null;
    updated_at: Date;
    step_code: string;
    op_name: string;
  }>(
    `SELECT op.id, o.order_no, b.batch_code, ol.item_id, op.machine_group_id,
            o.priority, b.due_date, op.planned_minutes, op.setup_applied_min,
            op.setup_family, op.updated_at, op.step_code, op.name AS op_name
       FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
      WHERE ${whereParts.join(' AND ')}
      ORDER BY o.priority, b.due_date, op.routing_seq`,
    args,
  );

  // Pick available machines
  const { machinesRaw, calendars } = await buildMachineCalendarMap({ query }, params.windowFrom, 30);
  const availByGroup = new Map<string, typeof machinesRaw>();
  for (const m of machinesRaw) {
    if (m.status !== 'Available') continue;
    if (params.mode === 'machine' && params.machineId && m.id !== params.machineId) continue;
    if (!availByGroup.has(m.machine_group_id)) availByGroup.set(m.machine_group_id, []);
    availByGroup.get(m.machine_group_id)!.push(m);
  }

  // Existing busy slots per machine
  const existingRes = await query<{ machine_id: string; planned_start: Date; planned_end: Date }>(
    `SELECT machine_id, planned_start, planned_end
       FROM operation_schedules
      WHERE scenario_id = $1 AND is_active = true AND machine_id IS NOT NULL
        AND planned_end >= $2::timestamptz AND planned_start <= $3::timestamptz
      ORDER BY planned_start`,
    [params.scenarioId, new Date(windowStartMs - 86_400_000).toISOString(), new Date(windowEndMs + 86_400_000).toISOString()],
  );
  const busyByMachine = new Map<string, Array<[number, number]>>();
  for (const e of existingRes.rows) {
    if (!busyByMachine.has(e.machine_id)) busyByMachine.set(e.machine_id, []);
    busyByMachine.get(e.machine_id)!.push([new Date(e.planned_start).getTime(), new Date(e.planned_end).getTime()]);
  }

  // Respect material option (Section 30.8): compute earliest material ready ms per op
  const respectMaterial = params.options.respect_material !== false;
  const backwardPlacement = Boolean(params.options.backward);
  const matReadyByOp = new Map<string, { readyMs: number; waitItem: string | null }>();
  if (respectMaterial && candRes.rows.length > 0) {
    const shortRes = await query<{
      op_id: string;
      item_name: string;
      expected_date: Date | string | null;
    }>(
      `SELECT op.id AS op_id, i.name AS item_name,
              (SELECT MIN(pr.expected_date) FROM purchase_receipts_expected pr
                WHERE pr.item_id = mr.rm_item_id AND pr.status = 'Open' AND pr.is_active = true) AS expected_date
         FROM operations op
         JOIN material_requirements mr ON mr.batch_id = op.batch_id AND mr.step_code = op.step_code AND mr.is_active = true
         JOIN items i ON i.id = mr.rm_item_id
        WHERE op.id = ANY($1::uuid[]) AND mr.status = 'Short'`,
      [candRes.rows.map((r) => r.id)],
    );
    for (const sr of shortRes.rows) {
      if (sr.expected_date) {
        const dtStr = typeof sr.expected_date === 'string' ? sr.expected_date.slice(0, 10) : toIstDateOnly(sr.expected_date);
        const readyMs = Date.parse(`${dtStr}T08:00:00+05:30`);
        const prev = matReadyByOp.get(sr.op_id);
        if (!prev || readyMs > prev.readyMs) {
          matReadyByOp.set(sr.op_id, { readyMs, waitItem: sr.item_name });
        }
      }
    }
  }

  // Campaign-aware sequencing (T54)
  const seqRes = sequenceMachineCandidates(
    candRes.rows.map((r) => ({
      operation_id: r.id,
      order_no: r.order_no,
      item_id: r.item_id,
      setup_family: r.setup_family,
      priority_rank: priorityRank(r.priority),
      due_date: typeof r.due_date === 'string' ? r.due_date.slice(0, 10) : toIstDateOnly(r.due_date),
      duration_min: Math.max(15, r.planned_minutes - r.setup_applied_min),
      setup_min: Math.max(0, r.setup_applied_min),
      repeat_setup_min: Math.max(0, Math.floor(r.setup_applied_min / 2)),
      ready_from_ms: Math.max(windowStartMs, Date.now(), matReadyByOp.get(r.id)?.readyMs || 0),
    })),
    settings.campaignWindowDays,
    Math.max(windowStartMs, Date.now()),
  );

  const rowMap = new Map(candRes.rows.map((r) => [r.id, r]));
  const items: Array<{
    operation_id: string;
    order_no: string;
    batch_code: string;
    machine_id: string;
    planned_start: string;
    planned_end: string;
    why_text: string;
    sequence: number;
    late: boolean;
    zone: string;
    op_updated_at: string;
  }> = [];
  const notPlaced: Array<{ operation_id: string; reason: string }> = [];
  const baseDateMs = Date.parse(`${params.windowFrom}T00:00:00+05:30`);
  let totalMin = 0;
  const earliestAllowedMs = snapToMinutes(new Date(Math.max(windowStartMs, Date.now())), settings.snapMinutes, 'ceil').getTime();

  for (let i = 0; i < seqRes.ordered.length; i++) {
    const c = seqRes.ordered[i];
    const row = rowMap.get(c.operation_id)!;
    const machList = availByGroup.get(row.machine_group_id) || [];
    if (machList.length === 0) {
      notPlaced.push({ operation_id: row.id, reason: 'No available machine in group.' });
      continue;
    }
    const targetMach = machList[0];
    const busy = busyByMachine.get(targetMach.id) || [];
    const durMin = Math.max(15, row.planned_minutes || 15);
    const matWait = matReadyByOp.get(row.id);
    const floorStartMs = Math.max(earliestAllowedMs, matWait?.readyMs || 0);
    const cal = calendars.get(targetMach.id);
    const hasCal = Boolean(cal && cal.workingMinutes(0, 30 * 1440) > 0);
    const dueEndMs = Date.parse(`${c.due_date}T23:59:00+05:30`);

    let placedStartMs = floorStartMs;
    let placedEndMs = floorStartMs + durMin * 60_000;
    let placed = false;

    if (backwardPlacement && cal && hasCal) {
      // Backward placement (Section 30.10 / D75): target end = due date minus shipping buffer
      const shipBufMin = Math.max(0, Math.round((settings.shippingBufferHours || 16) * 60));
      let targetEndMin = cal.retreat(toMin(new Date(dueEndMs), baseDateMs), shipBufMin);
      if (!Number.isFinite(targetEndMin)) targetEndMin = toMin(new Date(dueEndMs), baseDateMs);
      for (let guard = 0; guard < 100; guard++) {
        const sMin = cal.retreat(targetEndMin, durMin);
        if (!Number.isFinite(sMin)) break;
        const candStart = fromMin(sMin, baseDateMs).getTime();
        const candEnd = fromMin(targetEndMin, baseDateMs).getTime();
        if (candStart < floorStartMs) break;
        const hit = busy.find(([a, b]) => candStart < b && candEnd > a);
        if (!hit) {
          placedStartMs = candStart;
          placedEndMs = candEnd;
          placed = true;
          break;
        }
        targetEndMin = toMin(new Date(hit[0]), baseDateMs);
      }
    }

    if (!placed) {
      // Forward placement fallback (or default forward mode)
      placedStartMs = floorStartMs;
      for (let guard = 0; guard < 100; guard++) {
        if (hasCal && cal) {
          const nw = cal.nextWork(toMin(new Date(placedStartMs), baseDateMs));
          if (Number.isFinite(nw)) {
            placedStartMs = fromMin(nw, baseDateMs).getTime();
            const em = cal.advance(nw, durMin);
            if (Number.isFinite(em)) placedEndMs = fromMin(em, baseDateMs).getTime();
          }
        } else {
          placedEndMs = placedStartMs + durMin * 60_000;
        }
        const hit = busy.find(([a, b]) => placedStartMs < b && placedEndMs > a);
        if (!hit) break;
        placedStartMs = hit[1];
      }
    }

    if (placedStartMs > windowEndMs) {
      notPlaced.push({ operation_id: row.id, reason: `Not placed: no capacity before ${formatIstShortDate(params.windowTo)}` });
      continue;
    }

    busy.push([placedStartMs, placedEndMs]);
    busyByMachine.set(targetMach.id, busy);
    totalMin += durMin;
    const late = placedEndMs > dueEndMs;
    const whyText = matWait?.waitItem
      ? formatWhyHere({
          position: i + 1,
          total: seqRes.ordered.length,
          dueDate: c.due_date,
          waitingForMaterial: matWait.waitItem,
          startTimeStr: formatIstDateTimeShort(new Date(placedStartMs)),
        })
      : seqRes.whyByOpId[row.id] || formatWhyHere({ position: i + 1, total: seqRes.ordered.length, dueDate: c.due_date });
    items.push({
      operation_id: row.id,
      order_no: row.order_no,
      batch_code: row.batch_code,
      machine_id: targetMach.id,
      planned_start: new Date(placedStartMs).toISOString(),
      planned_end: new Date(placedEndMs).toISOString(),
      why_text: backwardPlacement && placed ? `${whyText} (placed backward from due date)` : whyText,
      sequence: i + 1,
      late,
      zone: late ? 'Red' : 'Green',
      op_updated_at: new Date(row.updated_at).toISOString(),
    });
  }

  const finish = items.length > 0 ? items.reduce((m, x) => (x.planned_end > m ? x.planned_end : m), items[0].planned_end) : null;
  const winDays = Math.max(1, Math.round((windowEndMs - windowStartMs) / 86_400_000));
  const usedMachineIds = new Set(items.map((x) => x.machine_id));
  let totalAvailMin = 0;
  for (const mid of usedMachineIds) {
    const cal = calendars.get(mid);
    if (cal) totalAvailMin += Math.max(0, cal.workingMinutes(0, winDays * 1440));
  }
  const loadByGroupMap = new Map<string, { machine_group_id: string; group_name: string; booked_min: number; available_min: number; load_pct: number }>();
  for (const it of items) {
    const m = machinesRaw.find((x) => x.id === it.machine_id);
    if (!m) continue;
    const durMin = Math.max(0, Math.round((Date.parse(it.planned_end) - Date.parse(it.planned_start)) / 60_000));
    let entry = loadByGroupMap.get(m.machine_group_id);
    if (!entry) {
      const grpMachines = machinesRaw.filter((x) => x.machine_group_id === m.machine_group_id && x.status === 'Available');
      const avail = grpMachines.reduce((s, gm) => s + (calendars.get(gm.id)?.workingMinutes(0, winDays * 1440) || 0), 0);
      entry = { machine_group_id: m.machine_group_id, group_name: m.machine_group_name, booked_min: 0, available_min: avail, load_pct: 0 };
      loadByGroupMap.set(m.machine_group_id, entry);
    }
    entry.booked_min += durMin;
    entry.load_pct = entry.available_min > 0 ? Math.round((entry.booked_min / entry.available_min) * 100) : 0;
  }
  const summary = {
    operations: items.length,
    hours: Math.round((totalMin / 60) * 10) / 10,
    finish,
    utilisation_pct: totalAvailMin > 0 ? Math.round((totalMin / totalAvailMin) * 100) : null,
    load_by_group: Array.from(loadByGroupMap.values()),
    setup_saved_min: seqRes.setupSavedTotalMin,
    late: items.filter((x) => x.late).length,
    red_zone: items.filter((x) => x.zone === 'Red').length,
  };

  return withTransaction(async (client) => {
    const pRes = await client.query<{ id: string }>(
      `INSERT INTO proposals (scenario_id, user_id, mode, machine_id, window_from, window_to, status, expires_at, options, summary, not_placed)
       VALUES ($1, $2, $3, $4, $5, $6, 'ready', $7, $8::jsonb, $9::jsonb, $10::jsonb)
       RETURNING id`,
      [
        params.scenarioId,
        params.userId,
        params.mode,
        params.machineId || null,
        params.windowFrom,
        params.windowTo,
        expiresAt.toISOString(),
        JSON.stringify(params.options),
        JSON.stringify(summary),
        JSON.stringify(notPlaced),
      ],
    );
    const proposalId = pRes.rows[0].id;
    for (const it of items) {
      await client.query(
        `INSERT INTO proposal_items (proposal_id, operation_id, order_no, batch_code, machine_id, planned_start, planned_end, why_text, source, included, sequence, late, zone, op_updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'suggested', true, $9, $10, $11, $12)`,
        [
          proposalId, it.operation_id, it.order_no, it.batch_code, it.machine_id,
          it.planned_start, it.planned_end, it.why_text, it.sequence, it.late, it.zone, it.op_updated_at,
        ],
      );
    }
    return { proposal_id: proposalId, summary, not_placed: notPlaced };
  });
}

/**
 * Save a Proposal to the schedule (R29, R30, T55, T57, T58).
 */
export async function saveProposalTx(
  client: pg.PoolClient,
  proposalId: string,
  userId: string,
  userRole: string,
  opts: { lock?: boolean; acceptWarnings?: boolean; operationIds?: string[]; now?: Date },
) {
  const now = opts.now ?? new Date();
  const pRes = await client.query<{
    id: string;
    scenario_id: string;
    user_id: string;
    machine_id: string | null;
    status: string;
    expires_at: Date;
  }>(`SELECT id, scenario_id, user_id, machine_id, status, expires_at FROM proposals WHERE id = $1 AND is_active = true`, [proposalId]);
  const prop = pRes.rows[0];
  if (!prop) throw new HttpError(404, 'not_found', 'Proposal not found.');
  if (prop.user_id !== userId && userRole !== 'Admin') {
    throw new HttpError(403, 'forbidden', 'Only the proposal owner can save this suggestion.');
  }
  if (prop.status === 'expired' || new Date(prop.expires_at).getTime() <= now.getTime()) {
    await client.query(`UPDATE proposals SET status = 'expired', updated_at = now() WHERE id = $1`, [proposalId]);
    throw new HttpError(410, 'proposal_expired', 'This suggestion has expired. Suggest again.');
  }

  const itemsRes = await client.query<{
    operation_id: string;
    machine_id: string;
    planned_start: Date;
    planned_end: Date;
    source: string;
    included: boolean;
    op_updated_at: Date | null;
    order_no: string;
  }>(
    `SELECT operation_id, machine_id, planned_start, planned_end, source, included, op_updated_at, order_no
       FROM proposal_items WHERE proposal_id = $1 AND included = true ORDER BY sequence`,
    [proposalId],
  );
  const filterSet = opts.operationIds && opts.operationIds.length > 0 ? new Set(opts.operationIds) : null;
  const targets = itemsRes.rows.filter((it) => !filterSet || filterSet.has(it.operation_id));

  const skipped: Array<{ operation_id: string; reason: string }> = [];
  const warnings: Array<{ operation_id: string; code: string; message: string }> = [];
  const savedOpIds: string[] = [];
  const previousState: Array<{ operation_id: string; prev_machine_id: string | null; prev_start: string | null; prev_end: string | null; prev_locked: boolean; prev_status: string }> = [];

  for (const item of targets) {
    const curRes = await client.query<{
      updated_at: Date;
      updated_by_name: string | null;
      status: string;
      machine_id: string | null;
      planned_start: Date | null;
      planned_end: Date | null;
      locked: boolean | null;
    }>(
      `SELECT op.updated_at, u.name AS updated_by_name, op.status,
              os.machine_id, os.planned_start, os.planned_end, os.locked
         FROM operations op
         LEFT JOIN users u ON u.id = op.updated_by
         LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
        WHERE op.id = $1`,
      [item.operation_id, prop.scenario_id],
    );
    const cur = curRes.rows[0];
    if (!cur) {
      skipped.push({ operation_id: item.operation_id, reason: 'Operation no longer exists.' });
      continue;
    }

    // T58: concurrent edit skip check
    if (item.op_updated_at && new Date(cur.updated_at).getTime() > new Date(item.op_updated_at).getTime() + 1000) {
      skipped.push({
        operation_id: item.operation_id,
        reason: `Changed by ${cur.updated_by_name || 'another user'} at ${formatIstDateTimeShort(cur.updated_at)}.`,
      });
      continue;
    }

    await client.query(`SAVEPOINT sp_prop_item`);
    try {
      const moved = await validateAndMoveOperationTx(client, {
        operationId: item.operation_id,
        scenarioId: prop.scenario_id,
        machineId: item.machine_id,
        plannedStartIso: new Date(item.planned_start).toISOString(),
        force: Boolean(opts.acceptWarnings),
        userId,
        userRole,
        now,
      });
      previousState.push({
        operation_id: item.operation_id,
        prev_machine_id: cur.machine_id,
        prev_start: cur.planned_start ? new Date(cur.planned_start).toISOString() : null,
        prev_end: cur.planned_end ? new Date(cur.planned_end).toISOString() : null,
        prev_locked: Boolean(cur.locked),
        prev_status: cur.status,
      });
      await client.query(
        `UPDATE operation_schedules SET locked = $3 WHERE operation_id = $1 AND scenario_id = $2 AND is_active = true`,
        [item.operation_id, prop.scenario_id, Boolean(opts.lock)],
      );
      await client.query(
        `UPDATE operations SET plan_source = $2 WHERE id = $1`,
        [item.operation_id, item.source === 'manual' ? 'manual' : 'suggested'],
      );
      if (moved.warnings.length > 0) {
        for (const w of moved.warnings) {
          warnings.push({ operation_id: item.operation_id, code: w.code, message: w.message });
        }
      }
      savedOpIds.push(item.operation_id);
      await client.query(`RELEASE SAVEPOINT sp_prop_item`);
    } catch (err) {
      await client.query(`ROLLBACK TO SAVEPOINT sp_prop_item`);
      if (err instanceof HttpError && (err.details as { soft?: boolean })?.soft && !opts.acceptWarnings) {
        warnings.push({ operation_id: item.operation_id, code: err.code, message: err.message });
      } else {
        skipped.push({ operation_id: item.operation_id, reason: err instanceof Error ? err.message : 'Validation failed.' });
      }
    }
  }

  if (warnings.length > 0 && !opts.acceptWarnings) {
    throw new HttpError(409, 'warnings', `${warnings.length} operations have warnings.`, { warnings });
  }

  const saveRes = await client.query<{ id: string }>(
    `INSERT INTO planning_saves (proposal_id, scenario_id, user_id, machine_id, saved_operation_ids, previous_state)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb) RETURNING id`,
    [proposalId, prop.scenario_id, userId, prop.machine_id, JSON.stringify(savedOpIds), JSON.stringify(previousState)],
  );
  await client.query(`UPDATE proposals SET status = 'saved', updated_at = now() WHERE id = $1`, [proposalId]);
  await recalculateLiveSchedule(prop.scenario_id, 'proposal_save', client);

  return {
    save_id: saveRes.rows[0].id,
    saved: savedOpIds.length,
    skipped,
    warnings,
  };
}

/**
 * Undo last save within 30 minutes (Section 30.11 / T55).
 */
export async function undoPlanningSaveTx(
  client: pg.PoolClient,
  saveId: string,
  userId: string,
  userRole: string = 'Planner',
  now: Date = new Date(),
) {
  const sRes = await client.query<{
    id: string;
    scenario_id: string;
    user_id: string;
    previous_state: Array<{ operation_id: string; prev_machine_id: string | null; prev_start: string | null; prev_end: string | null; prev_locked: boolean; prev_status: string }>;
    undone_at: Date | null;
    created_at: Date;
  }>(`SELECT id, scenario_id, user_id, previous_state, undone_at, created_at FROM planning_saves WHERE id = $1 AND is_active = true`, [saveId]);
  const save = sRes.rows[0];
  if (!save) throw new HttpError(404, 'not_found', 'Save record not found.');
  if (save.user_id !== userId && userRole !== 'Admin') {
    throw new HttpError(403, 'forbidden', 'Only the user who saved this plan can undo it.');
  }
  if (save.undone_at || now.getTime() - new Date(save.created_at).getTime() > 30 * 60_000) {
    throw new HttpError(422, 'undo_not_possible', 'This save can no longer be undone.');
  }
  const opIds = (save.previous_state || []).map((p) => p.operation_id);
  if (opIds.length > 0) {
    const changedRes = await client.query<{ cnt: number }>(
      `SELECT COUNT(*)::int AS cnt
         FROM operation_schedules
        WHERE scenario_id = $1 AND operation_id = ANY($2::uuid[]) AND is_active = true
          AND updated_at > $3::timestamptz + interval '2 seconds'`,
      [save.scenario_id, opIds, save.created_at],
    );
    if (Number(changedRes.rows[0]?.cnt || 0) > 0) {
      throw new HttpError(422, 'undo_not_possible', 'This save can no longer be undone.');
    }
  }
  for (const prev of save.previous_state || []) {
    if (!prev.prev_machine_id || !prev.prev_start || !prev.prev_end) {
      await client.query(`UPDATE operation_schedules SET is_active = false, updated_at = now(), updated_by = $3 WHERE operation_id = $1 AND scenario_id = $2 AND is_active = true`, [prev.operation_id, save.scenario_id, userId]);
      await client.query(`UPDATE operations SET status = 'Unscheduled', updated_at = now(), updated_by = $2 WHERE id = $1`, [prev.operation_id, userId]);
    } else {
      await client.query(
        `UPDATE operation_schedules SET machine_id = $3, planned_start = $4, planned_end = $5, locked = $6, updated_at = now(), updated_by = $7
          WHERE operation_id = $1 AND scenario_id = $2 AND is_active = true`,
        [prev.operation_id, save.scenario_id, prev.prev_machine_id, prev.prev_start, prev.prev_end, prev.prev_locked, userId],
      );
      await client.query(`UPDATE operations SET status = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [prev.operation_id, prev.prev_status, userId]);
    }
    await writeAuditLog({ userId, entity: 'operation_schedule', entityId: prev.operation_id, action: 'Schedule', after: { undone_save_id: saveId } }, client);
  }
  await client.query(`UPDATE planning_saves SET undone_at = now() WHERE id = $1`, [saveId]);
  await recalculateLiveSchedule(save.scenario_id, 'proposal_save', client);
  return { restored: (save.previous_state || []).length };
}

/**
 * Scenarios CRUD, Compare (9.4, T09), Publish (9.5, T10), Discard (9.2).
 */
export async function createScenarioTx(
  client: pg.PoolClient,
  params: { name: string; basedOnId?: string | null; note?: string | null; userId: string },
) {
  const cntRes = await client.query<{ cnt: number }>(
    `SELECT COUNT(*)::int AS cnt FROM scenarios WHERE is_active = true AND is_live = false`,
  );
  if (Number(cntRes.rows[0]?.cnt || 0) >= 5) {
    throw new HttpError(409, 'scenario_limit', 'You already have 5 scenarios. Discard one first.');
  }
  const sourceId = params.basedOnId || (await getLiveScenarioId(client));
  if (!sourceId) throw new HttpError(422, 'validation_error', 'Base scenario not found.');

  const created = await client.query<{ id: string; name: string }>(
    `INSERT INTO scenarios (name, is_live, based_on_scenario_id, note, live_snapshot_at, created_by, updated_by)
     VALUES ($1, false, $2, $3, now(), $4, $4) RETURNING id, name`,
    [params.name.trim(), sourceId, params.note || null, params.userId],
  );
  const newId = created.rows[0].id;

  await client.query(
    `INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end, locked, created_by, updated_by)
     SELECT operation_id, $2, machine_id, planned_start, planned_end, locked, $3, $3
       FROM operation_schedules WHERE scenario_id = $1 AND is_active = true`,
    [sourceId, newId, params.userId],
  );
  await client.query(
    `INSERT INTO assignments (operation_id, scenario_id, skill_id, role, headcount, shift_code, employee_id, created_by, updated_by)
     SELECT operation_id, $2, skill_id, role, headcount, shift_code, employee_id, $3, $3
       FROM assignments WHERE scenario_id = $1 AND is_active = true`,
    [sourceId, newId, params.userId],
  );
  await writeAuditLog({ userId: params.userId, entity: 'scenario', entityId: newId, action: 'Create', after: { name: params.name, based_on: sourceId } }, client);
  return created.rows[0];
}

export async function compareScenarioWithLive(scenarioId: string, runner: DbRunner = { query }) {
  const liveId = await getLiveScenarioId(runner);
  if (!liveId) throw new HttpError(404, 'not_found', 'Live scenario not found.');

  const diffRes = await runner.query<{
    operation_id: string;
    order_no: string;
    op_name: string;
    live_machine_id: string | null;
    live_machine_name: string | null;
    live_start: Date | null;
    live_end: Date | null;
    live_updated_at: Date | null;
    scen_machine_id: string | null;
    scen_machine_name: string | null;
    scen_start: Date | null;
    scen_end: Date | null;
    op_status: string;
  }>(
    `SELECT op.id AS operation_id, o.order_no, op.name AS op_name, op.status AS op_status,
            ls.machine_id AS live_machine_id, lm.name AS live_machine_name, ls.planned_start AS live_start, ls.planned_end AS live_end, ls.updated_at AS live_updated_at,
            ss.machine_id AS scen_machine_id, sm.name AS scen_machine_name, ss.planned_start AS scen_start, ss.planned_end AS scen_end
       FROM operations op
       JOIN batches b ON b.id = op.batch_id
       JOIN jobs j ON j.id = b.job_id
       JOIN order_lines ol ON ol.id = j.order_line_id
       JOIN orders o ON o.id = ol.order_id
       LEFT JOIN operation_schedules ls ON ls.operation_id = op.id AND ls.scenario_id = $1 AND ls.is_active = true
       LEFT JOIN machines lm ON lm.id = ls.machine_id
       LEFT JOIN operation_schedules ss ON ss.operation_id = op.id AND ss.scenario_id = $2 AND ss.is_active = true
       LEFT JOIN machines sm ON sm.id = ss.machine_id
      WHERE op.is_active = true
        AND (
          ls.machine_id IS DISTINCT FROM ss.machine_id
          OR ls.planned_start IS DISTINCT FROM ss.planned_start
          OR ls.planned_end IS DISTINCT FROM ss.planned_end
        )
      ORDER BY o.order_no, op.routing_seq`,
    [liveId, scenarioId],
  );

  // Sequential awaits so a single pg.PoolClient never runs overlapping queries.
  const liveSum = await recalculateLiveSchedule(liveId, 'move', runner);
  const scenSum = await recalculateLiveSchedule(scenarioId, 'move', runner);

  return {
    live_summary: liveSum,
    scenario_summary: scenSum,
    differences: diffRes.rows,
  };
}

export async function publishScenarioToLiveTx(
  client: pg.PoolClient,
  scenarioId: string,
  userId: string,
  mode: 'keep_live' | 'overwrite',
) {
  const liveId = await getLiveScenarioId(client);
  if (!liveId) throw new HttpError(404, 'not_found', 'Live scenario not found.');
  const scenRes = await client.query<{ id: string; name: string; is_live: boolean; live_snapshot_at: Date | null }>(
    `SELECT id, name, is_live, live_snapshot_at FROM scenarios WHERE id = $1 AND is_active = true`,
    [scenarioId],
  );
  const scen = scenRes.rows[0];
  if (!scen) throw new HttpError(404, 'not_found', 'Scenario not found.');
  if (scen.is_live) throw new HttpError(422, 'validation_error', 'Cannot publish Live onto itself.');

  const comp = await compareScenarioWithLive(scenarioId, client);
  const snapshotMs = scen.live_snapshot_at ? new Date(scen.live_snapshot_at).getTime() : 0;
  let publishedCount = 0;

  for (const d of comp.differences) {
    if (['Running', 'Paused', 'Completed'].includes(d.op_status)) continue;
    const liveChangedSinceSnapshot = d.live_updated_at && new Date(d.live_updated_at).getTime() > snapshotMs;
    if (mode === 'keep_live' && liveChangedSinceSnapshot) continue;

    if (!d.scen_machine_id || !d.scen_start || !d.scen_end) {
      await client.query(`UPDATE operation_schedules SET is_active = false, updated_at = now(), updated_by = $3 WHERE operation_id = $1 AND scenario_id = $2 AND is_active = true`, [d.operation_id, liveId, userId]);
    } else {
      await client.query(`UPDATE operation_schedules SET is_active = false, updated_at = now(), updated_by = $3 WHERE operation_id = $1 AND scenario_id = $2 AND is_active = true`, [d.operation_id, liveId, userId]);
      await client.query(`SAVEPOINT sp_pub`);
      try {
        await client.query(
          `INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end, locked, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, false, $6, $6)`,
          [d.operation_id, liveId, d.scen_machine_id, d.scen_start, d.scen_end, userId],
        );
        await client.query(`RELEASE SAVEPOINT sp_pub`);
      } catch {
        await client.query(`ROLLBACK TO SAVEPOINT sp_pub`);
        continue;
      }
    }
    await writeAuditLog(
      {
        userId,
        entity: 'operation_schedule',
        entityId: d.operation_id,
        action: 'Schedule',
        before: { machine_id: d.live_machine_id, planned_start: d.live_start, planned_end: d.live_end },
        after: { machine_id: d.scen_machine_id, planned_start: d.scen_start, planned_end: d.scen_end, published_from: scen.name },
      },
      client,
    );
    publishedCount++;
  }

  await client.query(`UPDATE scenarios SET published_at = now(), live_snapshot_at = now(), updated_at = now(), updated_by = $2 WHERE id = $1`, [scenarioId, userId]);
  await recalculateLiveSchedule(liveId, 'publish', client);
  return {
    published: publishedCount,
    message: `Published ${publishedCount} operation changes to Live.`,
  };
}

export { computeShiftTargets, isOpAvailableForMachine, getBooleanSetting };
