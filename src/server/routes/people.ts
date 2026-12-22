import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { writeAuditLog } from '../audit.js';
import { HttpError, getLiveScenarioId } from '../orders/service.js';
import { loadSettingsMap } from '../planning/service.js';
import { loadNamedEmployees } from '../stage5/service.js';
import { toIstDateOnly } from '../../shared/orders.js';
import {
  computeCrewLoadSplit,
  pickReplacementOperatorR7,
  validateNamedAssignmentR7,
} from '../../shared/stage5.js';

export const peopleRouter = Router();
peopleRouter.use('/people', requireAuth, requireCsrf);

function csvCell(v: unknown): string {
  const s = String(v ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function sendErr(res: import('express').Response, err: unknown, next: import('express').NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  next(err);
}

function asDateStr(val: Date | string): string {
  return typeof val === 'string' ? val.slice(0, 10) : toIstDateOnly(val);
}

// ============================================================
// Operator mode helper (Pool vs Named, D24 / 12.5)
// ============================================================
peopleRouter.get('/people/mode', requireCapability('people', 'view'), async (_req, res, next) => {
  try {
    const settings = await loadSettingsMap({ query });
    const mode = settings.operator_mode === 'Named' ? 'Named' : 'Pool';
    res.json({ mode });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 12.1 Roster tab (Named mode)
// ============================================================
peopleRouter.get('/people/roster', requireCapability('people', 'view'), async (req, res, next) => {
  try {
    const settings = await loadSettingsMap({ query });
    const mode: 'Pool' | 'Named' = settings.operator_mode === 'Named' ? 'Named' : 'Pool';
    const scenarioId = (await getLiveScenarioId({ query })) || '00000000-0000-0000-0000-000000000000';
    const today = toIstDateOnly(new Date());
    const from = String(req.query.from || today).slice(0, 10);
    const days = Math.min(28, Math.max(1, Number(req.query.days || 7)));
    const divFilter = String(req.query.division_id || '').trim();
    const skillFilter = String(req.query.skill_id || '').trim();
    const onlyFree = req.query.only_free === 'true';

    const startMs = Date.parse(`${from}T00:00:00+05:30`);
    const endMs = startMs + days * 86_400_000;
    const toDate = toIstDateOnly(new Date(endMs));

    const empRes = await query<{
      id: string; code: string; name: string; division_id: string | null; division_name: string | null; calendar_id: string;
    }>(
      `SELECT e.id, e.code, e.name, e.division_id, d.name AS division_name, e.calendar_id
         FROM employees e LEFT JOIN divisions d ON d.id = e.division_id
        WHERE e.is_active = true AND e.status = 'Active'
        ORDER BY d.name NULLS LAST, e.name`,
    );
    const skRes = await query<{ employee_id: string; skill_id: string; code: string; name: string; level: number }>(
      `SELECT es.employee_id, es.skill_id, s.code, s.name, es.level
         FROM employee_skills es JOIN skills s ON s.id = es.skill_id
        WHERE es.is_active = true AND s.is_active = true`,
    );
    const lvRes = await query<{ id: string; employee_id: string; from_date: Date | string; to_date: Date | string; leave_type: string; note: string | null }>(
      `SELECT id, employee_id, from_date, to_date, leave_type, note FROM leaves
        WHERE is_active = true AND to_date >= $1::date AND from_date <= $2::date`,
      [from, toDate],
    );
    const asgRes = await query<{
      assignment_id: string; employee_id: string; operation_id: string; order_no: string;
      batch_code: string; op_name: string; machine_name: string | null; status: string;
      planned_start: Date; planned_end: Date;
    }>(
      `SELECT a.id AS assignment_id, a.employee_id, a.operation_id, o.order_no, b.batch_code,
              op.name AS op_name, m.name AS machine_name, op.status,
              os.planned_start, os.planned_end
         FROM assignments a
         JOIN operations op ON op.id = a.operation_id
         JOIN batches b ON b.id = op.batch_id
         JOIN jobs j ON j.id = b.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
         JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = a.scenario_id AND os.is_active = true
         LEFT JOIN machines m ON m.id = os.machine_id
        WHERE a.is_active = true AND a.scenario_id = $1 AND a.employee_id IS NOT NULL
          AND os.planned_end > $2::timestamptz AND os.planned_start < $3::timestamptz`,
      [scenarioId, new Date(startMs).toISOString(), new Date(endMs).toISOString()],
    );

    const employees = empRes.rows
      .map((e) => {
        const skills = skRes.rows.filter((s) => s.employee_id === e.id).map(({ skill_id, code, name, level }) => ({ skill_id, code, name, level }));
        const leaves = lvRes.rows.filter((l) => l.employee_id === e.id).map((l) => ({
          id: l.id, from_date: asDateStr(l.from_date), to_date: asDateStr(l.to_date), leave_type: l.leave_type, note: l.note,
        }));
        const assignments = asgRes.rows.filter((a) => a.employee_id === e.id).map((a) => ({
          assignment_id: a.assignment_id,
          operation_id: a.operation_id,
          order_no: a.order_no,
          batch_code: a.batch_code,
          op_name: a.op_name,
          machine_name: a.machine_name,
          status: a.status,
          planned_start: new Date(a.planned_start).toISOString(),
          planned_end: new Date(a.planned_end).toISOString(),
        }));
        const bookedHours = assignments.reduce((s, a) => {
          const ov = Math.max(0, Math.min(endMs, Date.parse(a.planned_end)) - Math.max(startMs, Date.parse(a.planned_start)));
          return s + ov / 3_600_000;
        }, 0);
        const availHours = Math.max(0, (days - leaves.length) * 8);
        return {
          ...e,
          skills,
          leaves,
          assignments,
          free_hours: Math.round(Math.max(0, availHours - bookedHours) * 10) / 10,
        };
      })
      .filter((e) => (!divFilter || e.division_id === divFilter))
      .filter((e) => (!skillFilter || e.skills.some((s) => s.skill_id === skillFilter)))
      .filter((e) => (!onlyFree || e.free_hours >= 2));

    res.json({ mode, from, days, employees });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// Drag-and-drop reassign operator validated by Named-mode R7
const reassignSchema = z.object({
  assignment_id: z.string().uuid(),
  to_employee_id: z.string().uuid(),
});

peopleRouter.post('/people/roster/reassign', requireCapability('people', 'edit'), async (req, res, next) => {
  try {
    const parsed = reassignSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid reassignment request.' } });
      return;
    }
    const out = await withTransaction(async (client) => {
      const aRes = await client.query<{
        id: string; scenario_id: string; operation_id: string; employee_id: string | null;
        skill_id: string; skill_name: string; role: 'Operator' | 'Helper';
        planned_start: Date; planned_end: Date;
      }>(
        `SELECT a.id, a.scenario_id, a.operation_id, a.employee_id, a.skill_id, s.name AS skill_name, a.role,
                os.planned_start, os.planned_end
           FROM assignments a
           JOIN skills s ON s.id = a.skill_id
           JOIN operation_schedules os ON os.operation_id = a.operation_id AND os.scenario_id = a.scenario_id AND os.is_active = true
          WHERE a.id = $1 AND a.is_active = true FOR UPDATE OF a`,
        [parsed.data.assignment_id],
      );
      const a = aRes.rows[0];
      if (!a) throw new HttpError(404, 'not_found', 'Assignment not found.');

      const startMs = new Date(a.planned_start).getTime();
      const endMs = new Date(a.planned_end).getTime();
      const emps = await loadNamedEmployees(client, a.scenario_id, startMs, endMs);
      const target = emps.find((e) => e.id === parsed.data.to_employee_id);
      if (!target) throw new HttpError(404, 'not_found', 'Target employee not found.');

      const check = validateNamedAssignmentR7({
        employee: target,
        requiredSkillId: a.skill_id,
        requiredSkillName: a.skill_name,
        minSkillLevel: 1,
        role: a.role,
        opStartMs: startMs,
        opEndMs: endMs,
        ignoreOperationId: a.operation_id,
      });
      if (!check.ok) {
        throw new HttpError(409, check.code, check.message);
      }

      await client.query(
        `UPDATE assignments SET employee_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1`,
        [a.id, target.id, req.user!.id],
      );
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'assignment',
          entityId: a.id,
          action: 'Update',
          before: { employee_id: a.employee_id },
          after: { employee_id: target.id, operation_id: a.operation_id },
        },
        client,
      );
      return { assignment_id: a.id, employee_id: target.id, employee_name: target.name };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 12.2 Skills matrix tab
// ============================================================
peopleRouter.get('/people/skills-matrix', requireCapability('people', 'view'), async (_req, res, next) => {
  try {
    const emps = await query<{ id: string; code: string; name: string; division_name: string | null }>(
      `SELECT e.id, e.code, e.name, d.name AS division_name
         FROM employees e LEFT JOIN divisions d ON d.id = e.division_id
        WHERE e.is_active = true AND e.status = 'Active'
        ORDER BY e.name`,
    );
    const skills = await query<{ id: string; code: string; name: string }>(
      `SELECT id, code, name FROM skills WHERE is_active = true ORDER BY code`,
    );
    const links = await query<{ employee_id: string; skill_id: string; level: number }>(
      `SELECT employee_id, skill_id, level FROM employee_skills WHERE is_active = true`,
    );

    const levelByKey = new Map<string, number>();
    for (const l of links.rows) levelByKey.set(`${l.employee_id}:${l.skill_id}`, Number(l.level));

    const spofCounts = skills.rows.map((sk) => {
      const countL2 = emps.rows.filter((e) => (levelByKey.get(`${e.id}:${sk.id}`) || 0) >= 2).length;
      return { skill_id: sk.id, code: sk.code, count_level_2_plus: countL2, single_point_of_failure: countL2 < 2 };
    });

    res.json({
      skills: skills.rows,
      rows: emps.rows.map((e) => {
        const levels: Record<string, number | null> = {};
        let held = 0;
        for (const sk of skills.rows) {
          const lv = levelByKey.get(`${e.id}:${sk.id}`) ?? null;
          levels[sk.id] = lv;
          if (lv !== null) held += 1;
        }
        return { employee_id: e.id, code: e.code, name: e.name, division_name: e.division_name, levels, skills_held: held };
      }),
      spof_counts: spofCounts,
    });
  } catch (err) {
    sendErr(res, err, next);
  }
});

const putSkillCellSchema = z.object({
  employee_id: z.string().uuid(),
  skill_id: z.string().uuid(),
  level: z.number().int().min(1).max(3).nullable(),
});

peopleRouter.put('/people/skills-matrix', requireCapability('people', 'edit'), async (req, res, next) => {
  try {
    const parsed = putSkillCellSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid skill level.' } });
      return;
    }
    await withTransaction(async (client) => {
      const existing = await client.query<{ id: string; level: number }>(
        `SELECT id, level FROM employee_skills WHERE employee_id = $1 AND skill_id = $2 AND is_active = true`,
        [parsed.data.employee_id, parsed.data.skill_id],
      );
      if (parsed.data.level === null) {
        if (existing.rows[0]) {
          await client.query(`UPDATE employee_skills SET is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [existing.rows[0].id, req.user!.id]);
        }
      } else if (existing.rows[0]) {
        await client.query(`UPDATE employee_skills SET level = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [existing.rows[0].id, parsed.data.level, req.user!.id]);
      } else {
        await client.query(
          `INSERT INTO employee_skills (employee_id, skill_id, level, created_by, updated_by) VALUES ($1, $2, $3, $4, $4)`,
          [parsed.data.employee_id, parsed.data.skill_id, parsed.data.level, req.user!.id],
        );
      }
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'employee_skill',
          entityId: `${parsed.data.employee_id}:${parsed.data.skill_id}`,
          action: 'Update',
          before: existing.rows[0] ? { level: existing.rows[0].level } : null,
          after: { level: parsed.data.level },
        },
        client,
      );
    });
    res.status(204).end();
  } catch (err) {
    sendErr(res, err, next);
  }
});

peopleRouter.get('/people/skills-matrix/export.csv', requireCapability('people', 'view'), async (req, res, next) => {
  try {
    const emps = await query<{ id: string; name: string }>(`SELECT id, name FROM employees WHERE is_active = true AND status = 'Active' ORDER BY name`);
    const skills = await query<{ id: string; code: string }>(`SELECT id, code FROM skills WHERE is_active = true ORDER BY code`);
    const links = await query<{ employee_id: string; skill_id: string; level: number }>(`SELECT employee_id, skill_id, level FROM employee_skills WHERE is_active = true`);
    const map = new Map(links.rows.map((l) => [`${l.employee_id}:${l.skill_id}`, l.level]));
    const header = ['employee', ...skills.rows.map((s) => s.code), 'skills_held'].map(csvCell).join(',');
    const lines = emps.rows.map((e) => {
      const vals = skills.rows.map((s) => map.get(`${e.id}:${s.id}`) ?? '');
      const held = vals.filter((v) => v !== '').length;
      return [e.name, ...vals, held].map(csvCell).join(',');
    });
    await writeAuditLog({ userId: req.user!.id, entity: 'skills_matrix', action: 'Export', after: { rows: lines.length } });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="skills_matrix.csv"');
    res.send([header, ...lines].join('\n'));
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 12.3 Leave tab + Find/Apply Replacements (R7)
// ============================================================
peopleRouter.get('/people/leaves', requireCapability('people', 'view'), async (_req, res, next) => {
  try {
    const scenarioId = (await getLiveScenarioId({ query })) || '00000000-0000-0000-0000-000000000000';
    const r = await query<{
      id: string; employee_id: string; employee_name: string; from_date: Date | string;
      to_date: Date | string; leave_type: string; note: string | null; affected_ops: string;
    }>(
      `SELECT l.id, l.employee_id, e.name AS employee_name, l.from_date, l.to_date, l.leave_type, l.note,
              (SELECT COUNT(*)::text FROM assignments a
                 JOIN operation_schedules os ON os.operation_id = a.operation_id AND os.scenario_id = a.scenario_id AND os.is_active = true
                WHERE a.is_active = true AND a.scenario_id = $1 AND a.employee_id = l.employee_id
                  AND os.planned_start::date <= l.to_date AND os.planned_end::date >= l.from_date) AS affected_ops
         FROM leaves l JOIN employees e ON e.id = l.employee_id
        WHERE l.is_active = true
        ORDER BY l.from_date DESC`,
      [scenarioId],
    );
    res.json({
      items: r.rows.map((x) => ({
        id: x.id,
        employee_id: x.employee_id,
        employee_name: x.employee_name,
        from_date: asDateStr(x.from_date),
        to_date: asDateStr(x.to_date),
        leave_type: x.leave_type,
        note: x.note,
        affected_ops: Number(x.affected_ops || 0),
      })),
    });
  } catch (err) {
    sendErr(res, err, next);
  }
});

const leaveSchema = z.object({
  employee_id: z.string().uuid(),
  from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  leave_type: z.enum(['Planned leave', 'Sick', 'Absent']),
  note: z.string().trim().max(200).optional(),
});

peopleRouter.post('/people/leaves', requireCapability('leave_entry', 'edit'), async (req, res, next) => {
  try {
    const parsed = leaveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid leave record.' } });
      return;
    }
    if (parsed.data.to_date < parsed.data.from_date) {
      res.status(422).json({ error: { code: 'validation_error', message: 'To date cannot be before From date.' } });
      return;
    }
    const out = await withTransaction(async (client) => {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO leaves (employee_id, from_date, to_date, leave_type, note, created_by, updated_by)
         VALUES ($1, $2::date, $3::date, $4, $5, $6, $6) RETURNING id`,
        [parsed.data.employee_id, parsed.data.from_date, parsed.data.to_date, parsed.data.leave_type, parsed.data.note || null, req.user!.id],
      );
      const scenarioId = (await getLiveScenarioId(client)) || '00000000-0000-0000-0000-000000000000';
      const aff = await client.query<{ assignment_id: string; operation_id: string; op_name: string }>(
        `SELECT a.id AS assignment_id, a.operation_id, op.name AS op_name
           FROM assignments a
           JOIN operations op ON op.id = a.operation_id
           JOIN operation_schedules os ON os.operation_id = a.operation_id AND os.scenario_id = a.scenario_id AND os.is_active = true
          WHERE a.is_active = true AND a.scenario_id = $1 AND a.employee_id = $2
            AND os.planned_start::date <= $4::date AND os.planned_end::date >= $3::date`,
        [scenarioId, parsed.data.employee_id, parsed.data.from_date, parsed.data.to_date],
      );
      await writeAuditLog(
        { userId: req.user!.id, entity: 'leave', entityId: ins.rows[0].id, action: 'Create', after: parsed.data },
        client,
      );
      return { id: ins.rows[0].id, affected_assignments: aff.rows };
    });
    res.status(201).json(out);
  } catch (err) {
    sendErr(res, err, next);
  }
});

peopleRouter.patch('/people/leaves/:id', requireCapability('leave_entry', 'edit'), async (req, res, next) => {
  try {
    const parsed = leaveSchema.partial().safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid leave update.' } });
      return;
    }
    await withTransaction(async (client) => {
      const cur = await client.query<{ from_date: Date | string; to_date: Date | string; leave_type: string; note: string | null }>(
        `SELECT from_date, to_date, leave_type, note FROM leaves WHERE id = $1 AND is_active = true FOR UPDATE`,
        [req.params.id],
      );
      const row = cur.rows[0];
      if (!row) throw new HttpError(404, 'not_found', 'Leave not found.');
      const fromDate = parsed.data.from_date || asDateStr(row.from_date);
      const toDate = parsed.data.to_date || asDateStr(row.to_date);
      if (toDate < fromDate) throw new HttpError(422, 'validation_error', 'To date cannot be before From date.');
      await client.query(
        `UPDATE leaves SET from_date = $2::date, to_date = $3::date, leave_type = $4, note = $5, updated_at = now(), updated_by = $6 WHERE id = $1`,
        [req.params.id, fromDate, toDate, parsed.data.leave_type || row.leave_type, parsed.data.note ?? row.note, req.user!.id],
      );
      await writeAuditLog(
        { userId: req.user!.id, entity: 'leave', entityId: String(req.params.id), action: 'Update', before: row, after: { fromDate, toDate } },
        client,
      );
    });
    res.json({ ok: true });
  } catch (err) {
    sendErr(res, err, next);
  }
});

peopleRouter.delete('/people/leaves/:id', requireCapability('leave_entry', 'edit'), async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      await client.query(`UPDATE leaves SET is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [req.params.id, req.user!.id]);
      await writeAuditLog({ userId: req.user!.id, entity: 'leave', entityId: String(req.params.id), action: 'Delete' }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    sendErr(res, err, next);
  }
});

peopleRouter.post('/people/leaves/:id/find-replacements', requireCapability('leave_entry', 'edit'), async (req, res, next) => {
  try {
    const lvRes = await query<{ id: string; employee_id: string; from_date: Date | string; to_date: Date | string }>(
      `SELECT id, employee_id, from_date, to_date FROM leaves WHERE id = $1 AND is_active = true`,
      [req.params.id],
    );
    const lv = lvRes.rows[0];
    if (!lv) { res.status(404).json({ error: { code: 'not_found', message: 'Leave not found.' } }); return; }

    const scenarioId = (await getLiveScenarioId({ query })) || '00000000-0000-0000-0000-000000000000';
    const fromStr = asDateStr(lv.from_date);
    const toStr = asDateStr(lv.to_date);
    const startMs = Date.parse(`${fromStr}T00:00:00+05:30`);
    const endMs = Date.parse(`${toStr}T23:59:59+05:30`);

    const emps = await loadNamedEmployees({ query }, scenarioId, startMs, endMs);
    const affRes = await query<{
      assignment_id: string; operation_id: string; op_name: string; machine_name: string | null;
      skill_id: string; skill_name: string; role: 'Operator' | 'Helper';
      planned_start: Date; planned_end: Date;
    }>(
      `SELECT a.id AS assignment_id, a.operation_id, op.name AS op_name, m.name AS machine_name,
              a.skill_id, s.name AS skill_name, a.role, os.planned_start, os.planned_end
         FROM assignments a
         JOIN operations op ON op.id = a.operation_id
         JOIN skills s ON s.id = a.skill_id
         JOIN operation_schedules os ON os.operation_id = a.operation_id AND os.scenario_id = a.scenario_id AND os.is_active = true
         LEFT JOIN machines m ON m.id = os.machine_id
        WHERE a.is_active = true AND a.scenario_id = $1 AND a.employee_id = $2
          AND os.planned_start::date <= $4::date AND os.planned_end::date >= $3::date`,
      [scenarioId, lv.employee_id, fromStr, toStr],
    );

    const suggestions = affRes.rows.map((a) => {
      const rep = pickReplacementOperatorR7({
        employees: emps,
        excludeEmployeeId: lv.employee_id,
        requiredSkillId: a.skill_id,
        requiredSkillName: a.skill_name,
        minSkillLevel: 1,
        role: a.role,
        opStartMs: new Date(a.planned_start).getTime(),
        opEndMs: new Date(a.planned_end).getTime(),
      });
      return {
        assignment_id: a.assignment_id,
        operation_id: a.operation_id,
        op_name: a.op_name,
        machine_name: a.machine_name || '—',
        planned_start: new Date(a.planned_start).toISOString(),
        planned_end: new Date(a.planned_end).toISOString(),
        replacement_id: rep?.id || null,
        replacement_name: rep?.name || 'None found',
      };
    });

    res.json({ suggestions });
  } catch (err) {
    sendErr(res, err, next);
  }
});

peopleRouter.post('/people/leaves/:id/apply-replacements', requireCapability('leave_entry', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      replacements: z.array(z.object({ assignment_id: z.string().uuid(), replacement_id: z.string().uuid() })),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid replacements list.' } });
      return;
    }
    const applied = await withTransaction(async (client) => {
      let count = 0;
      for (const r of parsed.data.replacements) {
        const aRes = await client.query<{
          id: string;
          scenario_id: string;
          operation_id: string;
          employee_id: string | null;
          skill_id: string;
          skill_name: string;
          role: 'Operator' | 'Helper';
          planned_start: Date;
          planned_end: Date;
        }>(
          `SELECT a.id, a.scenario_id, a.operation_id, a.employee_id, a.skill_id, s.name AS skill_name,
                  a.role, os.planned_start, os.planned_end
             FROM assignments a
             JOIN skills s ON s.id = a.skill_id
             JOIN operation_schedules os ON os.operation_id = a.operation_id AND os.scenario_id = a.scenario_id AND os.is_active = true
            WHERE a.id = $1 AND a.is_active = true FOR UPDATE OF a`,
          [r.assignment_id],
        );
        const a = aRes.rows[0];
        if (!a) {
          throw new HttpError(404, 'not_found', 'Assignment not found.');
        }

        const startMs = new Date(a.planned_start).getTime();
        const endMs = new Date(a.planned_end).getTime();
        const emps = await loadNamedEmployees(client, a.scenario_id, startMs, endMs);
        const target = emps.find((e) => e.id === r.replacement_id);
        if (!target) {
          throw new HttpError(404, 'not_found', 'Replacement employee not found.');
        }

        const check = validateNamedAssignmentR7({
          employee: target,
          requiredSkillId: a.skill_id,
          requiredSkillName: a.skill_name,
          minSkillLevel: 1,
          role: a.role,
          opStartMs: startMs,
          opEndMs: endMs,
          ignoreOperationId: a.operation_id,
        });
        if (!check.ok) {
          throw new HttpError(409, check.code, check.message);
        }

        await client.query(
          `UPDATE assignments SET employee_id = $2, updated_at = now(), updated_by = $3 WHERE id = $1 AND is_active = true`,
          [r.assignment_id, r.replacement_id, req.user!.id],
        );
        await writeAuditLog(
          {
            userId: req.user!.id,
            entity: 'assignment',
            entityId: r.assignment_id,
            action: 'Update',
            before: { employee_id: a.employee_id },
            after: { replacement_id: r.replacement_id, leave_id: req.params.id },
          },
          client,
        );
        count += 1;
      }
      return count;
    });
    res.json({ ok: true, applied });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 12.4 Load tab (includes waiting share per T70 / Section 23.7)
// ============================================================
peopleRouter.get('/people/load', requireCapability('people', 'view'), async (req, res, next) => {
  try {
    const scenarioId = (await getLiveScenarioId({ query })) || '00000000-0000-0000-0000-000000000000';
    const days = Math.min(28, Math.max(1, Number(req.query.days || 7)));
    const skillId = String(req.query.skill_id || '').trim();
    const divId = String(req.query.division_id || '').trim();

    const emps = await query<{ id: string; name: string; division_id: string | null; division_name: string | null }>(
      `SELECT e.id, e.name, e.division_id, d.name AS division_name
         FROM employees e LEFT JOIN divisions d ON d.id = e.division_id
        WHERE e.is_active = true AND e.status = 'Active' ORDER BY e.name`,
    );
    const skRes = await query<{ employee_id: string; skill_id: string; code: string }>(
      `SELECT es.employee_id, es.skill_id, s.code FROM employee_skills es JOIN skills s ON s.id = es.skill_id WHERE es.is_active = true`,
    );
    const asgRes = await query<{ employee_id: string; planned_minutes: number; waiting_min: number }>(
      `SELECT a.employee_id, op.planned_minutes, op.waiting_min
         FROM assignments a JOIN operations op ON op.id = a.operation_id
        WHERE a.is_active = true AND a.scenario_id = $1 AND a.employee_id IS NOT NULL AND op.is_active = true`,
      [scenarioId],
    );

    const rows = emps.rows
      .filter((e) => (!divId || e.division_id === divId))
      .filter((e) => (!skillId || skRes.rows.some((s) => s.employee_id === e.id && s.skill_id === skillId)))
      .map((e) => {
        const myAsgs = asgRes.rows.filter((a) => a.employee_id === e.id);
        const prodMin = myAsgs.reduce((s, a) => s + Math.max(0, Number(a.planned_minutes || 0)), 0);
        const waitMin = myAsgs.reduce((s, a) => s + Math.max(0, Number(a.waiting_min || 0)), 0);
        const split = computeCrewLoadSplit(prodMin, waitMin);
        const availHours = days * 8;
        const bookedHours = Math.round((split.crew_booked_min / 60) * 10) / 10;
        const loadPct = availHours > 0 ? Math.round((bookedHours / availHours) * 100) : 0;
        return {
          employee_id: e.id,
          name: e.name,
          division_name: e.division_name,
          available_hours: availHours,
          booked_hours: bookedHours,
          productive_hours: Math.round((split.productive_min / 60) * 10) / 10,
          waiting_hours: Math.round((split.waiting_min / 60) * 10) / 10,
          waiting_share_pct: split.waiting_share_pct,
          load_pct: loadPct,
          overtime_hours: Math.max(0, Math.round((bookedHours - availHours) * 10) / 10),
          skills: skRes.rows.filter((s) => s.employee_id === e.id).map((s) => s.code).join(', '),
        };
      })
      .sort((a, b) => b.load_pct - a.load_pct);

    const avgLoadPct = rows.length > 0 ? Math.round(rows.reduce((s, r) => s + r.load_pct, 0) / rows.length) : 0;
    res.json({ rows, average_load_pct: avgLoadPct, days });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 12.5 Pool headcount & adjustments (Pool mode, D24)
// ============================================================
peopleRouter.get('/people/pools', requireCapability('people', 'view'), async (_req, res, next) => {
  try {
    const settings = await loadSettingsMap({ query });
    const mode: 'Pool' | 'Named' = settings.operator_mode === 'Named' ? 'Named' : 'Pool';
    const cells = await query(
      `SELECT ph.skill_id, s.code AS skill_code, s.name AS skill_name,
              ph.calendar_id, c.name AS calendar_name, ph.shift_code, ph.headcount
         FROM skill_pool_headcounts ph
         JOIN skills s ON s.id = ph.skill_id
         JOIN shift_calendars c ON c.id = ph.calendar_id
        WHERE ph.is_active = true
        ORDER BY s.code, c.name, ph.shift_code`,
    );
    const adjustments = await query(
      `SELECT pa.id, pa.adj_date, pa.shift_code, pa.skill_id, s.code AS skill_code, pa.reduce_by, pa.reason
         FROM pool_adjustments pa JOIN skills s ON s.id = pa.skill_id
        WHERE pa.is_active = true
        ORDER BY pa.adj_date DESC`,
    );
    const today = toIstDateOnly(new Date());
    const strip: Array<{ date: string; shift_code: string; skill_code: string; capacity: number; booked: number; over: boolean }> = [];
    const scenarioId = (await getLiveScenarioId({ query })) || '00000000-0000-0000-0000-000000000000';
    const bookedRes = await query<{ d: string; shift_code: string; skill_code: string; hc: string }>(
      `SELECT to_char(os.planned_start AT TIME ZONE 'Asia/Kolkata', 'YYYY-MM-DD') AS d,
              COALESCE(a.shift_code, '') AS shift_code,
              s.code AS skill_code,
              SUM(a.headcount)::text AS hc
         FROM assignments a
         JOIN skills s ON s.id = a.skill_id
         JOIN operation_schedules os ON os.operation_id = a.operation_id AND os.scenario_id = a.scenario_id AND os.is_active = true
        WHERE a.is_active = true AND a.scenario_id = $1
          AND os.planned_start >= now() AND os.planned_start < now() + interval '14 days'
        GROUP BY 1, 2, 3`,
      [scenarioId],
    );
    const bookedMap = new Map(bookedRes.rows.map((r) => [`${r.d}|${r.shift_code}|${r.skill_code}`, Number(r.hc || 0)]));
    for (let d = 0; d < 14; d++) {
      const dt = new Date(`${today}T00:00:00Z`);
      dt.setUTCDate(dt.getUTCDate() + d);
      const ds = dt.toISOString().slice(0, 10);
      for (const c of cells.rows as Array<{ shift_code: string; skill_code: string; skill_id: string; headcount: number }>) {
        const red = (adjustments.rows as Array<{ adj_date: Date | string; shift_code: string; skill_id: string; reduce_by: number }>)
          .filter((a) => asDateStr(a.adj_date) === ds && a.shift_code.toUpperCase() === c.shift_code.toUpperCase() && a.skill_id === c.skill_id)
          .reduce((s, a) => s + Number(a.reduce_by || 0), 0);
        const cap = Math.max(0, Number(c.headcount || 0) - red);
        const booked = bookedMap.get(`${ds}|${c.shift_code}|${c.skill_code}`) || 0;
        strip.push({ date: ds, shift_code: c.shift_code, skill_code: c.skill_code, capacity: cap, booked, over: booked > cap });
      }
    }

    res.json({
      mode,
      cells: cells.rows.map((r) => ({ ...r, headcount: Number((r as { headcount: number }).headcount) })),
      adjustments: adjustments.rows.map((r) => ({
        ...r,
        adj_date: asDateStr((r as { adj_date: Date | string }).adj_date),
        reduce_by: Number((r as { reduce_by: number }).reduce_by),
      })),
      strip,
    });
  } catch (err) {
    sendErr(res, err, next);
  }
});

peopleRouter.put('/people/pools/headcount', requireCapability('people', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      calendar_id: z.string().uuid(),
      shift_code: z.string().trim().min(1).max(5),
      skill_id: z.string().uuid(),
      headcount: z.number().int().min(0),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid headcount.' } });
      return;
    }
    await withTransaction(async (client) => {
      const existing = await client.query<{ id: string; headcount: number }>(
        `SELECT id, headcount FROM skill_pool_headcounts
          WHERE calendar_id = $1 AND UPPER(shift_code) = UPPER($2) AND weekday IS NULL AND skill_id = $3 AND is_active = true`,
        [parsed.data.calendar_id, parsed.data.shift_code, parsed.data.skill_id],
      );
      if (existing.rows[0]) {
        await client.query(`UPDATE skill_pool_headcounts SET headcount = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [existing.rows[0].id, parsed.data.headcount, req.user!.id]);
      } else {
        await client.query(
          `INSERT INTO skill_pool_headcounts (calendar_id, shift_code, weekday, skill_id, headcount, created_by, updated_by)
           VALUES ($1, $2, NULL, $3, $4, $5, $5)`,
          [parsed.data.calendar_id, parsed.data.shift_code.toUpperCase(), parsed.data.skill_id, parsed.data.headcount, req.user!.id],
        );
      }
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'skill_pool_headcount',
          entityId: `${parsed.data.skill_id}:${parsed.data.shift_code}`,
          action: 'Update',
          before: existing.rows[0] ? { headcount: existing.rows[0].headcount } : null,
          after: { headcount: parsed.data.headcount },
        },
        client,
      );
    });
    res.json({ ok: true });
  } catch (err) {
    sendErr(res, err, next);
  }
});

peopleRouter.post('/people/pools/adjustments', requireCapability('people', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      adj_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      shift_code: z.string().trim().min(1).max(5),
      skill_id: z.string().uuid(),
      reduce_by: z.number().int().min(0),
      reason: z.string().trim().min(1).max(100),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid pool adjustment.' } });
      return;
    }
    const id = await withTransaction(async (client) => {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO pool_adjustments (adj_date, shift_code, skill_id, reduce_by, reason, created_by, updated_by)
         VALUES ($1::date, $2, $3, $4, $5, $6, $6) RETURNING id`,
        [parsed.data.adj_date, parsed.data.shift_code.toUpperCase(), parsed.data.skill_id, parsed.data.reduce_by, parsed.data.reason, req.user!.id],
      );
      await writeAuditLog(
        { userId: req.user!.id, entity: 'pool_adjustment', entityId: ins.rows[0].id, action: 'Create', after: parsed.data },
        client,
      );
      return ins.rows[0].id;
    });
    res.status(201).json({ id });
  } catch (err) {
    sendErr(res, err, next);
  }
});

peopleRouter.delete('/people/pools/adjustments/:id', requireCapability('people', 'edit'), async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      await client.query(`UPDATE pool_adjustments SET is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [req.params.id, req.user!.id]);
      await writeAuditLog({ userId: req.user!.id, entity: 'pool_adjustment', entityId: String(req.params.id), action: 'Delete' }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    sendErr(res, err, next);
  }
});
