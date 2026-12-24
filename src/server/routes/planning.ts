import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { canView } from '../../shared/rbac.js';
import { writeAuditLog } from '../audit.js';
import { HttpError, getLiveScenarioId } from '../orders/service.js';
import { derivePlanState, toIstDateOnly, deriveOrderHealth } from '../../shared/orders.js';
import { computeShiftTargets, formatIstDateTimeShort, isOpAvailableForMachine, loadZone } from '../../shared/planning.js';
import {
  applyAutoPlanPlacementsTx,
  buildMachineCalendarMap,
  compareScenarioWithLive,
  createScenarioTx,
  getPinnedConstraintKey,
  isGroupConstraint,
  loadSettingsMap,
  publishScenarioToLiveTx,
  recalculateLiveSchedule,
  saveProposalTx,
  toSchedulerSettings,
  undoPlanningSaveTx,
  validateAndMoveOperationTx,
} from '../planning/service.js';
import { cancelPlanningJob, enqueuePlanningJob, getPlanningJob } from '../planning/queue.js';
import { buildPdfBuffer } from '../pdf.js';
import { syncBatchAndOrderProgressTx } from '../stage6/service.js';

export const planningRouter = Router();

// Scope auth+CSRF explicitly to Stage 4 prefixes so non-Stage-4 routes remain untouched.
const STAGE4_PREFIXES = [
  '/schedule',
  '/machines',
  '/downtime',
  '/operations',
  '/auto-plan',
  '/jobs',
  '/scenarios',
  '/saved-views',
  '/planning',
  '/batches',
  '/orders',
  '/plan-runs',
];

planningRouter.use((req: Request, res: Response, next: NextFunction) => {
  const p = req.path;
  const match = STAGE4_PREFIXES.some((prefix) => p === prefix || p.startsWith(`${prefix}/`));
  // Let ordersRouter handle /orders CRUD while planningRouter handles /orders/:orderNo/(view|priority|auto-assign|progress|expedite|close)
  if (p.startsWith('/orders') && !/\/orders\/[^/]+\/(view|priority|auto-assign-operators|progress|expedite|close)$/.test(p)) {
    return next();
  }
  if (!match) return next();
  requireAuth(req, res, (err?: unknown) => {
    if (err) return next(err);
    requireCsrf(req, res, next);
  });
});

function sendHttpErr(res: Response, err: unknown, next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details && typeof err.details === 'object' ? (err.details as object) : {}),
      },
    });
    return;
  }
  next(err);
}

async function resolveScenarioId(raw?: unknown): Promise<string> {
  if (typeof raw === 'string' && /^[0-9a-f-]{36}$/i.test(raw)) return raw;
  const live = await getLiveScenarioId({ query });
  if (!live) throw new HttpError(404, 'not_found', 'Live scenario not found.');
  return live;
}

