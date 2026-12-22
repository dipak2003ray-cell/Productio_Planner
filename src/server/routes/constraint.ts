import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { writeAuditLog } from '../audit.js';
import { HttpError, getLiveScenarioId } from '../orders/service.js';
import { enqueuePlanningJob } from '../planning/queue.js';
import { loadSettingsMap } from '../planning/service.js';
import {
  computePlantConstraintState,
  releaseAllDueBatchesTx,
  releaseBatchTx,
  runAlertEvaluator,
} from '../stage5/service.js';
import { ALERT_MESSAGES, ALERT_NOTIFIED_ROLES, canUserSeeAlert, computeCampaignSetups } from '../../shared/stage5.js';
import { toIstDateOnly } from '../../shared/orders.js';

export const constraintRouter = Router();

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

// ============================================================
// Section 26 — Constraint & Buffers
// ============================================================
constraintRouter.use('/constraint', requireAuth, requireCsrf);

constraintRouter.get('/constraint/overview', requireCapability('constraint_view', 'view'), async (_req, res, next) => {
  try {
    const state = await computePlantConstraintState({ query });
    res.json(state);
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/constraint/recheck', requireCapability('constraint_edit', 'edit'), async (req, res, next) => {
  try {
    const prevSettings = await loadSettingsMap({ query });
    const prevKey = String(prevSettings.constraint_last_key || '');
    const state = await computePlantConstraintState({ query });
    const nextKey = state.constraint_resource_key || '';

    if (prevKey && nextKey && prevKey !== nextKey) {
      await query(
        `INSERT INTO alerts (alert_type, entity_key, severity, message, created_by, updated_by)
         VALUES ('A19', $1, 'Info', $2, $3, $3)
         ON CONFLICT (alert_type, entity_key) WHERE is_active = true AND resolved_at IS NULL AND entity_key IS NOT NULL
         DO UPDATE SET message = EXCLUDED.message, updated_at = now()`,
        [`constraint_move:${nextKey}`, ALERT_MESSAGES.A19(prevKey, nextKey), req.user!.id],
      );
    }
    await query(
      `INSERT INTO settings (key, value, updated_by)
       VALUES ('constraint_last_key', $1::jsonb, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = $2`,
      [JSON.stringify(nextKey), req.user!.id],
    );
    await runAlertEvaluator({ query });
    await writeAuditLog({
      userId: req.user!.id,
      entity: 'constraint',
      action: 'Update',
      after: { action: 'recheck', constraint_resource_key: nextKey, load_pct: state.constraint_load_pct },
    });
    res.json(state);
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/constraint/pin', requireCapability('constraint_edit', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({ resource_key: z.string().trim().min(1) }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Choose a resource to pin.' } });
      return;
    }
    const prevSettings = await loadSettingsMap({ query });
    const prevKey = String(prevSettings.constraint_last_key || '');
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO settings (key, value, updated_by) VALUES ('constraint_mode', '"Pinned"'::jsonb, $1)
         ON CONFLICT (key) DO UPDATE SET value = '"Pinned"'::jsonb, updated_at = now(), updated_by = $1`,
        [req.user!.id],
      );
      await client.query(
        `INSERT INTO settings (key, value, updated_by) VALUES ('constraint_pinned_resource', $1::jsonb, $2)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = $2`,
        [JSON.stringify(parsed.data.resource_key), req.user!.id],
      );
      await writeAuditLog(
        { userId: req.user!.id, entity: 'constraint', action: 'Update', after: { mode: 'Pinned', pinned_resource: parsed.data.resource_key } },
        client,
      );
    });
    const state = await computePlantConstraintState({ query });
    const nextKey = state.constraint_resource_key || '';
    if (prevKey && nextKey && prevKey !== nextKey) {
      await query(
        `INSERT INTO alerts (alert_type, entity_key, severity, message, created_by, updated_by)
         VALUES ('A19', $1, 'Info', $2, $3, $3)
         ON CONFLICT (alert_type, entity_key) WHERE is_active = true AND resolved_at IS NULL AND entity_key IS NOT NULL
         DO UPDATE SET message = EXCLUDED.message, updated_at = now()`,
        [`constraint_move:${nextKey}`, ALERT_MESSAGES.A19(prevKey, nextKey), req.user!.id],
      );
    }
    await query(
      `INSERT INTO settings (key, value, updated_by)
       VALUES ('constraint_last_key', $1::jsonb, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = $2`,
      [JSON.stringify(nextKey), req.user!.id],
    );
    res.json(state);
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/constraint/unpin', requireCapability('constraint_edit', 'edit'), async (req, res, next) => {
  try {
    const prevSettings = await loadSettingsMap({ query });
    const prevKey = String(prevSettings.constraint_last_key || '');
    await withTransaction(async (client) => {
      await client.query(
        `INSERT INTO settings (key, value, updated_by) VALUES ('constraint_mode', '"Auto"'::jsonb, $1)
         ON CONFLICT (key) DO UPDATE SET value = '"Auto"'::jsonb, updated_at = now(), updated_by = $1`,
        [req.user!.id],
      );
      await client.query(
        `INSERT INTO settings (key, value, updated_by) VALUES ('constraint_pinned_resource', '""'::jsonb, $1)
         ON CONFLICT (key) DO UPDATE SET value = '""'::jsonb, updated_at = now(), updated_by = $1`,
        [req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'constraint', action: 'Update', after: { mode: 'Auto' } }, client);
    });
    const state = await computePlantConstraintState({ query });
    const nextKey = state.constraint_resource_key || '';
    if (prevKey && nextKey && prevKey !== nextKey) {
      await query(
        `INSERT INTO alerts (alert_type, entity_key, severity, message, created_by, updated_by)
         VALUES ('A19', $1, 'Info', $2, $3, $3)
         ON CONFLICT (alert_type, entity_key) WHERE is_active = true AND resolved_at IS NULL AND entity_key IS NOT NULL
         DO UPDATE SET message = EXCLUDED.message, updated_at = now()`,
        [`constraint_move:${nextKey}`, ALERT_MESSAGES.A19(prevKey, nextKey), req.user!.id],
      );
    }
    await query(
      `INSERT INTO settings (key, value, updated_by)
       VALUES ('constraint_last_key', $1::jsonb, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = $2`,
      [JSON.stringify(nextKey), req.user!.id],
    );
    res.json(state);
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/constraint/replan', requireCapability('constraint_edit', 'edit'), async (req, res, next) => {
  try {
    const scenarioId = await getLiveScenarioId({ query });
    if (!scenarioId) { res.status(404).json({ error: { code: 'not_found', message: 'Live scenario not found.' } }); return; }
    const queued = await enqueuePlanningJob({
      jobType: 'auto_plan',
      scenarioId,
      userId: req.user!.id,
      payload: { scope: 'all', timeLimitSec: 30 },
    });
    await writeAuditLog({ userId: req.user!.id, entity: 'constraint', action: 'Schedule', after: { action: 'replan_constraint', job_id: queued.id } });
    res.status(202).json(queued);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// 26.7 Elevate: Add extra time dialog
const extraTimeSchema = z.object({
  machine_id: z.string().uuid().optional(),
  machine_group_id: z.string().uuid().optional(),
  exception_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start_time: z.string().regex(/^\d{2}:\d{2}$/),
  end_time: z.string().regex(/^\d{2}:\d{2}$/),
  reason: z.string().trim().min(1, 'Reason is mandatory.').max(100),
});

constraintRouter.post('/constraint/extra-time', requireCapability('constraint_edit', 'edit'), async (req, res, next) => {
  try {
    const parsed = extraTimeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid extra time entry.' } });
      return;
    }
    const { machine_id, machine_group_id, exception_date, start_time, end_time, reason } = parsed.data;
    if ((machine_id && machine_group_id) || (!machine_id && !machine_group_id)) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Choose either one machine or one machine group.' } });
      return;
    }
    const today = toIstDateOnly(new Date());
    if (exception_date < today) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Extra time date cannot be in the past.' } });
      return;
    }
    const [sh, sm] = start_time.split(':').map(Number);
    const [eh, em] = end_time.split(':').map(Number);
    const diffMin = eh * 60 + em - (sh * 60 + sm);
    if (diffMin <= 0 || diffMin > 12 * 60) {
      res.status(422).json({ error: { code: 'validation_error', message: 'End time must be after Start time and at most 12 hours later.' } });
      return;
    }
    const hours = Math.round((diffMin / 60) * 10) / 10;

    const id = await withTransaction(async (client) => {
      const ins = await client.query<{ id: string }>(
        `INSERT INTO calendar_exceptions (machine_id, machine_group_id, exception_date, start_time, end_time, exception_type, reason, created_by, updated_by)
         VALUES ($1, $2, $3::date, $4::time, $5::time, 'Extra time', $6, $7, $7) RETURNING id`,
        [machine_id || null, machine_group_id || null, exception_date, start_time, end_time, reason, req.user!.id],
      );
      await writeAuditLog(
        { userId: req.user!.id, entity: 'calendar_exception', entityId: ins.rows[0].id, action: 'Create', after: parsed.data },
        client,
      );
      return ins.rows[0].id;
    });
    res.status(201).json({
      id,
      hours,
      toast: `Extra time added: ${hours} hours. Re-plan to use it.`,
    });
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/constraint/batches/:batchId/release', requireCapability('constraint_edit', 'edit'), async (req, res, next) => {
  try {
    const out = await withTransaction((client) => releaseBatchTx(client, String(req.params.batchId), req.user!.id));
    res.json({ ok: true, ...out });
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/constraint/batches/release-due', requireCapability('constraint_edit', 'edit'), async (req, res, next) => {
  try {
    const out = await withTransaction((client) => releaseAllDueBatchesTx(client, req.user!.id));
    res.json({ ok: true, ...out });
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.get('/constraint/drum/export.csv', requireCapability('constraint_view', 'view'), async (req, res, next) => {
  try {
    const state = await computePlantConstraintState({ query });
    const header = 'seq,machine,start,end,order_no,batch_code,item,qty,setup_applied_min,buffer_pct,zone,upstream_status,material_status,throughput_per_hr';
    const lines = state.drum.map((d) =>
      [
        d.seq, d.machine_name, d.planned_start || '', d.planned_end || '',
        d.order_no, d.batch_code, d.item_name, d.qty, d.setup_applied_min,
        d.buffer_pct, d.zone, d.upstream_status, d.material_status, d.throughput_per_constraint_hour ?? '',
      ].map(csvCell).join(','),
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'constraint_drum', action: 'Export', after: { rows: lines.length } });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="constraint_drum.csv"');
    res.send([header, ...lines].join('\n'));
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// Section 25.4 — Campaign Setup
// ============================================================
constraintRouter.use('/campaigns', requireAuth, requireCsrf);

constraintRouter.get('/campaigns', requireCapability('planning_workspace', 'view'), async (_req, res, next) => {
  try {
    const settings = await loadSettingsMap({ query });
    const campaignWindowDays = Number(settings.campaign_window_days ?? 3);
    const wSetup = Number(settings.w_setup ?? 10);
    const scenarioId = (await getLiveScenarioId({ query })) || '00000000-0000-0000-0000-000000000000';

    const groupsRes = await query<{ id: string; code: string; name: string; setup_by_family: boolean }>(
      `SELECT id, code, name, COALESCE(setup_by_family, false) AS setup_by_family
         FROM machine_groups WHERE is_active = true ORDER BY code`,
    );
    const opsRes = await query<{
      operation_id: string; machine_group_id: string; order_no: string; batch_code: string;
      item_code: string; step_code: string; setup_family: string | null;
      setup_min: number | null; repeat_setup_min: number | null; setup_applied_min: number;
      machine_code: string | null; planned_start: Date | null;
    }>(
      `SELECT op.id AS operation_id, op.machine_group_id, o.order_no, b.batch_code,
              i.code AS item_code, op.step_code, op.setup_family,
              COALESCE(jrs.setup_min, op.setup_applied_min) AS setup_min,
              COALESCE(jrs.repeat_setup_min, 0) AS repeat_setup_min,
              op.setup_applied_min,
              m.code AS machine_code, os.planned_start
         FROM operations op
         JOIN batches b ON b.id = op.batch_id
         JOIN jobs j ON j.id = b.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
         JOIN items i ON i.id = ol.item_id
         LEFT JOIN job_routing_steps_snapshot jrs ON jrs.job_id = j.id AND jrs.step_code = op.step_code AND jrs.is_active = true
         LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $1 AND os.is_active = true
         LEFT JOIN machines m ON m.id = os.machine_id
        WHERE op.is_active = true AND op.status NOT IN ('Completed', 'Cancelled')
          AND o.status IN ('Confirmed', 'Released', 'In production')
        ORDER BY os.planned_start ASC NULLS LAST, b.due_date ASC`,
      [scenarioId],
    );

    const groups = groupsRes.rows.map((g) => {
      const gOps = opsRes.rows.filter((o) => o.machine_group_id === g.id);
      const calc = computeCampaignSetups(
        gOps.map((o) => ({
          id: o.operation_id,
          item_code: o.item_code,
          step_code: o.step_code,
          setup_family: o.setup_family,
          setup_min: Number(o.setup_min || 0),
          repeat_setup_min: Number(o.repeat_setup_min || 0),
        })),
        g.setup_by_family,
      );
      return {
        machine_group_id: g.id,
        code: g.code,
        name: g.name,
        setup_by_family: g.setup_by_family,
        campaign_window_days: campaignWindowDays,
        w_setup: wSetup,
        operations: gOps.map((o, idx) => ({
          operation_id: o.operation_id,
          order_no: o.order_no,
          batch_code: o.batch_code,
          item_code: o.item_code,
          step_code: o.step_code,
          setup_family: o.setup_family,
          setup_min: Number(o.setup_min || 0),
          repeat_setup_min: Number(o.repeat_setup_min || 0),
          setup_applied_min: calc.setupAppliedMin[idx] ?? Number(o.setup_applied_min || 0),
          machine_code: o.machine_code,
          planned_start: o.planned_start ? new Date(o.planned_start).toISOString() : null,
        })),
        total_setup_min: calc.totalSetupMin,
        saved_setup_min: calc.savedMin,
      };
    });

    res.json({ campaign_window_days: campaignWindowDays, w_setup: wSetup, groups });
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.put('/campaigns/settings', requireCapability('constraint_edit', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      campaign_window_days: z.number().int().min(0).max(30).optional(),
      w_setup: z.number().min(0).max(1000).optional(),
      machine_group_id: z.string().uuid().optional(),
      setup_by_family: z.boolean().optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid campaign settings.' } });
      return;
    }
    await withTransaction(async (client) => {
      if (parsed.data.campaign_window_days !== undefined) {
        await client.query(
          `INSERT INTO settings (key, value, updated_by) VALUES ('campaign_window_days', $1::jsonb, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = $2`,
          [JSON.stringify(parsed.data.campaign_window_days), req.user!.id],
        );
      }
      if (parsed.data.w_setup !== undefined) {
        await client.query(
          `INSERT INTO settings (key, value, updated_by) VALUES ('w_setup', $1::jsonb, $2)
           ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = $2`,
          [JSON.stringify(parsed.data.w_setup), req.user!.id],
        );
      }
      if (parsed.data.machine_group_id && parsed.data.setup_by_family !== undefined) {
        await client.query(
          `UPDATE machine_groups SET setup_by_family = $2, updated_at = now(), updated_by = $3 WHERE id = $1`,
          [parsed.data.machine_group_id, parsed.data.setup_by_family, req.user!.id],
        );
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'campaign_settings', action: 'Update', after: parsed.data }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// Section 18 — Alerts Drawer API
// ============================================================
constraintRouter.use('/alerts', requireAuth, requireCsrf);

constraintRouter.get('/alerts', requireCapability('alerts', 'view'), async (req, res, next) => {
  try {
    const tab = String(req.query.tab || 'open').toLowerCase();
    const typeFilter = String(req.query.type || '').trim();
    const sevFilter = String(req.query.severity || '').trim();

    const r = await query<{
      id: string; alert_type: string; severity: 'Info' | 'Warning' | 'Critical';
      order_id: string | null; order_no: string | null; job_id: string | null;
      machine_id: string | null; machine_code: string | null; item_id: string | null;
      batch_id: string | null; operation_id: string | null; message: string;
      raised_at: Date; acknowledged_by: string | null; acknowledged_at: Date | null; resolved_at: Date | null;
      created_by: string | null;
    }>(
      `SELECT a.id, a.alert_type, a.severity, a.order_id, o.order_no, a.job_id,
              a.machine_id, m.code AS machine_code, a.item_id, a.batch_id, a.operation_id,
              a.message, a.raised_at, a.acknowledged_by, a.acknowledged_at, a.resolved_at,
              a.created_by
         FROM alerts a
         LEFT JOIN orders o ON o.id = a.order_id
         LEFT JOIN machines m ON m.id = a.machine_id
         LEFT JOIN alert_snoozes sn ON sn.alert_id = a.id AND sn.user_id = $1
        WHERE a.is_active = true AND a.resolved_at IS NULL
          AND (sn.snoozed_until IS NULL OR sn.snoozed_until < now())
        ORDER BY CASE a.severity WHEN 'Critical' THEN 0 WHEN 'Warning' THEN 1 ELSE 2 END, a.raised_at DESC`,
      [req.user!.id],
    );

    const all = r.rows
      .filter((a) =>
        canUserSeeAlert({
          alertType: a.alert_type,
          userRole: req.user!.role,
          userId: req.user!.id,
          createdBy: a.created_by,
        }),
      )
      .map((a) => ({
        ...a,
        notified_roles: ALERT_NOTIFIED_ROLES[a.alert_type] || [],
        raised_at: new Date(a.raised_at).toISOString(),
        acknowledged_at: a.acknowledged_at ? new Date(a.acknowledged_at).toISOString() : null,
        resolved_at: a.resolved_at ? new Date(a.resolved_at).toISOString() : null,
        link_path: a.order_no
          ? `/orders/${encodeURIComponent(a.order_no)}`
          : a.machine_code
            ? `/machines/${encodeURIComponent(a.machine_code)}`
            : a.item_id
              ? '/materials'
              : ['A16', 'A17', 'A18', 'A19'].includes(a.alert_type)
                ? '/constraint'
                : '/',
      }));

    const counts = {
      open: all.filter((a) => !a.acknowledged_at).length,
      critical: all.filter((a) => a.severity === 'Critical' && !a.acknowledged_at).length,
      acknowledged: all.filter((a) => Boolean(a.acknowledged_at)).length,
      warning: all.filter((a) => a.severity === 'Warning' && !a.acknowledged_at).length,
      info: all.filter((a) => a.severity === 'Info' && !a.acknowledged_at).length,
    };

    const items = all
      .filter((a) => {
        if (tab === 'critical') return a.severity === 'Critical' && !a.acknowledged_at;
        if (tab === 'acknowledged') return Boolean(a.acknowledged_at);
        return !a.acknowledged_at;
      })
      .filter((a) => (!typeFilter || a.alert_type === typeFilter))
      .filter((a) => (!sevFilter || a.severity === sevFilter));

    res.json({ items, counts });
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/alerts/evaluate', requireCapability('alerts', 'edit'), async (_req, res, next) => {
  try {
    const out = await runAlertEvaluator({ query });
    res.json({ ok: true, ...out });
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/alerts/:id/acknowledge', requireCapability('alerts', 'edit'), async (req, res, next) => {
  try {
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE alerts SET acknowledged_by = $2, acknowledged_at = now(), updated_at = now(), updated_by = $2 WHERE id = $1 AND is_active = true`,
        [req.params.id, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'alert', entityId: String(req.params.id), action: 'Update', after: { acknowledged: true } }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/alerts/:id/snooze', requireCapability('alerts', 'edit'), async (req, res, next) => {
  try {
    await query(
      `INSERT INTO alert_snoozes (alert_id, user_id, snoozed_until)
       VALUES ($1, $2, now() + interval '4 hours')
       ON CONFLICT (alert_id, user_id) DO UPDATE SET snoozed_until = EXCLUDED.snoozed_until`,
      [req.params.id, req.user!.id],
    );
    res.json({ ok: true, snoozed_hours: 4 });
  } catch (err) {
    sendErr(res, err, next);
  }
});

constraintRouter.post('/alerts/acknowledge-all', requireCapability('alerts', 'edit'), async (req, res, next) => {
  try {
    const count = await withTransaction(async (client) => {
      const r = await client.query(
        `UPDATE alerts SET acknowledged_by = $1, acknowledged_at = now(), updated_at = now(), updated_by = $1
          WHERE is_active = true AND resolved_at IS NULL AND acknowledged_at IS NULL`,
        [req.user!.id],
      );
      const n = r.rowCount ?? 0;
      await writeAuditLog({ userId: req.user!.id, entity: 'alert', action: 'Update', after: { acknowledge_all: n } }, client);
      return n;
    });
    res.json({ ok: true, acknowledged: count });
  } catch (err) {
    sendErr(res, err, next);
  }
});