// ============================================================
// Schedule Board (9) + Day/Shift Plan (27) — batched for 5k+ ops
// ============================================================
planningRouter.get('/schedule', requireCapability('schedule_board', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const today = toIstDateOnly(new Date());
    const fromDate = typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : today;
    const days = Math.min(42, Math.max(1, Number(req.query.days || 7)));
    const fromMs = Date.parse(`${fromDate}T00:00:00+05:30`);
    const toMs = fromMs + days * 86_400_000;

    const [rawSettings, machinesRes, groupsRes, deptsRes, empsRes, scheduledRes, unscheduledRes, downtimeRes] = await Promise.all([
      loadSettingsMap({ query }),
      query<{
        id: string; code: string; name: string; status: string;
        machine_group_id: string; group_code: string; group_name: string;
        department_id: string | null; department_name: string | null; speed_factor: string; oee_pct: string;
      }>(
        `SELECT m.id, m.code, m.name, m.status, m.machine_group_id,
                mg.code AS group_code, mg.name AS group_name,
                m.department_id, d.name AS department_name, m.speed_factor, m.oee_pct
           FROM machines m
           JOIN machine_groups mg ON mg.id = m.machine_group_id
           LEFT JOIN departments d ON d.id = m.department_id
          WHERE m.is_active = true
          ORDER BY mg.code, m.code`,
      ),
      query<{ id: string; code: string; name: string; division_id: string | null }>(
        `SELECT id, code, name, division_id FROM machine_groups WHERE is_active = true ORDER BY code`,
      ),
      query(`SELECT id, code, name, division_id, supervisor_employee_id FROM departments WHERE is_active = true ORDER BY code`),
      query(
        `SELECT e.id, e.code, e.name, e.department_id, e.is_supervisor,
                d.supervisor_employee_id AS dept_supervisor_id,
                sup.name AS supervisor_name
           FROM employees e
           LEFT JOIN departments d ON d.id = e.department_id
           LEFT JOIN employees sup ON sup.id = d.supervisor_employee_id
          WHERE e.is_active = true AND e.status = 'Active'
          ORDER BY e.name`,
      ),
      query<{
        operation_id: string;
        machine_id: string;
        planned_start: Date;
        planned_end: Date;
        locked: boolean;
        step_code: string;
        op_name: string;
        status: string;
        planned_minutes: number;
        input_qty: string;
        output_qty: string;
        qty_done: string;
        operators_needed: number;
        order_no: string;
        order_priority: string;
        order_status: string;
        division_id: string;
        customer_id: string;
        customer_name: string;
        item_code: string;
        item_name: string;
        uom: string;
        batch_code: string;
        due_date: Date | string;
        machine_group_id: string;
        updated_at: Date;
        assigned_count: number;
        short_mat_count: number;
      }>(
        `SELECT op.id AS operation_id, os.machine_id, os.planned_start, os.planned_end, os.locked,
                op.step_code, op.name AS op_name, op.status, op.planned_minutes,
                op.input_qty, op.output_qty, op.qty_done, op.operators_needed,
                o.order_no, o.priority AS order_priority, o.status AS order_status, o.division_id,
                o.customer_id, c.name AS customer_name,
                i.code AS item_code, i.name AS item_name, ol.uom,
                b.batch_code, b.due_date, op.machine_group_id, op.updated_at,
                COALESCE(ac.cnt, 0)::int AS assigned_count,
                COALESCE(mc.short_cnt, 0)::int AS short_mat_count
           FROM operation_schedules os
           JOIN operations op ON op.id = os.operation_id
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN orders o ON o.id = ol.order_id
           JOIN customers c ON c.id = o.customer_id
           JOIN items i ON i.id = ol.item_id
           LEFT JOIN (
             SELECT operation_id, COUNT(*)::int AS cnt
               FROM assignments WHERE scenario_id = $1 AND is_active = true GROUP BY operation_id
           ) ac ON ac.operation_id = op.id
           LEFT JOIN (
             SELECT batch_id, step_code, COUNT(*)::int AS short_cnt
               FROM material_requirements WHERE is_active = true AND status = 'Short' GROUP BY batch_id, step_code
           ) mc ON mc.batch_id = op.batch_id AND mc.step_code = op.step_code
          WHERE os.scenario_id = $1
            AND os.is_active = true
            AND op.is_active = true
            AND os.machine_id IS NOT NULL
            AND os.planned_end >= $2::timestamptz
            AND os.planned_start <= $3::timestamptz
          ORDER BY os.planned_start ASC
          LIMIT 10000`,
        [scenarioId, new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
      ),
      query(
        `SELECT op.id AS operation_id, o.order_no, c.name AS customer_name, i.name AS item_name,
                op.name AS op_name, op.step_code, mg.name AS machine_group_name, op.machine_group_id,
                op.planned_minutes, b.due_date, b.batch_code, o.priority AS order_priority, o.confirmed_at
           FROM operations op
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN orders o ON o.id = ol.order_id
           JOIN customers c ON c.id = o.customer_id
           JOIN items i ON i.id = ol.item_id
           JOIN machine_groups mg ON mg.id = op.machine_group_id
           LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
          WHERE op.is_active = true AND op.status = 'Unscheduled' AND os.id IS NULL
            AND o.is_active = true AND o.status IN ('Confirmed', 'Released', 'In production')
          ORDER BY b.due_date ASC, o.order_no ASC
          LIMIT 500`,
        [scenarioId],
      ),
      query(
        `SELECT id, machine_id, reason, start_at AS start_time, end_at AS end_time, note
           FROM machine_downtime
          WHERE is_active = true AND end_at >= $1::timestamptz AND start_at <= $2::timestamptz
          ORDER BY start_at`,
        [new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
      ),
    ]);

    // Optional employee assignments for Operator / Supervisor grouping
    const assignRes = await query<{ operation_id: string; employee_id: string; employee_name: string }>(
      `SELECT a.operation_id, a.employee_id, e.name AS employee_name
         FROM assignments a
         JOIN employees e ON e.id = a.employee_id
        WHERE a.scenario_id = $1 AND a.is_active = true AND a.employee_id IS NOT NULL`,
      [scenarioId],
    );
    const assignByOp = new Map<string, Array<{ id: string; name: string }>>();
    for (const a of assignRes.rows) {
      if (!assignByOp.has(a.operation_id)) assignByOp.set(a.operation_id, []);
      assignByOp.get(a.operation_id)!.push({ id: a.employee_id, name: a.employee_name });
    }

    const operations = scheduledRes.rows.map((r) => {
      const dueStr = typeof r.due_date === 'string' ? r.due_date.slice(0, 10) : toIstDateOnly(r.due_date);
      const dueEndMs = Date.parse(`${dueStr}T23:59:00+05:30`);
      const late = new Date(r.planned_end).getTime() > dueEndMs;
      return {
        ...r,
        due_date: dueStr,
        late,
        material_status: r.short_mat_count > 0 ? 'Short' : 'Covered',
        operators: assignByOp.get(r.operation_id) || [],
        qty_done: Number(r.qty_done || 0),
        input_qty: Number(r.input_qty || 0),
        output_qty: Number(r.output_qty || 0),
      };
    });

    const pinnedKey = getPinnedConstraintKey(rawSettings);
    const machines = machinesRes.rows.map((m) => ({
      ...m,
      is_constraint: isGroupConstraint({ id: m.machine_group_id, code: m.group_code }, pinnedKey),
    }));
    const groups = groupsRes.rows.map((g) => ({
      ...g,
      is_constraint: isGroupConstraint({ id: g.id, code: g.code }, pinnedKey),
    }));

    res.json({
      scenario_id: scenarioId,
      from: fromDate,
      days,
      machines,
      groups,
      departments: deptsRes.rows,
      employees: empsRes.rows,
      operations,
      unscheduled: unscheduledRes.rows,
      downtime: downtimeRes.rows,
    });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

function csvEsc(v: unknown): string {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

planningRouter.get('/schedule/shift-plan', requireCapability('shift_plan', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const todayIst = toIstDateOnly(new Date());
    const dateStr = typeof req.query.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.date) ? req.query.date : todayIst;
    const rawShift = typeof req.query.shift_code === 'string' ? req.query.shift_code.trim() : '';
    const departmentId = typeof req.query.department_id === 'string' ? req.query.department_id.trim() : '';
    const supervisorId = typeof req.query.supervisor_id === 'string' ? req.query.supervisor_id.trim() : '';
    const constraintOnly = req.query.constraint_only === 'true';
    const groupBy = req.query.group_by === 'supervisor' ? 'supervisor' : 'department';
    const format = typeof req.query.format === 'string' ? req.query.format.toLowerCase() : 'json';

    const rawSettings = await loadSettingsMap({ query });
    const shiftsRes = await query<{ shift_code: string; start_time: string; end_time: string }>(
      `SELECT DISTINCT shift_code, start_time::text, end_time::text
         FROM shifts WHERE is_active = true ORDER BY start_time::text, shift_code`,
    );
    const shiftDefs: Array<{ shift_code: string; start_time: string; end_time: string }> = [];
    for (const s of shiftsRes.rows) {
      if (!shiftDefs.some((x) => x.shift_code === s.shift_code)) shiftDefs.push(s);
    }
    const shiftOptions = shiftDefs.map((s) => s.shift_code);

    // Default shift selection when omitted or 'AUTO': pick shift currently in progress or next starting in IST
    let shiftFilter = rawShift;
    if (!shiftFilter || shiftFilter.toUpperCase() === 'AUTO') {
      if (shiftDefs.length > 0) {
        const nowIst = new Date(Date.now() + 330 * 60_000);
        const nowMin = nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes();
        const parseMin = (t: string) => {
          const [h, m] = t.split(':').map(Number);
          return (h || 0) * 60 + (m || 0);
        };
        const currentShift = shiftDefs.find((s) => {
          const sm = parseMin(s.start_time);
          const em = parseMin(s.end_time);
          return em > sm ? nowMin >= sm && nowMin < em : nowMin >= sm || nowMin < em;
        });
        const nextShift = shiftDefs.find((s) => parseMin(s.start_time) >= nowMin);
        shiftFilter = (currentShift || nextShift || shiftDefs[0]).shift_code;
      } else {
        shiftFilter = 'ALL';
      }
    }

    // Compute Prev / Next shift navigation links
    const addDay = (d: string, delta: number) => {
      const dt = new Date(`${d}T00:00:00Z`);
      dt.setUTCDate(dt.getUTCDate() + delta);
      return dt.toISOString().slice(0, 10);
    };
    let prevShift = { date: addDay(dateStr, -1), shift_code: shiftFilter };
    let nextShift = { date: addDay(dateStr, 1), shift_code: shiftFilter };
    if (shiftFilter !== 'ALL' && shiftOptions.length > 0) {
      const idx = shiftOptions.indexOf(shiftFilter);
      if (idx >= 0) {
        prevShift = idx > 0
          ? { date: dateStr, shift_code: shiftOptions[idx - 1] }
          : { date: addDay(dateStr, -1), shift_code: shiftOptions[shiftOptions.length - 1] };
        nextShift = idx < shiftOptions.length - 1
          ? { date: dateStr, shift_code: shiftOptions[idx + 1] }
          : { date: addDay(dateStr, 1), shift_code: shiftOptions[0] };
      }
    }

    const dayStartMs = Date.parse(`${dateStr}T00:00:00+05:30`);
    const dayEndMs = dayStartMs + 86_400_000;

    const machinesRes = await query<{
      id: string; code: string; name: string; status: string;
      department_id: string | null; department_name: string | null;
      supervisor_employee_id: string | null; supervisor_name: string | null;
      machine_group_id: string; group_code: string;
    }>(
      `SELECT m.id, m.code, m.name, m.status, m.department_id, COALESCE(d.name, 'Unassigned') AS department_name,
              d.supervisor_employee_id, sup.name AS supervisor_name,
              m.machine_group_id, mg.code AS group_code
         FROM machines m
         JOIN machine_groups mg ON mg.id = m.machine_group_id
         LEFT JOIN departments d ON d.id = m.department_id
         LEFT JOIN employees sup ON sup.id = d.supervisor_employee_id
        WHERE m.is_active = true
        ORDER BY COALESCE(d.name, 'Unassigned'), m.code`,
    );

    const opsRes = await query<{
      operation_id: string; machine_id: string; planned_start: Date; planned_end: Date;
      order_no: string; batch_code: string; item_name: string; op_name: string;
      output_qty: string; uom: string; setup_applied_min: number; operators_needed: number;
      assigned_count: number; short_mat: number; due_date: Date | string; status: string;
    }>(
      `SELECT op.id AS operation_id, os.machine_id, os.planned_start, os.planned_end,
              o.order_no, b.batch_code, i.name AS item_name, op.name AS op_name,
              op.output_qty, ol.uom, op.setup_applied_min, op.operators_needed,
              (SELECT COUNT(*)::int FROM assignments a WHERE a.operation_id = op.id AND a.scenario_id = $1 AND a.is_active = true) AS assigned_count,
              (SELECT COUNT(*)::int FROM material_requirements mr WHERE mr.batch_id = op.batch_id AND mr.step_code = op.step_code AND mr.status = 'Short' AND mr.is_active = true) AS short_mat,
              b.due_date, op.status
         FROM operation_schedules os
         JOIN operations op ON op.id = os.operation_id
         JOIN batches b ON b.id = op.batch_id
         JOIN jobs j ON j.id = b.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
         JOIN items i ON i.id = ol.item_id
        WHERE os.scenario_id = $1 AND os.is_active = true AND op.is_active = true AND op.status <> 'Cancelled'
          AND os.planned_end >= $2::timestamptz AND os.planned_start <= $3::timestamptz
        ORDER BY os.planned_start`,
      [scenarioId, new Date(dayStartMs - 86_400_000).toISOString(), new Date(dayEndMs + 2 * 86_400_000).toISOString()],
    );

    const assignRes = await query<{ operation_id: string; employee_id: string; employee_name: string }>(
      `SELECT a.operation_id, a.employee_id, e.name AS employee_name
         FROM assignments a
         JOIN employees e ON e.id = a.employee_id
        WHERE a.scenario_id = $1 AND a.is_active = true AND a.employee_id IS NOT NULL
        ORDER BY e.name`,
      [scenarioId],
    );
    const opsOperators = new Map<string, string[]>();
    for (const a of assignRes.rows) {
      if (!opsOperators.has(a.operation_id)) opsOperators.set(a.operation_id, []);
      opsOperators.get(a.operation_id)!.push(a.employee_name);
    }

    const dtRes = await query<{ machine_id: string; reason: string; start_time: Date; end_time: Date }>(
      `SELECT machine_id, reason, start_at AS start_time, end_at AS end_time FROM machine_downtime
        WHERE is_active = true AND end_at >= $1::timestamptz AND start_at <= $2::timestamptz`,
      [new Date(dayStartMs).toISOString(), new Date(dayEndMs + 86_400_000).toISOString()],
    );

    const pinnedKey = getPinnedConstraintKey(rawSettings);
    const activeShiftDef = shiftFilter !== 'ALL' ? shiftDefs.find((s) => s.shift_code === shiftFilter) : null;
    const shiftWinBounds = (dBaseMs: number, sDef: { start_time: string; end_time: string }) => {
      const [sh, sm] = sDef.start_time.split(':').map(Number);
      const [eh, em] = sDef.end_time.split(':').map(Number);
      const startMin = (sh || 0) * 60 + (sm || 0);
      const endMin = (eh || 0) * 60 + (em || 0);
      const wStart = dBaseMs + startMin * 60_000;
      const wEnd = dBaseMs + (endMin <= startMin ? endMin + 1440 : endMin) * 60_000;
      return { wStart, wEnd };
    };

    let winStartMs = dayStartMs;
    let winEndMs = dayEndMs;
    if (activeShiftDef) {
      const b = shiftWinBounds(dayStartMs, activeShiftDef);
      winStartMs = b.wStart;
      winEndMs = b.wEnd;
    }

    const filteredMachines = machinesRes.rows
      .map((rawM) => ({
        ...rawM,
        is_constraint: isGroupConstraint({ id: rawM.machine_group_id, code: rawM.group_code }, pinnedKey),
      }))
      .filter((m) => (!departmentId || m.department_id === departmentId))
      .filter((m) => (!supervisorId || m.supervisor_employee_id === supervisorId))
      .filter((m) => (!constraintOnly || m.is_constraint));

    const cards = filteredMachines.map((m) => {
      const mOps = opsRes.rows
        .filter((o) => o.machine_id === m.id)
        .filter((o) => new Date(o.planned_end).getTime() > winStartMs && new Date(o.planned_start).getTime() < winEndMs)
        .map((o) => {
          const opStartMs = new Date(o.planned_start).getTime();
          const opEndMs = new Date(o.planned_end).getTime();
          const sMs = Math.max(winStartMs, opStartMs);
          const eMs = Math.min(winEndMs, opEndMs);
          const inShiftMin = Math.max(0, (eMs - sMs) / 60_000);
          const outQty = Number(o.output_qty || 0);
          const isWhole = ['nos', 'set'].includes((o.uom || '').toLowerCase());

          // T41: compute curve across every shift window spanned by [opStartMs, opEndMs)
          let targetQty = outQty;
          if (activeShiftDef && shiftDefs.length > 0) {
            const touched: Array<{ shift_code: string; date: string; start_ms: number; end_ms: number; op_working_min_in_shift: number }> = [];
            const firstDay = addDay(toIstDateOnly(new Date(opStartMs)), -1);
            const lastDay = addDay(toIstDateOnly(new Date(opEndMs)), 1);
            let curD = firstDay;
            let guardDays = 0;
            while (curD <= lastDay && guardDays < 30) {
              const base = Date.parse(`${curD}T00:00:00+05:30`);
              for (const sd of shiftDefs) {
                const wb = shiftWinBounds(base, sd);
                const ov = Math.max(0, Math.min(opEndMs, wb.wEnd) - Math.max(opStartMs, wb.wStart)) / 60_000;
                if (ov > 0.01) {
                  touched.push({
                    shift_code: sd.shift_code,
                    date: curD,
                    start_ms: wb.wStart,
                    end_ms: wb.wEnd,
                    op_working_min_in_shift: ov,
                  });
                }
              }
              curD = addDay(curD, 1);
              guardDays += 1;
            }
            if (touched.length > 0) {
              const curve = computeShiftTargets(outQty, isWhole, touched);
              const hit = curve.find((c) => c.date === dateStr && c.shift_code === shiftFilter);
              if (hit) targetQty = hit.target;
            }
          }

          const notes: string[] = [];
          if (m.is_constraint) notes.push('Constraint');
          if (o.short_mat > 0) notes.push('Material short');
          if (o.assigned_count < o.operators_needed) notes.push(`Needs ${o.operators_needed - o.assigned_count} more`);
          return {
            ...o,
            operators: opsOperators.get(o.operation_id) || [],
            time_in_shift: `${formatIstDateTimeShort(new Date(sMs)).slice(-5)}-${formatIstDateTimeShort(new Date(eMs)).slice(-5)}`,
            shift_target: targetQty,
            notes,
            in_shift_hours: Math.round((inShiftMin / 60) * 100) / 100,
          };
        });
      const mDt = dtRes.rows.filter((d) => d.machine_id === m.id && new Date(d.end_time).getTime() > winStartMs && new Date(d.start_time).getTime() < winEndMs);
      return { machine: m, operations: mOps, downtime: mDt };
    });

    const allOps = cards.flatMap((c) => c.operations);

    if (format === 'csv') {
      const header = 'date,shift_code,department,supervisor,machine_code,machine_name,time,order_no,batch_code,item_name,operation,shift_target,uom,operators,material,notes';
      const lines: string[] = [header];
      for (const c of cards) {
        for (const op of c.operations) {
          lines.push([
            dateStr, shiftFilter, c.machine.department_name || 'Unassigned', c.machine.supervisor_name || '',
            c.machine.code, c.machine.name, op.time_in_shift, op.order_no, op.batch_code, op.item_name,
            op.op_name, op.shift_target, op.uom, op.operators.join('; '), op.short_mat > 0 ? 'Short' : 'Ready',
            op.notes.join('; '),
          ].map(csvEsc).join(','));
        }
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'shift_plan', entityId: `${dateStr}:${shiftFilter}`, action: 'Export', after: { format: 'csv', rows: lines.length - 1 } });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="shift-plan-${dateStr}-${shiftFilter}.csv"`);
      res.send(lines.join('\n'));
      return;
    }

    if (format === 'pdf') {
      const groupsMap = new Map<string, typeof cards>();
      for (const c of cards) {
        if (c.operations.length === 0 && c.downtime.length === 0) continue;
        const gKey = groupBy === 'supervisor'
          ? (c.machine.supervisor_name || 'Unassigned supervisor')
          : (c.machine.department_name || 'Unassigned');
        if (!groupsMap.has(gKey)) groupsMap.set(gKey, []);
        groupsMap.get(gKey)!.push(c);
      }
      if (groupsMap.size === 0) {
        groupsMap.set('Shift Plan', cards.slice(0, 1));
      }
      const sections = Array.from(groupsMap.entries()).map(([groupTitle, gCards]) => {
        const rows: string[][] = [];
        for (const c of gCards) {
          if (c.operations.length === 0) {
            rows.push([`${c.machine.code} ${c.machine.name}`, '-', '-', '-', 'No operations scheduled', '-', '', '-']);
          } else {
            for (const op of c.operations) {
              rows.push([
                c.machine.code,
                op.time_in_shift,
                `${op.order_no} / ${op.batch_code}`,
                op.item_name,
                op.op_name,
                `${op.shift_target} ${op.uom}`,
                '', // Blank 'Actual quantity' column (Section 27.5)
                op.notes.join(', ') || (op.short_mat > 0 ? 'Short' : 'OK'),
              ]);
            }
          }
        }
        return {
          heading: `${groupBy === 'supervisor' ? 'Supervisor' : 'Department'}: ${groupTitle}`,
          subheading: `Date: ${dateStr} | Shift: ${shiftFilter} | Operations: ${gCards.reduce((s, c) => s + c.operations.length, 0)}`,
          columns: [
            { header: 'Machine', width: 65 },
            { header: 'Time', width: 68 },
            { header: 'Order / Batch', width: 92 },
            { header: 'Item', width: 95 },
            { header: 'Operation', width: 85 },
            { header: 'Target', width: 52, align: 'right' as const },
            { header: 'Actual qty', width: 55, align: 'right' as const },
            { header: 'Notes', width: 65 },
          ],
          rows,
          signatureLine: `Supervisor sign-off (${groupTitle}):`,
        };
      });

      const buf = buildPdfBuffer({
        title: `Shift Plan - ${dateStr} (${shiftFilter})`,
        subtitle: `Grouped by ${groupBy === 'supervisor' ? 'Supervisor' : 'Department'}`,
        orientation: 'portrait',
        pageBreakBetweenSections: true,
        sections,
      });
      await writeAuditLog({ userId: req.user!.id, entity: 'shift_plan', entityId: `${dateStr}:${shiftFilter}`, action: 'Export', after: { format: 'pdf' } });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="shift-plan-${dateStr}-${shiftFilter}.pdf"`);
      res.send(buf);
      return;
    }

    res.json({
      date: dateStr,
      shift_code: shiftFilter,
      shifts: shiftOptions,
      prev_shift: prevShift,
      next_shift: nextShift,
      tiles: {
        machines_in_use: cards.filter((c) => c.operations.length > 0).length,
        operations: allOps.length,
        planned_run_hours: Math.round(allOps.reduce((s, o) => s + o.in_shift_hours, 0) * 10) / 10,
        operators_needed: allOps.reduce((s, o) => s + Number(o.operators_needed || 0), 0),
        operators_assigned: allOps.reduce((s, o) => s + Number(o.assigned_count || 0), 0),
        material_short: allOps.filter((o) => o.short_mat > 0).length,
        constraint_ops: cards.filter((c) => c.machine.is_constraint).reduce((s, c) => s + c.operations.length, 0),
      },
      cards,
    });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/schedule/shift-plan/email', requireCapability('shift_plan', 'edit'), async (req, res, next) => {
  try {
    const dateStr = typeof req.body?.date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.date)
      ? req.body.date
      : toIstDateOnly(new Date());
    const shiftCode = typeof req.body?.shift_code === 'string' ? req.body.shift_code : 'ALL';

    const deptsRes = await query<{
      id: string;
      name: string;
      supervisor_name: string | null;
      supervisor_email: string | null;
    }>(
      `SELECT d.id, d.name, sup.name AS supervisor_name, sup_u.email AS supervisor_email
         FROM departments d
         LEFT JOIN employees sup ON sup.id = d.supervisor_employee_id AND sup.is_active = true
         LEFT JOIN LATERAL (
           SELECT u.email FROM users u
            WHERE u.employee_id = sup.id AND u.is_active = true AND u.status = 'Active'
            ORDER BY u.created_at ASC
            LIMIT 1
         ) sup_u ON true
        WHERE d.is_active = true
        ORDER BY d.name`,
    );

    const sent: Array<{ department: string; supervisor: string; email: string }> = [];
    const skipped: Array<{ department: string; supervisor: string | null; reason: string }> = [];
    for (const d of deptsRes.rows) {
      if (d.supervisor_name && d.supervisor_email) {
        sent.push({ department: d.name, supervisor: d.supervisor_name, email: d.supervisor_email });
      } else {
        skipped.push({
          department: d.name,
          supervisor: d.supervisor_name,
          reason: 'No email',
        });
      }
    }

    await writeAuditLog({
      userId: req.user!.id,
      entity: 'shift_plan',
      entityId: `${dateStr}:${shiftCode}`,
      action: 'Update',
      after: { action: 'email_supervisors', sent_count: sent.length, skipped_count: skipped.length, sent, skipped },
    });

    res.json({
      ok: true,
      date: dateStr,
      shift_code: shiftCode,
      sent,
      skipped,
      toast: sent.length > 0
        ? `Sent shift plan to ${sent.length} supervisor(s)${skipped.length > 0 ? `; ${skipped.length} skipped (No email).` : '.'}`
        : `No supervisor emails configured (${skipped.length} skipped: No email).`,
    });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/schedule/day-plan', requireCapability('day_plan', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const today = toIstDateOnly(new Date());
    const fromDate = typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : today;
    const days = Math.min(28, Math.max(1, Number(req.query.days || 7)));
    const departmentId = typeof req.query.department_id === 'string' ? req.query.department_id.trim() : '';
    const groupId = typeof req.query.group_id === 'string' ? req.query.group_id.trim() : '';
    const format = typeof req.query.format === 'string' ? req.query.format.toLowerCase() : 'json';

    const fromMs = Date.parse(`${fromDate}T00:00:00+05:30`);
    const toMs = fromMs + days * 86_400_000;

    const dates: string[] = [];
    for (let i = 0; i < days; i++) {
      dates.push(toIstDateOnly(new Date(fromMs + i * 86_400_000 + 3_600_000)));
    }

    const [rawSettings, machinesRes, opsRes, dtRes, assignRes] = await Promise.all([
      loadSettingsMap({ query }),
      query<{ id: string; code: string; name: string; status: string; machine_group_id: string; group_code: string; group_name: string; department_id: string | null; department_name: string | null }>(
        `SELECT m.id, m.code, m.name, m.status, m.machine_group_id, mg.code AS group_code, mg.name AS group_name,
                m.department_id, d.name AS department_name
           FROM machines m
           JOIN machine_groups mg ON mg.id = m.machine_group_id
           LEFT JOIN departments d ON d.id = m.department_id
          WHERE m.is_active = true
          ORDER BY mg.code, m.code`,
      ),
      query<{
        operation_id: string; machine_id: string; planned_start: Date; planned_end: Date; locked: boolean;
        order_no: string; batch_code: string; item_code: string; item_name: string; op_name: string; step_code: string;
        status: string; due_date: Date | string; output_qty: string; uom: string; short_mat: number;
      }>(
        `SELECT op.id AS operation_id, os.machine_id, os.planned_start, os.planned_end, os.locked,
                o.order_no, b.batch_code, i.code AS item_code, i.name AS item_name, op.name AS op_name, op.step_code,
                op.status, b.due_date, op.output_qty, ol.uom,
                (SELECT COUNT(*)::int FROM material_requirements mr WHERE mr.batch_id = op.batch_id AND mr.step_code = op.step_code AND mr.status = 'Short' AND mr.is_active = true) AS short_mat
           FROM operation_schedules os
           JOIN operations op ON op.id = os.operation_id
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN orders o ON o.id = ol.order_id
           JOIN items i ON i.id = ol.item_id
          WHERE os.scenario_id = $1 AND os.is_active = true AND op.is_active = true AND op.status <> 'Cancelled'
            AND os.planned_end >= $2::timestamptz AND os.planned_start <= $3::timestamptz
          ORDER BY os.planned_start ASC`,
        [scenarioId, new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
      ),
      query<{ machine_id: string; reason: string; start_time: Date; end_time: Date }>(
        `SELECT machine_id, reason, start_at AS start_time, end_at AS end_time FROM machine_downtime
          WHERE is_active = true AND end_at >= $1::timestamptz AND start_at <= $2::timestamptz`,
        [new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
      ),
      query<{ operation_id: string; employee_name: string }>(
        `SELECT a.operation_id, e.name AS employee_name
           FROM assignments a JOIN employees e ON e.id = a.employee_id
          WHERE a.scenario_id = $1 AND a.is_active = true AND a.employee_id IS NOT NULL
          ORDER BY e.name`,
        [scenarioId],
      ),
    ]);

    const opsOperators = new Map<string, string[]>();
    for (const a of assignRes.rows) {
      if (!opsOperators.has(a.operation_id)) opsOperators.set(a.operation_id, []);
      opsOperators.get(a.operation_id)!.push(a.employee_name);
    }

    const filteredMachines = machinesRes.rows
      .filter((m) => (!departmentId || m.department_id === departmentId))
      .filter((m) => (!groupId || m.machine_group_id === groupId));

    const pinnedKey = getPinnedConstraintKey(rawSettings);
    const { calendars } = await buildMachineCalendarMap({ query }, fromDate, Math.max(7, days), filteredMachines.map((m) => m.id));
    const rows = filteredMachines.map((rawM) => {
      const m = {
        ...rawM,
        is_constraint: isGroupConstraint({ id: rawM.machine_group_id, code: rawM.group_code }, pinnedKey),
      };
      const cal = calendars.get(m.id);
      const mOps = opsRes.rows.filter((o) => o.machine_id === m.id);
      const mDt = dtRes.rows.filter((d) => d.machine_id === m.id);
      const cells = dates.map((dStr, idx) => {
        const dStart = fromMs + idx * 86_400_000;
        const dEnd = dStart + 86_400_000;
        const dayOps = mOps.filter((o) => new Date(o.planned_end).getTime() > dStart && new Date(o.planned_start).getTime() < dEnd);
        const bookedMin = dayOps.reduce((s, o) => {
          const ovS = Math.max(dStart, new Date(o.planned_start).getTime());
          const ovE = Math.min(dEnd, new Date(o.planned_end).getTime());
          return s + Math.max(0, (ovE - ovS) / 60_000);
        }, 0);
        const availMin = cal ? Math.max(0, cal.workingMinutes(idx * 1440, (idx + 1) * 1440)) : 480;
        const dtMin = mDt.reduce((s, d) => {
          const ovS = Math.max(dStart, new Date(d.start_time).getTime());
          const ovE = Math.min(dEnd, new Date(d.end_time).getTime());
          return s + Math.max(0, (ovE - ovS) / 60_000);
        }, 0);
        const pct = availMin > 0 ? Math.round((bookedMin / availMin) * 100) : 0;
        return {
          date: dStr,
          booked_min: Math.round(bookedMin),
          available_min: Math.round(availMin),
          downtime_min: Math.round(dtMin),
          load_pct: pct,
          zone: loadZone(pct),
          operations: dayOps.map((o) => {
            const ovS = Math.max(dStart, new Date(o.planned_start).getTime());
            const ovE = Math.min(dEnd, new Date(o.planned_end).getTime());
            const totalMin = Math.max(1, (new Date(o.planned_end).getTime() - new Date(o.planned_start).getTime()) / 60_000);
            const dayMin = Math.max(0, (ovE - ovS) / 60_000);
            const isWhole = ['nos', 'set'].includes((o.uom || '').toLowerCase());
            const rawShare = (Number(o.output_qty || 0) * dayMin) / totalMin;
            const dayTarget = isWhole ? Math.round(rawShare) : Math.round(rawShare * 1000) / 1000;
            return {
              operation_id: o.operation_id,
              order_no: o.order_no,
              batch_code: o.batch_code,
              item_code: o.item_code,
              item_name: o.item_name,
              op_name: o.op_name,
              step_code: o.step_code,
              status: o.status,
              locked: o.locked,
              uom: o.uom,
              day_target_qty: dayTarget,
              material_status: o.short_mat > 0 ? 'Short' : 'Covered',
              operators: opsOperators.get(o.operation_id) || [],
              time_range: `${formatIstDateTimeShort(new Date(ovS)).slice(-5)}-${formatIstDateTimeShort(new Date(ovE)).slice(-5)}`,
            };
          }),
        };
      });
      return { machine: m, cells };
    });

    if (format === 'csv') {
      const header = `machine_code,machine_name,department,group,${dates.map((d) => `${d}_load_pct,${d}_ops`).join(',')}`;
      const lines = [header];
      for (const r of rows) {
        const cols: string[] = [r.machine.code, r.machine.name, r.machine.department_name || '', r.machine.group_name];
        for (const c of r.cells) {
          cols.push(String(c.load_pct));
          cols.push(c.operations.map((o) => `${o.order_no}:${o.op_name}(${o.time_range})`).join('; '));
        }
        lines.push(cols.map(csvEsc).join(','));
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'day_plan', entityId: fromDate, action: 'Export', after: { format: 'csv', days } });
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="day-plan-${fromDate}.csv"`);
      res.send(lines.join('\n'));
      return;
    }

    if (format === 'pdf') {
      const buf = buildPdfBuffer({
        title: `Day Plan (${fromDate}, ${days} days)`,
        subtitle: 'Machine daily load percentages and scheduled hours',
        orientation: 'landscape',
        sections: [{
          heading: 'Daily Load Summary',
          columns: [
            { header: 'Machine', width: 95 },
            { header: 'Group', width: 85 },
            ...dates.map((d) => ({ header: d.slice(5), width: Math.max(48, Math.floor(560 / Math.max(1, dates.length))), align: 'right' as const })),
          ],
          rows: rows.map((r) => [
            `${r.machine.code} ${r.machine.name}`,
            r.machine.group_name,
            ...r.cells.map((c) => `${c.load_pct}% (${c.operations.length})`),
          ]),
        }],
      });
      await writeAuditLog({ userId: req.user!.id, entity: 'day_plan', entityId: fromDate, action: 'Export', after: { format: 'pdf', days } });
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="day-plan-${fromDate}.pdf"`);
      res.send(buf);
      return;
    }

    res.json({ scenario_id: scenarioId, from: fromDate, days, dates, rows });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

// ============================================================
// Machine View (7) + Downtime (7.6)
// ============================================================
planningRouter.get('/machines/:machineCode/view', requireCapability('machine_view', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const code = String(req.params.machineCode);
    const fromDate = typeof req.query.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.query.from) ? req.query.from : toIstDateOnly(new Date());
    const days = Math.min(28, Math.max(1, Number(req.query.days || 7)));
    const showCompleted = req.query.show_completed === 'true';

    const [rawSettings, mRes] = await Promise.all([
      loadSettingsMap({ query }),
      query<{
        id: string; code: string; name: string; status: string;
        machine_group_id: string; group_code: string; group_name: string;
        department_id: string | null; department_name: string | null;
        speed_factor: string; oee_pct: string;
      }>(
        `SELECT m.id, m.code, m.name, m.status, m.machine_group_id,
                mg.code AS group_code, mg.name AS group_name,
                m.department_id, d.name AS department_name,
                m.speed_factor, m.oee_pct
           FROM machines m
           JOIN machine_groups mg ON mg.id = m.machine_group_id
           LEFT JOIN departments d ON d.id = m.department_id
          WHERE UPPER(m.code) = UPPER($1) AND m.is_active = true
          LIMIT 1`,
        [code],
      ),
    ]);
    const machineRow = mRes.rows[0];
    if (!machineRow) {
      res.status(404).json({ error: { code: 'not_found', message: 'Machine not found.' } });
      return;
    }
    const pinnedKey = getPinnedConstraintKey(rawSettings);
    const machine = {
      ...machineRow,
      is_constraint: isGroupConstraint({ id: machineRow.machine_group_id, code: machineRow.group_code }, pinnedKey),
    };

    const fromMs = Date.parse(`${fromDate}T00:00:00+05:30`);
    const toMs = fromMs + days * 86_400_000;

    const [allMachinesRes, opsRes, dtRes, siblingsRes] = await Promise.all([
      query(`SELECT m.id, m.code, m.name, m.status, m.machine_group_id, mg.name AS group_name FROM machines m JOIN machine_groups mg ON mg.id = m.machine_group_id WHERE m.is_active = true ORDER BY mg.code, m.code`),
      query<{
        operation_id: string; planned_start: Date; planned_end: Date; locked: boolean;
        step_code: string; op_name: string; status: string; planned_minutes: number;
        input_qty: string; uom: string; operators_needed: number;
        order_no: string; customer_name: string; job_no: string; batch_code: string;
        item_name: string; due_date: Date | string; division_id: string; updated_at: Date;
        assigned_count: number; short_mat_count: number;
      }>(
        `SELECT op.id AS operation_id, os.planned_start, os.planned_end, os.locked,
                op.step_code, op.name AS op_name, op.status, op.planned_minutes,
                op.input_qty, ol.uom, op.operators_needed,
                o.order_no, c.name AS customer_name, j.job_no, b.batch_code,
                i.name AS item_name, b.due_date, o.division_id, op.updated_at,
                (SELECT COUNT(*)::int FROM assignments a WHERE a.operation_id = op.id AND a.scenario_id = $1 AND a.is_active = true) AS assigned_count,
                (SELECT COUNT(*)::int FROM material_requirements mr WHERE mr.batch_id = op.batch_id AND mr.step_code = op.step_code AND mr.status = 'Short' AND mr.is_active = true) AS short_mat_count
           FROM operation_schedules os
           JOIN operations op ON op.id = os.operation_id
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN orders o ON o.id = ol.order_id
           JOIN customers c ON c.id = o.customer_id
           JOIN items i ON i.id = ol.item_id
          WHERE os.scenario_id = $1 AND os.machine_id = $2 AND os.is_active = true AND op.is_active = true
            AND os.planned_end >= $3::timestamptz AND os.planned_start <= $4::timestamptz
            ${showCompleted ? '' : "AND op.status <> 'Completed'"}
          ORDER BY os.planned_start ASC`,
        [scenarioId, machine.id, new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
      ),
      query(
        `SELECT id, machine_id, reason, start_at AS start_time, end_at AS end_time, note FROM machine_downtime
          WHERE machine_id = $1 AND is_active = true AND end_at >= $2::timestamptz AND start_at <= $3::timestamptz
          ORDER BY start_at`,
        [machine.id, new Date(fromMs).toISOString(), new Date(toMs).toISOString()],
      ),
      query(
        `SELECT id, code, name, status FROM machines WHERE machine_group_id = $1 AND id <> $2 AND is_active = true AND status = 'Available' ORDER BY code`,
        [machine.machine_group_id, machine.id],
      ),
    ]);

    const { calendars } = await buildMachineCalendarMap({ query }, fromDate, Math.max(7, days), [machine.id]);
    const cal = calendars.get(machine.id);
    const availMin = cal ? Math.max(0, cal.workingMinutes(0, days * 1440)) : days * 480;
    const bookedMin = opsRes.rows.reduce((s, o) => s + Math.max(0, (new Date(o.planned_end).getTime() - new Date(o.planned_start).getTime()) / 60_000), 0);
    const dtMin = dtRes.rows.reduce((s, d) => s + Math.max(0, (new Date(d.end_time).getTime() - new Date(d.start_time).getTime()) / 60_000), 0);
    const loadPct = availMin > 0 ? Math.min(100, Math.round((bookedMin / availMin) * 1000) / 10) : 0;

    const nowMs = Date.now();
    const ops = opsRes.rows.map((o, idx) => {
      const dueStr = typeof o.due_date === 'string' ? o.due_date.slice(0, 10) : toIstDateOnly(o.due_date);
      const dueEndMs = Date.parse(`${dueStr}T23:59:00+05:30`);
      const slackHours = Math.round(((dueEndMs - new Date(o.planned_end).getTime()) / 3_600_000) * 10) / 10;
      return {
        ...o,
        seq: idx + 1,
        due_date: dueStr,
        slack_hours: slackHours,
        late: slackHours < 0,
        material_status: o.short_mat_count > 0 ? 'Short' : 'Covered',
        buffer_zone: slackHours < 0 ? 'Red' : slackHours < 8 ? 'Yellow' : 'Green',
      };
    });

    const activeDt = dtRes.rows.find((d) => new Date(d.start_time).getTime() <= nowMs && new Date(d.end_time).getTime() >= nowMs);
    res.json({
      machine,
      all_machines: allMachinesRes.rows,
      siblings: siblingsRes.rows,
      from: fromDate,
      days,
      cards: {
        status: machine.status,
        down_since: activeDt ? formatIstDateTimeShort(activeDt.start_time) : null,
        load_pct: loadPct,
        overloaded: availMin > 0 && bookedMin > availMin,
        booked_min: Math.round(bookedMin),
        available_min: Math.round(availMin),
        next_free_slot: null,
        in_queue: ops.filter((o) => ['Scheduled', 'Ready'].includes(o.status)).length,
        late: ops.filter((o) => o.late).length,
        downtime_min: Math.round(dtMin),
        oee_pct: null,
      },
      operations: ops,
      downtime: dtRes.rows,
    });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/machines/:machineId/downtime', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      reason: z.enum(['Breakdown', 'Planned maintenance', 'Power cut', 'No operator', 'Other']),
      start_time: z.string(),
      end_time: z.string(),
      note: z.string().max(200).optional().nullable(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Valid reason, start time, and end time are required.' } });
      return;
    }
    if (new Date(parsed.data.end_time).getTime() <= new Date(parsed.data.start_time).getTime()) {
      res.status(422).json({ error: { code: 'validation_error', message: 'End time must be after start time.' } });
      return;
    }
    const created = await withTransaction(async (client) => {
      const r = await client.query(
        `INSERT INTO machine_downtime (machine_id, reason, start_at, end_at, note, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6)
         RETURNING id, machine_id, reason, start_at AS start_time, end_at AS end_time, note, created_at, updated_at, is_active`,
        [req.params.machineId, parsed.data.reason, parsed.data.start_time, parsed.data.end_time, parsed.data.note || null, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'machine_downtime', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] }, client);
      const affected = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM operation_schedules
          WHERE machine_id = $1 AND is_active = true
            AND tstzrange(planned_start, planned_end, '[)') && tstzrange($2::timestamptz, $3::timestamptz, '[)')`,
        [req.params.machineId, parsed.data.start_time, parsed.data.end_time],
      );
      await recalculateLiveSchedule(null, 'downtime', client);
      return { item: r.rows[0], affected_count: Number(affected.rows[0]?.cnt || 0) };
    });
    res.status(201).json(created);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.patch('/downtime/:id', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      reason: z.enum(['Breakdown', 'Planned maintenance', 'Power cut', 'No operator', 'Other']).optional(),
      start_time: z.string().optional(),
      end_time: z.string().optional(),
      note: z.string().max(200).optional().nullable(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid downtime update.' } });
      return;
    }
    const updated = await withTransaction(async (client) => {
      const prev = (await client.query(`SELECT id, machine_id, reason, start_at, end_at, note FROM machine_downtime WHERE id = $1 AND is_active = true`, [req.params.id])).rows[0];
      if (!prev) throw new HttpError(404, 'not_found', 'Downtime record not found.');
      const startTime = parsed.data.start_time ?? new Date(prev.start_at).toISOString();
      const endTime = parsed.data.end_time ?? new Date(prev.end_at).toISOString();
      if (new Date(endTime).getTime() <= new Date(startTime).getTime()) {
        throw new HttpError(422, 'validation_error', 'End time must be after start time.');
      }
      const r = await client.query(
        `UPDATE machine_downtime
            SET reason = COALESCE($2, reason), start_at = $3, end_at = $4,
                note = CASE WHEN $5::boolean THEN $6 ELSE note END,
                updated_at = now(), updated_by = $7
          WHERE id = $1
          RETURNING id, machine_id, reason, start_at AS start_time, end_at AS end_time, note, created_at, updated_at, is_active`,
        [req.params.id, parsed.data.reason ?? null, startTime, endTime, 'note' in parsed.data, parsed.data.note ?? null, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'machine_downtime', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] }, client);
      await recalculateLiveSchedule(null, 'downtime', client);
      return r.rows[0];
    });
    res.json({ item: updated });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.delete('/downtime/:id', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      await client.query(`UPDATE machine_downtime SET is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [req.params.id, req.user!.id]);
      await writeAuditLog({ userId: req.user!.id, entity: 'machine_downtime', entityId: String(req.params.id), action: 'Delete' }, client);
      await recalculateLiveSchedule(null, 'downtime', client);
    });
    res.status(204).end();
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

// ============================================================
// Operations Drawer, Move, Lock, Unschedule, Assignments
// ============================================================
planningRouter.get('/operations/:id', requireCapability('machine_view', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const opRes = await query(
      `SELECT op.*, o.order_no, o.priority, o.status AS order_status, c.name AS customer_name,
              j.job_no, b.batch_code, b.due_date, i.code AS item_code, i.name AS item_name, ol.uom,
              mg.name AS machine_group_name,
              os.machine_id, m.code AS machine_code, m.name AS machine_name,
              os.planned_start, os.planned_end, os.locked
         FROM operations op
         JOIN batches b ON b.id = op.batch_id
         JOIN jobs j ON j.id = b.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
         JOIN customers c ON c.id = o.customer_id
         JOIN items i ON i.id = ol.item_id
         JOIN machine_groups mg ON mg.id = op.machine_group_id
         LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
         LEFT JOIN machines m ON m.id = os.machine_id
        WHERE op.id = $1 AND op.is_active = true`,
      [req.params.id, scenarioId],
    );
    const op = opRes.rows[0];
    if (!op) { res.status(404).json({ error: { code: 'not_found', message: 'Operation not found.' } }); return; }

    const [mats, assigned, eligible, history] = await Promise.all([
      query(
        `SELECT mr.*, i.code AS item_code, i.name AS item_name, i.uom
           FROM material_requirements mr JOIN items i ON i.id = mr.rm_item_id
          WHERE mr.batch_id = $1 AND mr.step_code = $2 AND mr.is_active = true`,
        [op.batch_id, op.step_code],
      ),
      query(
        `SELECT a.id, a.employee_id, e.name AS employee_name, a.skill_id, s.name AS skill_name, a.role, a.shift_code
           FROM assignments a
           LEFT JOIN employees e ON e.id = a.employee_id
           JOIN skills s ON s.id = a.skill_id
          WHERE a.operation_id = $1 AND a.scenario_id = $2 AND a.is_active = true`,
        [op.id, scenarioId],
      ),
      query(
        `SELECT e.id, e.code, e.name, es.skill_id, s.name AS skill_name, es.level
           FROM employees e
           LEFT JOIN employee_skills es ON es.employee_id = e.id AND es.is_active = true
           LEFT JOIN skills s ON s.id = es.skill_id
          WHERE e.is_active = true AND e.status = 'Active'
          ORDER BY e.name`,
      ),
      query(
        `SELECT al.id, al.action, al.before_json, al.after_json, al.created_at, u.name AS user_name
           FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id
          WHERE al.entity_id = $1
          ORDER BY al.created_at DESC LIMIT 50`,
        [op.id],
      ),
    ]);

    res.json({
      operation: op,
      materials: mats.rows,
      assigned: assigned.rows,
      eligible_employees: eligible.rows,
      history: history.rows,
    });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.patch('/operations/:id/schedule', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      scenario_id: z.string().uuid().optional(),
      machine_id: z.string().uuid(),
      planned_start: z.string(),
      force: z.boolean().optional(),
      override_frozen_reason: z.string().optional(),
      expected_updated_at: z.string().optional().nullable(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'machine_id and planned_start are required.' } });
      return;
    }
    const scenarioId = await resolveScenarioId(parsed.data.scenario_id);
    const result = await withTransaction(async (client) => {
      const moved = await validateAndMoveOperationTx(client, {
        operationId: String(req.params.id),
        scenarioId,
        machineId: parsed.data.machine_id,
        plannedStartIso: parsed.data.planned_start,
        force: parsed.data.force,
        overrideFrozenReason: parsed.data.override_frozen_reason,
        expectedUpdatedAt: parsed.data.expected_updated_at,
        userId: req.user!.id,
        userRole: req.user!.role,
      });
      await recalculateLiveSchedule(scenarioId, 'move', client);
      return moved;
    });
    res.json(result);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/operations/:id/lock', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.body?.scenario_id);
    const locked = Boolean(req.body?.locked);
    await withTransaction(async (client) => {
      const r = await client.query(
        `UPDATE operation_schedules SET locked = $3, updated_at = now(), updated_by = $4
          WHERE operation_id = $1 AND scenario_id = $2 AND is_active = true RETURNING id`,
        [req.params.id, scenarioId, locked, req.user!.id],
      );
      if (!r.rows[0]) throw new HttpError(404, 'not_found', 'Scheduled operation not found.');
      await writeAuditLog({ userId: req.user!.id, entity: 'operation_schedule', entityId: String(req.params.id), action: 'Schedule', after: { locked } }, client);
      await recalculateLiveSchedule(scenarioId, 'lock', client);
    });
    res.json({ ok: true, locked, message: locked ? 'Locked' : 'Unlocked' });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/operations/bulk-lock', requireCapability('schedule_board', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      scenario_id: z.string().uuid().optional(),
      operation_ids: z.array(z.string().uuid()).min(1),
      locked: z.boolean(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'operation_ids and locked are required.' } });
      return;
    }
    const scenarioId = await resolveScenarioId(parsed.data.scenario_id);
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE operation_schedules SET locked = $3, updated_at = now(), updated_by = $4
          WHERE operation_id = ANY($1::uuid[]) AND scenario_id = $2 AND is_active = true`,
        [parsed.data.operation_ids, scenarioId, parsed.data.locked, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'operation_schedule', entityId: `bulk:${parsed.data.operation_ids.length}`, action: 'Schedule', after: { locked: parsed.data.locked, count: parsed.data.operation_ids.length } }, client);
      await recalculateLiveSchedule(scenarioId, 'lock', client);
    });
    res.json({ ok: true, count: parsed.data.operation_ids.length });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/operations/:id/unschedule', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.body?.scenario_id);
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE operation_schedules SET is_active = false, updated_at = now(), updated_by = $3
          WHERE operation_id = $1 AND scenario_id = $2 AND is_active = true`,
        [req.params.id, scenarioId, req.user!.id],
      );
      await client.query(
        `UPDATE operations SET status = 'Unscheduled', updated_at = now(), updated_by = $2
          WHERE id = $1 AND status IN ('Scheduled', 'Ready')`,
        [req.params.id, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'operation_schedule', entityId: String(req.params.id), action: 'Schedule', after: { unscheduled: true } }, client);
      await recalculateLiveSchedule(scenarioId, 'move', client);
    });
    res.json({ ok: true });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/operations/:id/assignments', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      scenario_id: z.string().uuid().optional(),
      employee_id: z.string().uuid(),
      skill_id: z.string().uuid(),
      role: z.enum(['Operator', 'Helper']).default('Operator'),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'employee_id and skill_id required.' } }); return; }
    const scenarioId = await resolveScenarioId(parsed.data.scenario_id);
    const created = await withTransaction(async (client) => {
      // R7: validate employee has required skill
      const skillCheck = await client.query<{ id: string }>(
        `SELECT id FROM employee_skills WHERE employee_id = $1 AND skill_id = $2 AND is_active = true LIMIT 1`,
        [parsed.data.employee_id, parsed.data.skill_id],
      );
      if (skillCheck.rows.length === 0) {
        throw new HttpError(409, 'R7', 'Selected employee does not hold the required skill.');
      }

      // Check operation schedule window for leave and overlap conflicts
      const opWin = (await client.query<{ planned_start: Date | null; planned_end: Date | null }>(
        `SELECT planned_start, planned_end FROM operation_schedules
          WHERE operation_id = $1 AND scenario_id = $2 AND is_active = true LIMIT 1`,
        [req.params.id, scenarioId],
      )).rows[0];

      if (opWin?.planned_start && opWin?.planned_end) {
        const sDate = toIstDateOnly(new Date(opWin.planned_start));
        const eDate = toIstDateOnly(new Date(opWin.planned_end));
        const leaveHit = await client.query<{ leave_type: string }>(
          `SELECT leave_type FROM leaves
            WHERE employee_id = $1 AND is_active = true
              AND from_date <= $3::date AND to_date >= $2::date
            LIMIT 1`,
          [parsed.data.employee_id, sDate, eDate],
        );
        if (leaveHit.rows.length > 0) {
          throw new HttpError(409, 'R7', `Employee is on ${leaveHit.rows[0].leave_type} during this operation.`);
        }
        const overlapHit = await client.query<{ order_no: string }>(
          `SELECT o.order_no
             FROM assignments a
             JOIN operation_schedules os ON os.operation_id = a.operation_id AND os.scenario_id = a.scenario_id AND os.is_active = true
             JOIN operations op ON op.id = a.operation_id
             JOIN batches b ON b.id = op.batch_id
             JOIN jobs j ON j.id = b.job_id
             JOIN order_lines ol ON ol.id = j.order_line_id
             JOIN orders o ON o.id = ol.order_id
            WHERE a.employee_id = $1 AND a.scenario_id = $2 AND a.is_active = true
              AND a.operation_id <> $3
              AND os.planned_start < $5::timestamptz AND os.planned_end > $4::timestamptz
            LIMIT 1`,
          [parsed.data.employee_id, scenarioId, req.params.id, opWin.planned_start, opWin.planned_end],
        );
        if (overlapHit.rows.length > 0) {
          throw new HttpError(409, 'R7', `Employee is already assigned to overlapping order ${overlapHit.rows[0].order_no}.`);
        }
      }

      const r = await client.query(
        `INSERT INTO assignments (operation_id, scenario_id, skill_id, role, headcount, employee_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, 1, $5, $6, $6) RETURNING *`,
        [req.params.id, scenarioId, parsed.data.skill_id, parsed.data.role, parsed.data.employee_id, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'assignment', entityId: String(req.params.id), action: 'Schedule', after: r.rows[0] }, client);
      await recalculateLiveSchedule(scenarioId, 'assignment', client);
      return r.rows[0];
    });
    res.status(201).json({ item: created });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.delete('/operations/:id/assignments/:assignmentId', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      await client.query(`UPDATE assignments SET is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [req.params.assignmentId, req.user!.id]);
      await writeAuditLog({ userId: req.user!.id, entity: 'assignment', entityId: String(req.params.id), action: 'Delete', after: { assignment_id: req.params.assignmentId } }, client);
      await recalculateLiveSchedule(null, 'assignment', client);
    });
    res.json({ ok: true });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

// ============================================================
// Auto-plan Queue Jobs (15.1, 7.7, 9.2, T19, T82, T83)
// ============================================================
planningRouter.post('/auto-plan', requireCapability('planning_actions', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      scenario_id: z.string().uuid().optional(),
      scope: z.enum(['all', 'late_only', 'group', 'machine', 'order']).default('all'),
      machine_id: z.string().uuid().optional(),
      group_id: z.string().uuid().optional(),
      order_no: z.string().optional(),
      allow_move_group: z.boolean().optional(),
      time_limit_sec: z.number().min(1).max(300).optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid auto-plan parameters.' } });
      return;
    }
    const scenarioId = await resolveScenarioId(parsed.data.scenario_id);
    const queued = await enqueuePlanningJob({
      jobType: 'auto_plan',
      scenarioId,
      userId: req.user!.id,
      payload: {
        scope: parsed.data.scope,
        machineId: parsed.data.machine_id,
        groupId: parsed.data.group_id,
        orderNo: parsed.data.order_no,
        allowMoveGroup: parsed.data.allow_move_group,
        timeLimitSec: parsed.data.time_limit_sec,
      },
    });
    res.status(202).json(queued);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/jobs/:id', requireAuth, requireCsrf, async (req, res, next) => {
  try {
    if (!canView(req.user!.role, 'planning_workspace') && !canView(req.user!.role, 'settings_users')) {
      res.status(403).json({ error: { code: 'forbidden', message: `Your role (${req.user!.role}) does not have permission for this action.` } });
      return;
    }
    const job = await getPlanningJob(String(req.params.id));
    if (!job) { res.status(404).json({ error: { code: 'not_found', message: 'Job not found.' } }); return; }
    res.json(job);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/plan-runs', requireCapability('planning_workspace', 'view'), async (_req, res, next) => {
  try {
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
      user_name: string | null;
    }>(
      `SELECT jq.id, jq.job_type, jq.status, jq.result, jq.error_message, jq.started_at, jq.finished_at, jq.created_at, jq.payload,
              u.name AS user_name
         FROM jobs_queue jq
         LEFT JOIN users u ON u.id = jq.created_by
        WHERE jq.is_active = true
        ORDER BY jq.created_at DESC
        LIMIT 50`,
    );
    res.json({ items: r.rows });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/plan-runs/:id', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const r = await query(
      `SELECT jq.*, u.name AS user_name
         FROM jobs_queue jq
         LEFT JOIN users u ON u.id = jq.created_by
        WHERE jq.id = $1 AND jq.is_active = true`,
      [req.params.id],
    );
    if (!r.rows[0]) { res.status(404).json({ error: { code: 'not_found', message: 'Plan run not found.' } }); return; }
    res.json({ item: r.rows[0] });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/jobs/:id/cancel', requireCapability('planning_actions', 'edit'), async (req, res, next) => {
  try {
    await cancelPlanningJob(String(req.params.id));
    await writeAuditLog({ userId: req.user!.id, entity: 'job_queue', entityId: String(req.params.id), action: 'Update', after: { status: 'cancelled' } });
    res.json({ ok: true });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/jobs/:id/apply', requireCapability('planning_actions', 'edit'), async (req, res, next) => {
  try {
    const job = await getPlanningJob(String(req.params.id));
    if (!job || job.status !== 'succeeded') {
      res.status(422).json({ error: { code: 'validation_error', message: 'Job has not finished successfully.' } });
      return;
    }
    const result = job.result as {
      placements?: Array<{ operation_id: string; machine_id: string; planned_start: string; planned_end: string }>;
      batch_releases?: Array<{ batch_id: string; planned_release_date: string }>;
    } | null;
    const placements = result?.placements || [];
    const batchReleases = result?.batch_releases || [];
    const asNewScenarioName = typeof req.body?.as_new_scenario_name === 'string' ? req.body.as_new_scenario_name.trim() : '';

    const out = await withTransaction(async (client) => {
      let targetScenarioId = await resolveScenarioId(req.body?.scenario_id);
      if (asNewScenarioName) {
        const scen = await createScenarioTx(client, { name: asNewScenarioName, basedOnId: targetScenarioId, userId: req.user!.id });
        targetScenarioId = scen.id;
      }
      const applied = await applyAutoPlanPlacementsTx(client, targetScenarioId, placements, req.user!.id, batchReleases);
      return { scenario_id: targetScenarioId, ...applied };
    });
    res.json(out);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

// ============================================================
// Scenarios (9.3, 9.4, 9.5, T09, T10)
// ============================================================
planningRouter.post('/scenarios', requireCapability('schedule_board', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      name: z.string().trim().min(2).max(40),
      based_on_scenario_id: z.string().uuid().optional().nullable(),
      note: z.string().max(200).optional().nullable(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Scenario name must be 2 to 40 characters.' } });
      return;
    }
    const item = await withTransaction((client) =>
      createScenarioTx(client, { name: parsed.data.name, basedOnId: parsed.data.based_on_scenario_id, note: parsed.data.note, userId: req.user!.id }),
    );
    res.status(201).json({ item });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/scenarios/:id/compare', requireCapability('schedule_board', 'view'), async (req, res, next) => {
  try {
    const comp = await compareScenarioWithLive(String(req.params.id));
    res.json(comp);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/scenarios/:id/publish', requireCapability('schedule_board', 'edit'), async (req, res, next) => {
  try {
    const mode = req.body?.mode === 'overwrite' ? 'overwrite' : 'keep_live';
    const out = await withTransaction((client) => publishScenarioToLiveTx(client, String(req.params.id), req.user!.id, mode));
    res.json(out);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.delete('/scenarios/:id', requireCapability('schedule_board', 'edit'), async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      const s = (await client.query<{ is_live: boolean; name: string }>(`SELECT is_live, name FROM scenarios WHERE id = $1 AND is_active = true`, [req.params.id])).rows[0];
      if (!s) throw new HttpError(404, 'not_found', 'Scenario not found.');
      if (s.is_live) throw new HttpError(422, 'validation_error', 'Live scenario cannot be discarded.');
      await client.query(`UPDATE operation_schedules SET is_active = false WHERE scenario_id = $1`, [req.params.id]);
      await client.query(`UPDATE assignments SET is_active = false WHERE scenario_id = $1`, [req.params.id]);
      await client.query(`UPDATE scenarios SET is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [req.params.id, req.user!.id]);
      await writeAuditLog({ userId: req.user!.id, entity: 'scenario', entityId: String(req.params.id), action: 'Delete', after: { name: s.name } }, client);
    });
    res.status(204).end();
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

// ============================================================
// Saved Views & Filter Presets (27.2, 30.7, T59 — max 10/user)
// ============================================================
planningRouter.get('/saved-views', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const kind = req.query.kind === 'planning_filter' ? 'planning_filter' : 'schedule';
    const r = await query(
      `SELECT id, name, kind, definition, created_at FROM saved_views
        WHERE user_id = $1 AND kind = $2 AND is_active = true ORDER BY name ASC`,
      [req.user!.id, kind],
    );
    res.json({ items: r.rows });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/saved-views', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const parsed = z.object({
      name: z.string().trim().min(1).max(80),
      kind: z.enum(['schedule', 'planning_filter']),
      definition: z.record(z.string(), z.unknown()),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Name and definition required.' } });
      return;
    }
    const cnt = await query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM saved_views WHERE user_id = $1 AND kind = $2 AND is_active = true`, [req.user!.id, parsed.data.kind]);
    if (Number(cnt.rows[0]?.cnt || 0) >= 10) {
      res.status(409).json({ error: { code: 'limit_reached', message: 'You can save at most 10 views. Delete one first.' } });
      return;
    }
    const r = await query(
      `INSERT INTO saved_views (user_id, name, kind, definition, created_by, updated_by)
       VALUES ($1, $2, $3, $4::jsonb, $1, $1) RETURNING id, name, kind, definition, created_at`,
      [req.user!.id, parsed.data.name, parsed.data.kind, JSON.stringify(parsed.data.definition)],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'saved_view', entityId: String(r.rows[0].id), action: 'Create', after: { name: parsed.data.name, kind: parsed.data.kind } });
    res.status(201).json({ item: r.rows[0] });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.delete('/saved-views/:id', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const upd = await query(
      `UPDATE saved_views SET is_active = false, updated_at = now(), updated_by = $2
        WHERE id = $1 AND user_id = $2 AND is_active = true RETURNING id, name`,
      [req.params.id, req.user!.id],
    );
    if (upd.rows.length > 0) {
      await writeAuditLog({ userId: req.user!.id, entity: 'saved_view', entityId: String(req.params.id), action: 'Delete', after: { name: upd.rows[0].name } });
    }
    res.status(204).end();
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

// ============================================================
// Order View (8) + Split/Merge Batch (8.7)
// ============================================================
planningRouter.get('/orders/:orderNo/view', requireCapability('order_view', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const oRes = await query(
      `SELECT o.*, c.code AS customer_code, c.name AS customer_name, c.priority_class, d.name AS division_name
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         LEFT JOIN divisions d ON d.id = o.division_id
        WHERE UPPER(o.order_no) = UPPER($1) AND o.is_active = true`,
      [req.params.orderNo],
    );
    const order = oRes.rows[0];
    if (!order) { res.status(404).json({ error: { code: 'not_found', message: 'Order not found.' } }); return; }

    const [linesRes, opsRes, linksRes, matsRes, progressRes, despatchesRes, historyRes] = await Promise.all([
      query(
        `SELECT ol.*, i.code AS item_code, i.name AS item_name, j.id AS job_id, j.job_no, j.status AS job_status,
                (SELECT COUNT(*)::int FROM batches b WHERE b.job_id = j.id AND b.is_active = true) AS batch_count,
                (ol.material_shortage_manual OR EXISTS (
                  SELECT 1 FROM material_requirements mr
                   WHERE mr.job_id = j.id AND mr.is_active = true AND mr.status = 'Short'
                )) AS material_shortage
           FROM order_lines ol
           JOIN items i ON i.id = ol.item_id
           LEFT JOIN jobs j ON j.order_line_id = ol.id AND j.is_active = true
          WHERE ol.order_id = $1 AND ol.is_active = true ORDER BY ol.line_no`,
        [order.id],
      ),
      query(
        `SELECT op.*, ol.id AS order_line_id, ol.line_no, b.batch_code, b.due_date, b.id AS batch_id,
                m.code AS machine_code, m.name AS machine_name, mg.name AS machine_group_name,
                os.machine_id, os.planned_start, os.planned_end, os.locked,
                (SELECT COUNT(*)::int FROM assignments a WHERE a.operation_id = op.id AND a.scenario_id = $2 AND a.is_active = true) AS assigned_count,
                (SELECT COUNT(*)::int FROM material_requirements mr WHERE mr.batch_id = op.batch_id AND mr.step_code = op.step_code AND mr.status = 'Short' AND mr.is_active = true) AS short_mat_count
           FROM operations op
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN machine_groups mg ON mg.id = op.machine_group_id
           LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
           LEFT JOIN machines m ON m.id = os.machine_id
          WHERE ol.order_id = $1 AND op.is_active = true AND op.status <> 'Cancelled'
          ORDER BY ol.line_no, b.batch_no, op.routing_seq`,
        [order.id, scenarioId],
      ),
      query(
        `SELECT olk.* FROM operation_links olk
           JOIN operations op ON op.id = olk.successor_operation_id
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
          WHERE ol.order_id = $1 AND olk.is_active = true`,
        [order.id],
      ),
      query(
        `SELECT mr.*, ol.line_no, b.batch_code, b.batch_no, i.code AS item_code, i.name AS item_name, i.uom, i.std_cost_paise
           FROM material_requirements mr
           JOIN batches b ON b.id = mr.batch_id
           JOIN jobs j ON j.id = mr.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN items i ON i.id = mr.rm_item_id
          WHERE ol.order_id = $1 AND mr.is_active = true
          ORDER BY b.batch_no NULLS LAST, mr.step_code, mr.needed_by NULLS LAST, i.code`,
        [order.id],
      ),
      query(
        `SELECT pl.id, pl.operation_id, pl.event, pl.at AS event_time, pl.employee_id,
                pl.qty_done, pl.qty_scrap, pl.note, op.name AS op_name, op.step_code, e.name AS operator_name
           FROM progress_logs pl
           JOIN operations op ON op.id = pl.operation_id
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           LEFT JOIN employees e ON e.id = pl.employee_id
          WHERE ol.order_id = $1 AND pl.is_active = true
          ORDER BY pl.at DESC LIMIT 100`,
        [order.id],
      ),
      query(`SELECT * FROM despatches WHERE order_id = $1 AND is_active = true ORDER BY despatch_date DESC`, [order.id]),
      query(
        `SELECT al.*, u.name AS user_name FROM audit_logs al LEFT JOIN users u ON u.id = al.user_id
          WHERE al.entity_id = $1 OR al.entity_id LIKE $2
          ORDER BY al.created_at DESC LIMIT 100`,
        [order.order_no, `${order.order_no}:%`],
      ),
    ]);

    const firstDue = linesRes.rows.length > 0
      ? linesRes.rows.reduce((m, l) => {
          const d = typeof l.due_date === 'string' ? l.due_date.slice(0, 10) : toIstDateOnly(l.due_date);
          return d < m ? d : m;
        }, typeof linesRes.rows[0].due_date === 'string' ? linesRes.rows[0].due_date.slice(0, 10) : toIstDateOnly(linesRes.rows[0].due_date))
      : null;
    const latestEnd = opsRes.rows.reduce<Date | null>((max, o) => {
      if (!o.planned_end) return max;
      const d = new Date(o.planned_end);
      return !max || d > max ? d : max;
    }, null);
    const totalMin = opsRes.rows.reduce((s, o) => s + Number(o.planned_minutes || 0), 0);
    const doneMin = opsRes.rows.filter((o) => o.status === 'Completed').reduce((s, o) => s + Number(o.planned_minutes || 0), 0);
    const health = deriveOrderHealth(order.status, firstDue, latestEnd ? toIstDateOnly(latestEnd) : null);

    res.json({
      order,
      summary: {
        first_due_date: firstDue,
        predicted_finish: latestEnd ? latestEnd.toISOString() : null,
        days_to_due: health.days_to_due,
        health: health.health,
        progress_pct: totalMin > 0 ? Math.round((doneMin / totalMin) * 100) : 0,
      },
      lines: linesRes.rows,
      operations: opsRes.rows,
      links: linksRes.rows,
      materials: canView(req.user!.role, 'materials') ? matsRes.rows : [],
      progress: progressRes.rows,
      despatches: despatchesRes.rows,
      history: historyRes.rows,
      can_view_capital: canView(req.user!.role, 'capital'),
    });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/orders/:orderNo/priority', requireCapability('orders_edit', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({ priority: z.enum(['Urgent', 'High', 'Normal', 'Low']) }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Invalid priority.' } }); return; }
    await withTransaction(async (client) => {
      const prev = (await client.query(`SELECT id, priority FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`, [req.params.orderNo])).rows[0];
      if (!prev) throw new HttpError(404, 'not_found', 'Order not found.');
      await client.query(`UPDATE orders SET priority = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [prev.id, parsed.data.priority, req.user!.id]);
      await writeAuditLog({ userId: req.user!.id, entity: 'order', entityId: String(req.params.orderNo), action: 'Update', before: { priority: prev.priority }, after: { priority: parsed.data.priority } }, client);
      await recalculateLiveSchedule(null, 'order_change', client);
    });
    res.json({ ok: true });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/orders/:orderNo/expedite', requireCapability('planning_actions', 'edit'), async (req, res, next) => {
  try {
    const reason = String(req.body?.reason || '').trim();
    if (!reason) { res.status(422).json({ error: { code: 'validation_error', message: 'Reason is required to expedite an order.' } }); return; }
    const scenarioId = await resolveScenarioId(req.body?.scenario_id);
    await withTransaction(async (client) => {
      const prev = (await client.query(`SELECT id, priority FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`, [req.params.orderNo])).rows[0];
      if (!prev) throw new HttpError(404, 'not_found', 'Order not found.');
      await client.query(`UPDATE orders SET priority = 'Urgent', updated_at = now(), updated_by = $2 WHERE id = $1`, [prev.id, req.user!.id]);
      await writeAuditLog({ userId: req.user!.id, entity: 'order', entityId: String(req.params.orderNo), action: 'Update', before: { priority: prev.priority }, after: { priority: 'Urgent', expedited_reason: reason } }, client);
    });
    const queued = await enqueuePlanningJob({ jobType: 'auto_plan', scenarioId, userId: req.user!.id, payload: { scope: 'all', orderNo: String(req.params.orderNo) } });
    res.status(202).json(queued);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/orders/:orderNo/close', requireCapability('close_order', 'edit'), async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      const o = (await client.query(`SELECT id, status FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`, [req.params.orderNo])).rows[0];
      if (!o) throw new HttpError(404, 'not_found', 'Order not found.');
      if (o.status !== 'Despatched') throw new HttpError(409, 'invalid_status', `This order cannot move from ${o.status} to Closed.`);
      await client.query(`UPDATE orders SET status = 'Closed', updated_at = now(), updated_by = $2 WHERE id = $1`, [o.id, req.user!.id]);
      await writeAuditLog({ userId: req.user!.id, entity: 'order', entityId: String(req.params.orderNo), action: 'Update', before: { status: o.status }, after: { status: 'Closed' } }, client);
    });
    res.json({ ok: true, message: 'Order closed.' });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/orders/:orderNo/progress', requireCapability('quantity_update', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      operation_id: z.string().uuid(),
      event: z.enum(['Started', 'Paused', 'Resumed', 'Completed', 'Quantity update']),
      event_time: z.string().optional(),
      qty_done: z.number().min(0).optional(),
      qty_scrap: z.number().min(0).optional(),
      pause_reason: z.string().max(120).optional().nullable(),
      note: z.string().max(200).optional().nullable(),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Invalid progress entry.' } }); return; }

    await withTransaction(async (client) => {
      const op = (await client.query<{ status: string; batch_id: string; order_id: string }>(
        `SELECT op.status, op.batch_id, o.id AS order_id
           FROM operations op
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN orders o ON o.id = ol.order_id
          WHERE op.id = $1 AND op.is_active = true`,
        [parsed.data.operation_id],
      )).rows[0];
      if (!op) throw new HttpError(404, 'not_found', 'Operation not found.');
      const allowed: Record<string, string[]> = {
        Started: ['Scheduled', 'Ready'],
        Paused: ['Running'],
        Resumed: ['Paused'],
        Completed: ['Running', 'Paused'],
        'Quantity update': ['Running', 'Paused'],
      };
      if (!allowed[parsed.data.event]?.includes(op.status)) {
        throw new HttpError(409, 'invalid_status', `Event ${parsed.data.event} is not allowed from status ${op.status}.`);
      }
      const nextStatus = parsed.data.event === 'Started' || parsed.data.event === 'Resumed'
        ? 'Running'
        : parsed.data.event === 'Paused'
          ? 'Paused'
          : parsed.data.event === 'Completed'
            ? 'Completed'
            : op.status;
      await client.query(
        `INSERT INTO progress_logs (operation_id, batch_id, event, at, employee_id, qty_done, qty_scrap, pause_reason, note, created_by, updated_by)
         VALUES ($1, $2, $3, COALESCE($4::timestamptz, now()), $5, $6, $7, $8, $9, $10, $10)`,
        [
          parsed.data.operation_id, op.batch_id, parsed.data.event, parsed.data.event_time || null,
          req.user!.employee_id, parsed.data.qty_done ?? 0, parsed.data.qty_scrap ?? 0,
          parsed.data.pause_reason || null, parsed.data.note || null, req.user!.id,
        ],
      );
      await client.query(
        `UPDATE operations SET status = $2,
                actual_start = CASE WHEN $3 = 'Started' AND actual_start IS NULL THEN COALESCE($4::timestamptz, now()) ELSE actual_start END,
                actual_end = CASE WHEN $3 = 'Completed' THEN COALESCE($4::timestamptz, now()) ELSE actual_end END,
                qty_done = COALESCE($5, qty_done), qty_scrap = COALESCE($6, qty_scrap),
                updated_at = now(), updated_by = $7
          WHERE id = $1`,
        [parsed.data.operation_id, nextStatus, parsed.data.event, parsed.data.event_time || null, parsed.data.qty_done ?? null, parsed.data.qty_scrap ?? null, req.user!.id],
      );
      await syncBatchAndOrderProgressTx(client, op.batch_id, op.order_id, req.user!.id);
      await writeAuditLog({ userId: req.user!.id, entity: 'operation', entityId: parsed.data.operation_id, action: 'Update', after: parsed.data }, client);
      await recalculateLiveSchedule(null, 'progress', client);
    });
    res.status(201).json({ ok: true });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

// ============================================================
// Planning Workspace (30.5–30.14, T53–T60)
// ============================================================
planningRouter.get('/planning/orders', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const pool = String(req.query.pool || 'yet_to_plan');
    const showHeld = req.query.show_held === 'true';

    const rowsRes = await query<{
      id: string; order_no: string; status: string; status_before_hold: string | null;
      priority: string; order_type: string; order_date: Date | string; confirmed_at: Date | null;
      customer_po_no: string | null; customer_name: string; division_id: string; division_name: string | null;
      hold_reason: string | null; hold_until: Date | null;
      earliest_possible_finish: Date | string | null; earliest_limiting: string | null; earliest_checked_at: Date | null;
      first_due_date: Date | string | null; line_count: number; total_qty: string;
      total_ops: number; planned_ops: number; route_pending_lines: number; bom_pending_lines: number; short_mat_lines: number;
    }>(
      `SELECT o.id, o.order_no, o.status, o.status_before_hold, o.priority, o.order_type,
              o.order_date, o.confirmed_at, o.customer_po_no,
              c.name AS customer_name, o.division_id, d.name AS division_name,
              o.hold_reason, o.hold_until,
              o.earliest_possible_finish, o.earliest_limiting, o.earliest_checked_at,
              (SELECT MIN(ol.due_date) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS first_due_date,
              (SELECT COUNT(*)::int FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS line_count,
              COALESCE((SELECT SUM(ol.qty) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true), 0)::text AS total_qty,
              (SELECT COUNT(*)::int FROM operations op JOIN batches b ON b.id = op.batch_id JOIN jobs j ON j.id = b.job_id JOIN order_lines ol ON ol.id = j.order_line_id
                WHERE ol.order_id = o.id AND op.is_active = true AND op.status <> 'Cancelled') AS total_ops,
              (SELECT COUNT(*)::int FROM operations op JOIN batches b ON b.id = op.batch_id JOIN jobs j ON j.id = b.job_id JOIN order_lines ol ON ol.id = j.order_line_id
                LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
                WHERE ol.order_id = o.id AND op.is_active = true AND op.status <> 'Cancelled'
                  AND (os.id IS NOT NULL OR op.status IN ('Scheduled','Ready','Running','Paused','Completed'))) AS planned_ops,
              (SELECT COUNT(*)::int FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true AND ol.route_pending = true) AS route_pending_lines,
              (SELECT COUNT(*)::int FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true AND ol.bom_pending = true) AS bom_pending_lines,
              (SELECT COUNT(*)::int FROM order_lines ol
                WHERE ol.order_id = o.id AND ol.is_active = true
                  AND (ol.material_shortage_manual = true OR EXISTS (
                    SELECT 1 FROM material_requirements mr
                      JOIN jobs j_mr ON j_mr.id = mr.job_id
                     WHERE j_mr.order_line_id = ol.id AND mr.is_active = true AND mr.status = 'Short'
                  ))) AS short_mat_lines
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         LEFT JOIN divisions d ON d.id = o.division_id
        WHERE o.is_active = true AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')
        ORDER BY o.priority, first_due_date NULLS LAST, o.order_no`,
      [scenarioId],
    );

    const enriched = rowsRes.rows.map((r) => {
      const dueStr = r.first_due_date ? (typeof r.first_due_date === 'string' ? r.first_due_date.slice(0, 10) : toIstDateOnly(r.first_due_date)) : null;
      const health = deriveOrderHealth(r.status, dueStr, null);
      const opsArr = [
        ...Array(r.planned_ops).fill({ status: 'Scheduled', hasSchedule: true }),
        ...Array(Math.max(0, r.total_ops - r.planned_ops)).fill({ status: 'Unscheduled', hasSchedule: false }),
      ];
      const planState = derivePlanState(r.route_pending_lines > 0 && r.total_ops === 0, opsArr);
      const needsReplan = ['Released', 'In production'].includes(r.status) && r.planned_ops < r.total_ops;
      return {
        ...r,
        first_due_date: dueStr,
        days_to_due: health.days_to_due,
        health: health.health,
        plan_state: planState,
        needs_replan: needsReplan,
        operations_left: Math.max(0, r.total_ops - r.planned_ops),
        age_days: r.confirmed_at ? Math.max(0, Math.floor((Date.now() - new Date(r.confirmed_at).getTime()) / 86_400_000)) : null,
      };
    });

    const isHeldHidden = (r: (typeof enriched)[number]) => r.status === 'On hold' && !showHeld;
    const inProd = enriched.filter((r) => !isHeldHidden(r) && (['Released', 'In production', 'Ready to despatch', 'Partly despatched'].includes(r.status) || (r.status === 'On hold' && ['Released', 'In production'].includes(r.status_before_hold || ''))));
    const yetToPlan = enriched.filter((r) => !isHeldHidden(r) && (r.status === 'Confirmed' || r.needs_replan || (r.status === 'On hold' && r.status_before_hold === 'Confirmed')));
    const yetToConfirm = enriched.filter((r) => !isHeldHidden(r) && (r.status === 'Draft' || (r.status === 'On hold' && r.status_before_hold === 'Draft')));

    const items = pool === 'in_production' ? inProd : pool === 'yet_to_confirm' ? yetToConfirm : yetToPlan;
    res.json({
      items,
      counts: {
        in_production: inProd.length,
        yet_to_plan: yetToPlan.length,
        yet_to_confirm: yetToConfirm.length,
      },
    });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/planning/machines/queue', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const order = String(req.query.order || 'constraint_first');

    const [rawSettings, machRes, sessRes, availRes] = await Promise.all([
      loadSettingsMap({ query }),
      query<{ id: string; code: string; name: string; machine_group_id: string; group_code: string; group_name: string; department_name: string | null }>(
        `SELECT m.id, m.code, m.name, m.machine_group_id, mg.code AS group_code, mg.name AS group_name, d.name AS department_name
           FROM machines m JOIN machine_groups mg ON mg.id = m.machine_group_id LEFT JOIN departments d ON d.id = m.department_id
          WHERE m.is_active = true AND m.status = 'Available'
          ORDER BY m.code`,
      ),
      query<{ marks: Array<{ machine_id: string; mark: 'saved' | 'skipped' | 'none' }> }>(
        `SELECT marks FROM planning_sessions WHERE user_id = $1 AND scenario_id = $2 AND is_active = true LIMIT 1`,
        [req.user!.id, scenarioId],
      ),
      query<{ machine_group_id: string; cnt: number }>(
        `SELECT op.machine_group_id, COUNT(*)::int AS cnt
           FROM operations op
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN orders o ON o.id = ol.order_id
          WHERE op.is_active = true AND op.status = 'Unscheduled' AND ol.route_pending = false
            AND o.is_active = true AND o.status IN ('Confirmed', 'Released', 'In production')
          GROUP BY op.machine_group_id`,
      ),
    ]);

    const today = toIstDateOnly(new Date());
    const winDays = Math.min(28, Math.max(1, Number(req.query.days || 14)));
    const winStartMs = Date.parse(`${today}T00:00:00+05:30`);
    const winEndMs = winStartMs + winDays * 86_400_000;
    const { calendars } = await buildMachineCalendarMap({ query }, today, winDays);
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

    const pinnedKey = getPinnedConstraintKey(rawSettings);
    const markMap = new Map((sessRes.rows[0]?.marks || []).map((m) => [m.machine_id, m.mark]));
    const availMap = new Map(availRes.rows.map((a) => [a.machine_group_id, a.cnt]));

    const machines = machRes.rows.map((m) => {
      const avail = availMap.get(m.machine_group_id) || 0;
      const savedMark = markMap.get(m.id);
      const cal = calendars.get(m.id);
      const availMin = cal ? Math.max(0, cal.workingMinutes(0, winDays * 1440)) : 0;
      const bookedMin = bookedMap.get(m.id) || 0;
      const loadPct = availMin > 0 ? Math.round((bookedMin / availMin) * 100) : 0;
      return {
        machine: { id: m.id, code: m.code, name: m.name },
        machine_group: { id: m.machine_group_id, name: m.group_name },
        department: m.department_name ? { name: m.department_name } : null,
        is_constraint: isGroupConstraint({ id: m.machine_group_id, code: m.group_code }, pinnedKey),
        available_ops: avail,
        load_pct: loadPct,
        mark: savedMark || (avail === 0 ? 'no_work' : 'none'),
      };
    });

    if (order === 'constraint_first') {
      machines.sort((a, b) => Number(b.is_constraint) - Number(a.is_constraint) || a.machine.code.localeCompare(b.machine.code));
    } else if (order === 'most_work') {
      machines.sort((a, b) => b.available_ops - a.available_ops || a.machine.code.localeCompare(b.machine.code));
    } else {
      machines.sort((a, b) => a.machine.code.localeCompare(b.machine.code));
    }

    res.json({ order, machines });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/planning/machines/:machineId/available', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const includePlanned = req.query.include_planned === 'true';
    const includeUnplannedPreds = req.query.include_unplanned_predecessors !== 'false';
    const respectMaterial = req.query.respect_material !== 'false';
    const showHeld = req.query.show_held === 'true';

    const mRes = await query<{ id: string; code: string; name: string; machine_group_id: string; group_name: string; status: string; speed_factor: string }>(
      `SELECT m.id, m.code, m.name, m.machine_group_id, mg.name AS group_name, m.status, m.speed_factor
         FROM machines m JOIN machine_groups mg ON mg.id = m.machine_group_id
        WHERE m.id = $1 AND m.is_active = true`,
      [req.params.machineId],
    );
    const machine = mRes.rows[0];
    if (!machine) { res.status(404).json({ error: { code: 'not_found', message: 'Machine not found.' } }); return; }

    const settings = toSchedulerSettings(await loadSettingsMap({ query }));
    const frozenMs = Date.now() + settings.frozenWindowHours * 3_600_000;

    const opsRes = await query<{
      id: string; order_no: string; batch_code: string; customer_name: string; item_name: string;
      step_code: string; name: string; input_qty: string; planned_minutes: number;
      due_date: Date | string; priority: string; status: string; locked: boolean | null;
      planned_start: Date | null; actual_start: Date | null; order_status: string;
      route_pending: boolean; bom_pending: boolean; material_shortage: boolean; updated_at: Date;
    }>(
      `SELECT op.id, o.order_no, b.batch_code, c.name AS customer_name, i.name AS item_name,
              op.step_code, op.name, op.input_qty, op.planned_minutes,
              b.due_date, o.priority, op.status, os.locked, os.planned_start, op.actual_start,
              o.status AS order_status, ol.route_pending, ol.bom_pending,
              (ol.material_shortage_manual OR EXISTS (
                SELECT 1 FROM material_requirements mr
                 WHERE mr.job_id = j.id AND mr.is_active = true AND mr.status = 'Short'
              )) AS material_shortage,
              op.updated_at
         FROM operations op
         JOIN batches b ON b.id = op.batch_id
         JOIN jobs j ON j.id = b.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
         JOIN customers c ON c.id = o.customer_id
         JOIN items i ON i.id = ol.item_id
         LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
        WHERE op.machine_group_id = $2 AND op.is_active = true AND o.is_active = true
        ORDER BY o.priority, b.due_date, o.order_no`,
      [scenarioId, machine.machine_group_id],
    );

    const rows = [];
    for (const r of opsRes.rows) {
      const check = isOpAvailableForMachine(
        {
          id: r.id,
          machine_group_id: machine.machine_group_id,
          status: r.status,
          locked: Boolean(r.locked),
          is_frozen: Boolean(r.planned_start && new Date(r.planned_start).getTime() < frozenMs),
          has_actual_start: Boolean(r.actual_start),
          order_status: r.order_status,
          route_pending: r.route_pending,
          all_predecessors_planned_or_done: true,
        },
        machine.machine_group_id,
        { includePlanned, includeUnplannedPredecessors: includeUnplannedPreds, showHeldOrders: showHeld },
      );
      if (!check.available) continue;
      if (respectMaterial && r.material_shortage) continue;
      rows.push({
        operation_id: r.id,
        order_no: r.order_no,
        batch_code: r.batch_code,
        customer_name: r.customer_name,
        item_name: r.item_name,
        step_code: r.step_code,
        operation_name: r.name,
        input_qty: Number(r.input_qty || 0),
        minutes_on_machine: Math.ceil(Number(r.planned_minutes || 0) / Math.max(0.01, Number(machine.speed_factor || 1))),
        due_date: typeof r.due_date === 'string' ? r.due_date.slice(0, 10) : toIstDateOnly(r.due_date),
        priority: r.priority,
        material: r.material_shortage ? 'Short' : r.bom_pending ? 'BOM pending' : 'Covered',
        bom_pending: r.bom_pending,
        source: r.status === 'Unscheduled' ? 'unscheduled' : 'planned',
        held: check.heldGreyed,
      });
    }

    const today = toIstDateOnly(new Date());
    const winDays = Math.min(28, Math.max(1, Number(req.query.days || 14)));
    const winStartMs = Date.parse(`${today}T00:00:00+05:30`);
    const winEndMs = winStartMs + winDays * 86_400_000;
    const [{ calendars }, schedRes, dtRes] = await Promise.all([
      buildMachineCalendarMap({ query }, today, winDays, [machine.id]),
      query<{ planned_start: Date; planned_end: Date }>(
        `SELECT planned_start, planned_end FROM operation_schedules
          WHERE scenario_id = $1 AND machine_id = $2 AND is_active = true
            AND planned_end > $3::timestamptz AND planned_start < $4::timestamptz
          ORDER BY planned_start`,
        [scenarioId, machine.id, new Date(winStartMs).toISOString(), new Date(winEndMs).toISOString()],
      ),
      query<{ start_at: Date; end_at: Date }>(
        `SELECT start_at, end_at FROM machine_downtime
          WHERE machine_id = $1 AND is_active = true
            AND end_at > $2::timestamptz AND start_at < $3::timestamptz`,
        [machine.id, new Date(winStartMs).toISOString(), new Date(winEndMs).toISOString()],
      ),
    ]);
    const cal = calendars.get(machine.id);
    const availMin = cal ? Math.max(0, cal.workingMinutes(0, winDays * 1440)) : 0;
    let bookedMin = 0;
    const busySlots: Array<[number, number]> = [];
    for (const s of schedRes.rows) {
      const a = Math.max(winStartMs, new Date(s.planned_start).getTime());
      const b = Math.min(winEndMs, new Date(s.planned_end).getTime());
      if (b > a) {
        bookedMin += Math.round((b - a) / 60_000);
        busySlots.push([a, b]);
      }
    }
    let dtMin = 0;
    for (const d of dtRes.rows) {
      const a = Math.max(winStartMs, new Date(d.start_at).getTime());
      const b = Math.min(winEndMs, new Date(d.end_at).getTime());
      if (b > a) dtMin += Math.round((b - a) / 60_000);
    }
    let cursorMs = Math.max(winStartMs, Date.now());
    busySlots.sort((x, y) => x[0] - y[0]);
    for (const [a, b] of busySlots) {
      if (cursorMs >= a && cursorMs < b) cursorMs = b;
    }
    const nextFreeSlot = cal && cal.workingMinutes(0, winDays * 1440) > 0
      ? (() => {
          const nw = cal.nextWork(Math.max(0, Math.round((cursorMs - winStartMs) / 60_000)));
          return Number.isFinite(nw) ? new Date(winStartMs + nw * 60_000).toISOString() : null;
        })()
      : new Date(cursorMs).toISOString();
    const freeMin = Math.max(0, availMin - bookedMin);
    const loadPct = availMin > 0 ? Math.round((bookedMin / availMin) * 100) : 0;

    res.json({
      machine,
      cards: {
        available_ops: rows.length,
        load_pct: loadPct,
        booked_h: Math.round((bookedMin / 60) * 10) / 10,
        free_h: Math.round((freeMin / 60) * 10) / 10,
        next_free_slot: nextFreeSlot,
        downtime_h: Math.round((dtMin / 60) * 10) / 10,
      },
      rows,
    });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/planning/session', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const r = await query<{ marks: unknown; updated_at: Date }>(
      `SELECT marks, updated_at FROM planning_sessions WHERE user_id = $1 AND scenario_id = $2 AND is_active = true LIMIT 1`,
      [req.user!.id, scenarioId],
    );
    res.json({ scenario_id: scenarioId, marks: r.rows[0]?.marks || [], updated_at: r.rows[0]?.updated_at || null });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.put('/planning/session', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.body?.scenario_id);
    const marks = Array.isArray(req.body?.marks) ? req.body.marks : [];
    await query(
      `INSERT INTO planning_sessions (user_id, scenario_id, marks, created_by, updated_by)
       VALUES ($1, $2, $3::jsonb, $1, $1)
       ON CONFLICT (user_id, scenario_id) WHERE is_active = true
       DO UPDATE SET marks = $3::jsonb, updated_at = now(), updated_by = $1`,
      [req.user!.id, scenarioId, JSON.stringify(marks)],
    );
    res.json({ ok: true, marks });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/planning/session/reset', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.body?.scenario_id);
    await query(
      `UPDATE planning_sessions SET marks = '[]'::jsonb, updated_at = now(), updated_by = $1
        WHERE user_id = $1 AND scenario_id = $2 AND is_active = true`,
      [req.user!.id, scenarioId],
    );
    res.status(204).end();
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/planning/proposals', requireCapability('planning_actions', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      scenario_id: z.string().uuid().optional(),
      mode: z.enum(['machine', 'division', 'order']),
      machine_id: z.string().uuid().optional(),
      operation_ids: z.array(z.string().uuid()).optional(),
      order_nos: z.array(z.string()).optional(),
      division_ids: z.array(z.string().uuid()).optional(),
      from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      options: z.record(z.string(), z.unknown()).optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid proposal parameters.' } });
      return;
    }
    const scenarioId = await resolveScenarioId(parsed.data.scenario_id);
    const queued = await enqueuePlanningJob({
      jobType: 'proposal',
      scenarioId,
      userId: req.user!.id,
      payload: {
        mode: parsed.data.mode,
        machineId: parsed.data.machine_id,
        operationIds: parsed.data.operation_ids,
        orderNos: parsed.data.order_nos,
        divisionIds: parsed.data.division_ids,
        windowFrom: parsed.data.from,
        windowTo: parsed.data.to,
        options: parsed.data.options || {},
      },
    });
    res.status(202).json(queued);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/planning/proposals/:id', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const pRes = await query(`SELECT * FROM proposals WHERE id = $1 AND is_active = true`, [req.params.id]);
    const prop = pRes.rows[0];
    if (!prop) { res.status(404).json({ error: { code: 'not_found', message: 'Proposal not found.' } }); return; }
    if (prop.user_id !== req.user!.id && req.user!.role !== 'Admin') {
      res.status(403).json({ error: { code: 'forbidden', message: 'Only the creator can view this proposal.' } });
      return;
    }
    const itemsRes = await query(
      `SELECT pi.*, m.code AS machine_code, m.name AS machine_name, op.name AS op_name, op.step_code
         FROM proposal_items pi
         JOIN machines m ON m.id = pi.machine_id
         JOIN operations op ON op.id = pi.operation_id
        WHERE pi.proposal_id = $1
        ORDER BY pi.sequence ASC`,
      [prop.id],
    );
    res.json({ ...prop, items: itemsRes.rows });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/planning/proposals/:id/save', requireCapability('planning_actions', 'edit'), async (req, res, next) => {
  try {
    const result = await withTransaction((client) =>
      saveProposalTx(client, String(req.params.id), req.user!.id, req.user!.role, {
        lock: Boolean(req.body?.lock),
        acceptWarnings: Boolean(req.body?.accept_warnings),
        operationIds: Array.isArray(req.body?.operation_ids) ? req.body.operation_ids : undefined,
      }),
    );
    res.json(result);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/planning/saves/latest', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const r = await query(
      `SELECT id, scenario_id, machine_id, saved_operation_ids, created_at
         FROM planning_saves
        WHERE user_id = $1 AND is_active = true AND undone_at IS NULL
          AND created_at >= now() - interval '30 minutes'
        ORDER BY created_at DESC LIMIT 1`,
      [req.user!.id],
    );
    res.json({ save: r.rows[0] || null });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/planning/saves/:saveId/undo', requireCapability('planning_actions', 'edit'), async (req, res, next) => {
  try {
    const result = await withTransaction((client) => undoPlanningSaveTx(client, String(req.params.saveId), req.user!.id, req.user!.role));
    res.json(result);
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.get('/planning/proposals', requireCapability('planning_workspace', 'view'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.query.scenario_id || req.query.scenario);
    const r = await query(
      `SELECT id, scenario_id, mode, machine_id, window_from, window_to, status, expires_at, summary, created_at
         FROM proposals
        WHERE scenario_id = $1 AND user_id = $2 AND is_active = true
        ORDER BY created_at DESC LIMIT 20`,
      [scenarioId, req.user!.id],
    );
    res.json({ items: r.rows });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.patch('/planning/proposals/:id', requireCapability('planning_actions', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      items: z.array(z.object({
        id: z.string().uuid(),
        included: z.boolean().optional(),
        sequence: z.number().int().min(1).optional(),
        machine_id: z.string().uuid().optional(),
        planned_start: z.string().optional(),
        planned_end: z.string().optional(),
      })).min(1),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid proposal adjustments.' } });
      return;
    }
    const updated = await withTransaction(async (client) => {
      const prop = (await client.query<{ id: string; user_id: string; status: string; expires_at: Date }>(
        `SELECT id, user_id, status, expires_at FROM proposals WHERE id = $1 AND is_active = true FOR UPDATE`,
        [req.params.id],
      )).rows[0];
      if (!prop) throw new HttpError(404, 'not_found', 'Proposal not found.');
      if (prop.user_id !== req.user!.id && req.user!.role !== 'Admin') {
        throw new HttpError(403, 'forbidden', 'Only the creator can edit this proposal.');
      }
      if (new Date(prop.expires_at).getTime() < Date.now() || prop.status === 'expired') {
        throw new HttpError(410, 'proposal_expired', 'Proposal has expired. Suggest again.');
      }
      if (prop.status === 'saved') {
        throw new HttpError(409, 'already_saved', 'Proposal has already been saved.');
      }
      for (const patch of parsed.data.items) {
        await client.query(
          `UPDATE proposal_items
              SET included = COALESCE($3, included),
                  sequence = COALESCE($4, sequence),
                  machine_id = COALESCE($5, machine_id),
                  planned_start = COALESCE($6::timestamptz, planned_start),
                  planned_end = COALESCE($7::timestamptz, planned_end),
                  source = 'manual',
                  updated_at = now()
            WHERE id = $1 AND proposal_id = $2`,
          [patch.id, prop.id, patch.included ?? null, patch.sequence ?? null, patch.machine_id ?? null, patch.planned_start ?? null, patch.planned_end ?? null],
        );
      }
      const itemsRes = await client.query(
        `SELECT pi.*, m.code AS machine_code, m.name AS machine_name, op.name AS op_name, op.step_code
           FROM proposal_items pi
           JOIN machines m ON m.id = pi.machine_id
           JOIN operations op ON op.id = pi.operation_id
          WHERE pi.proposal_id = $1
          ORDER BY pi.sequence ASC`,
        [prop.id],
      );
      return itemsRes.rows;
    });
    res.json({ ok: true, items: updated });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/orders/:orderNo/auto-assign-operators', requireCapability('planning_actions', 'edit'), async (req, res, next) => {
  try {
    const scenarioId = await resolveScenarioId(req.body?.scenario_id);
    const result = await withTransaction(async (client) => {
      const o = (await client.query<{ id: string }>(`SELECT id FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`, [req.params.orderNo])).rows[0];
      if (!o) throw new HttpError(404, 'not_found', 'Order not found.');

      const rawSettings = await loadSettingsMap(client);
      const pinnedKey = getPinnedConstraintKey(rawSettings);

      const opsRes = await client.query<{
        id: string; operators_needed: number; crew_json: unknown;
        machine_group_id: string; group_code: string;
        planned_start: Date; planned_end: Date; assigned_count: number;
      }>(
        `SELECT op.id, COALESCE(op.operators_needed, 1)::int AS operators_needed,
                op.crew_json, op.machine_group_id, mg.code AS group_code,
                os.planned_start, os.planned_end,
                (SELECT COUNT(*)::int FROM assignments a WHERE a.operation_id = op.id AND a.scenario_id = $2 AND a.is_active = true) AS assigned_count
           FROM operations op
           JOIN batches b ON b.id = op.batch_id
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN machine_groups mg ON mg.id = op.machine_group_id
           JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
          WHERE ol.order_id = $1 AND op.is_active = true AND op.status IN ('Scheduled', 'Ready')
          ORDER BY os.planned_start ASC`,
        [o.id, scenarioId],
      );

      const empRes = await client.query<{ id: string; skill_id: string; level: number }>(
        `SELECT e.id, es.skill_id, COALESCE(es.level, 1)::int AS level
           FROM employees e
           JOIN employee_skills es ON es.employee_id = e.id AND es.is_active = true
          WHERE e.is_active = true AND e.status = 'Active'
          ORDER BY COALESCE(es.level, 1) DESC, e.name ASC`,
      );
      const existingRes = await client.query<{ employee_id: string; planned_start: Date; planned_end: Date }>(
        `SELECT a.employee_id, os.planned_start, os.planned_end
           FROM assignments a
           JOIN operation_schedules os ON os.operation_id = a.operation_id AND os.scenario_id = a.scenario_id AND os.is_active = true
          WHERE a.scenario_id = $1 AND a.is_active = true AND a.employee_id IS NOT NULL`,
        [scenarioId],
      );
      const busyByEmp = new Map<string, Array<{ s: number; e: number }>>();
      for (const ex of existingRes.rows) {
        if (!busyByEmp.has(ex.employee_id)) busyByEmp.set(ex.employee_id, []);
        busyByEmp.get(ex.employee_id)!.push({ s: new Date(ex.planned_start).getTime(), e: new Date(ex.planned_end).getTime() });
      }

      const orderedOps = opsRes.rows
        .map((op) => {
          const crewArr = Array.isArray(op.crew_json) ? op.crew_json : [];
          const firstCrew = crewArr.find((c) => c && typeof c === 'object' && 'skill_id' in (c as Record<string, unknown>)) as { skill_id?: string } | undefined;
          return {
            ...op,
            skill_id: typeof firstCrew?.skill_id === 'string' ? firstCrew.skill_id : null,
            is_constraint: isGroupConstraint({ id: op.machine_group_id, code: op.group_code }, pinnedKey),
          };
        })
        .sort((a, b) => Number(b.is_constraint) - Number(a.is_constraint) || new Date(a.planned_start).getTime() - new Date(b.planned_start).getTime());

      let assignedCount = 0;
      const defaultSkillId = (await client.query<{ id: string }>(`SELECT id FROM skills WHERE is_active = true ORDER BY code LIMIT 1`)).rows[0]?.id;

      for (const op of orderedOps) {
        const needed = Math.max(0, op.operators_needed - op.assigned_count);
        if (needed === 0) continue;
        const skillId = op.skill_id || defaultSkillId;
        if (!skillId) continue;
        const opS = new Date(op.planned_start).getTime();
        const opE = new Date(op.planned_end).getTime();
        const candidates = empRes.rows.filter((e) => !op.skill_id || e.skill_id === op.skill_id);
        let placed = 0;
        for (const cand of candidates) {
          if (placed >= needed) break;
          const busy = busyByEmp.get(cand.id) || [];
          if (busy.some((b) => b.s < opE && opS < b.e)) continue;
          await client.query(
            `INSERT INTO assignments (operation_id, scenario_id, skill_id, role, headcount, employee_id, created_by, updated_by)
             VALUES ($1, $2, $3, 'Operator', 1, $4, $5, $5)`,
            [op.id, scenarioId, skillId, cand.id, req.user!.id],
          );
          busy.push({ s: opS, e: opE });
          busyByEmp.set(cand.id, busy);
          placed += 1;
          assignedCount += 1;
        }
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'order', entityId: String(req.params.orderNo), action: 'Schedule', after: { auto_assigned_operators: assignedCount } }, client);
      await recalculateLiveSchedule(scenarioId, 'assignment', client);
      return { assigned: assignedCount };
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/batches/:batchId/split', requireCapability('plan_batches', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({ split_qty: z.number().positive() }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'A positive split quantity is required.' } });
      return;
    }
    const out = await withTransaction(async (client) => {
      const b = (await client.query<{
        id: string; job_id: string; batch_no: number; batch_code: string; qty: string;
        due_date: Date | string; status: string; min_batch_qty: string | null;
      }>(
        `SELECT b.*, i.min_batch_qty
           FROM batches b
           JOIN jobs j ON j.id = b.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN items i ON i.id = ol.item_id
          WHERE b.id = $1 AND b.is_active = true FOR UPDATE`,
        [req.params.batchId],
      )).rows[0];
      if (!b) throw new HttpError(404, 'not_found', 'Batch not found.');
      const totalQty = Number(b.qty);
      const partA = parsed.data.split_qty;
      const partB = Math.round((totalQty - partA) * 10000) / 10000;
      if (partB <= 0) throw new HttpError(422, 'validation_error', 'Split quantity must be less than the batch quantity.');

      const settingsMap = await loadSettingsMap(client);
      const minSplitLotQty = toSchedulerSettings(settingsMap).minSplitLotQty;
      const minLot = Math.max(Number(minSplitLotQty || 0), Number(b.min_batch_qty || 0));
      if (minLot > 0 && (partA < minLot || partB < minLot)) {
        throw new HttpError(422, 'validation_error', `Both split parts must be at least ${minLot} (min batch/split lot).`);
      }

      const started = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM operations WHERE batch_id = $1 AND is_active = true AND status IN ('Running', 'Paused', 'Completed')`,
        [b.id],
      );
      if (Number(started.rows[0]?.cnt || 0) > 0) {
        throw new HttpError(409, 'batch_started', 'Cannot split a batch with started or completed operations.');
      }

      const nextNoRes = await client.query<{ max_no: number }>(`SELECT COALESCE(MAX(batch_no), 0)::int AS max_no FROM batches WHERE job_id = $1`, [b.job_id]);
      const nextNo = Number(nextNoRes.rows[0]?.max_no || 1) + 1;
      const baseCode = b.batch_code.replace(/-B\d+$/i, '');
      const newCode = `${baseCode}-B${nextNo}`;

      await client.query(`UPDATE batches SET qty = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [b.id, partA, req.user!.id]);
      const newBatchRes = await client.query(
        `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7) RETURNING *`,
        [b.job_id, nextNo, newCode, partB, b.due_date, b.status, req.user!.id],
      );
      const newBatch = newBatchRes.rows[0];
      const ratioA = partA / totalQty;
      const ratioB = partB / totalQty;

      const opsRes = await client.query(`SELECT * FROM operations WHERE batch_id = $1 AND is_active = true ORDER BY routing_seq ASC`, [b.id]);
      const oldToNewOp = new Map<string, string>();
      for (const op of opsRes.rows) {
        const minA = Math.max(1, Math.round(Number(op.planned_minutes || 0) * ratioA));
        const minB = Math.max(1, Math.round(Number(op.planned_minutes || 0) * ratioB));
        await client.query(
          `UPDATE operations SET input_qty = $2, output_qty = $3, planned_minutes = $4, updated_at = now(), updated_by = $5 WHERE id = $1`,
          [op.id, Math.round(Number(op.input_qty) * ratioA * 1000) / 1000, Math.round(Number(op.output_qty) * ratioA * 1000) / 1000, minA, req.user!.id],
        );
        const ins = await client.query(
          `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, department_id, setup_family, setup_applied_min, waiting_min, input_qty, output_qty, planned_minutes, operators_needed, crew_json, status, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, 'Unscheduled', $15, $15) RETURNING id`,
          [newBatch.id, op.step_code, op.routing_seq, op.name, op.machine_group_id, op.department_id, op.setup_family, op.setup_applied_min, op.waiting_min ?? 0,
            Math.round(Number(op.input_qty) * ratioB * 1000) / 1000, Math.round(Number(op.output_qty) * ratioB * 1000) / 1000, minB, op.operators_needed, JSON.stringify(op.crew_json || []), req.user!.id],
        );
        oldToNewOp.set(op.id, ins.rows[0].id);
      }

      const oldOpIds = Array.from(oldToNewOp.keys());
      if (oldOpIds.length > 0) {
        const linksRes = await client.query(
          `SELECT * FROM operation_links WHERE predecessor_operation_id = ANY($1::uuid[]) AND successor_operation_id = ANY($1::uuid[]) AND is_active = true`,
          [oldOpIds],
        );
        for (const lk of linksRes.rows) {
          const pred = oldToNewOp.get(lk.predecessor_operation_id);
          const succ = oldToNewOp.get(lk.successor_operation_id);
          if (pred && succ) {
            await client.query(
              `INSERT INTO operation_links (batch_id, predecessor_operation_id, successor_operation_id, link_type, lag_min, lag_basis, transfer_mode, transfer_qty, transfer_pct, ff_lag_min, release_set_qty, qty_ratio, created_by, updated_by)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
              [newBatch.id, pred, succ, lk.link_type, lk.lag_min, lk.lag_basis || 'Working', lk.transfer_mode ?? null, lk.transfer_qty ?? null, lk.transfer_pct ?? null, lk.ff_lag_min ?? null, lk.release_set_qty ?? null, lk.qty_ratio ?? 1, req.user!.id],
            );
          }
        }
      }

      await writeAuditLog({ userId: req.user!.id, entity: 'batch', entityId: b.batch_code, action: 'Update', after: { split_into: [partA, partB], new_batch_code: newCode } }, client);
      await recalculateLiveSchedule(null, 'order_change', client);
      return { kept_batch_id: b.id, new_batch: newBatch };
    });
    res.status(201).json({ ok: true, ...out });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

planningRouter.post('/batches/merge', requireCapability('plan_batches', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      target_batch_id: z.string().uuid(),
      source_batch_id: z.string().uuid(),
    }).safeParse(req.body);
    if (!parsed.success || parsed.data.target_batch_id === parsed.data.source_batch_id) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Two distinct batches are required to merge.' } });
      return;
    }
    const out = await withTransaction(async (client) => {
      const target = (await client.query<{ id: string; job_id: string; batch_code: string; qty: string }>(`SELECT id, job_id, batch_code, qty FROM batches WHERE id = $1 AND is_active = true FOR UPDATE`, [parsed.data.target_batch_id])).rows[0];
      const source = (await client.query<{ id: string; job_id: string; batch_code: string; qty: string }>(`SELECT id, job_id, batch_code, qty FROM batches WHERE id = $1 AND is_active = true FOR UPDATE`, [parsed.data.source_batch_id])).rows[0];
      if (!target || !source) throw new HttpError(404, 'not_found', 'One or both batches not found.');
      if (target.job_id !== source.job_id) throw new HttpError(422, 'validation_error', 'Only batches from the same job can be merged.');

      const started = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM operations WHERE batch_id = ANY($1::uuid[]) AND is_active = true AND status IN ('Running', 'Paused', 'Completed')`,
        [[target.id, source.id]],
      );
      if (Number(started.rows[0]?.cnt || 0) > 0) {
        throw new HttpError(409, 'batch_started', 'Cannot merge batches with started or completed operations.');
      }

      const newQty = Number(target.qty) + Number(source.qty);
      const ratio = newQty / Math.max(0.0001, Number(target.qty));
      await client.query(`UPDATE batches SET qty = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [target.id, newQty, req.user!.id]);
      await client.query(
        `UPDATE operations SET input_qty = ROUND(input_qty * $2, 3), output_qty = ROUND(output_qty * $2, 3), planned_minutes = GREATEST(1, ROUND(planned_minutes * $2)), updated_at = now(), updated_by = $3
          WHERE batch_id = $1 AND is_active = true`,
        [target.id, ratio, req.user!.id],
      );
      await client.query(`UPDATE operation_schedules SET is_active = false, updated_at = now() WHERE operation_id IN (SELECT id FROM operations WHERE batch_id = $1)`, [source.id]);
      await client.query(`UPDATE operations SET is_active = false, status = 'Cancelled', updated_at = now(), updated_by = $2 WHERE batch_id = $1`, [source.id, req.user!.id]);
      await client.query(`UPDATE batches SET is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [source.id, req.user!.id]);

      await writeAuditLog({ userId: req.user!.id, entity: 'batch', entityId: target.batch_code, action: 'Update', after: { merged_from: source.batch_code, total_qty: newQty } }, client);
      await recalculateLiveSchedule(null, 'order_change', client);
      return { target_batch_id: target.id, total_qty: newQty };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    sendHttpErr(res, err, next);
  }
});

