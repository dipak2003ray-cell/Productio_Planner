import { Router } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { writeAuditLog } from '../audit.js';
import { ROLES, SETTINGS_DEFINITIONS } from '../../shared/constants.js';
import { generateOpaqueToken, hashPassword, hashToken } from '../auth/password.js';
import { enqueuePlanningJob } from '../planning/queue.js';
import { toIstDateOnly } from '../../shared/orders.js';
import { getSmtpStatus, isSmtpConfigured, sendPasswordResetEmail, sendTestEmailToAdmin, sendUserInvitationEmail } from '../email/service.js';
import { SCHEDULED_JOB_NAMES } from '../stage7/schedulerJobs.js';

export const adminRouter = Router();
const guard = [requireAuth, requireCsrf] as const;

// ============================================================
// Scenarios (read-only list for top-bar switcher in Stage 1)
// ============================================================
adminRouter.get('/scenarios', ...guard, async (_req, res, next) => {
  try {
    const r = await query(
      `SELECT id, name, is_live, based_on_scenario_id, note, created_at
         FROM scenarios
        WHERE is_active = true
        ORDER BY is_live DESC, name ASC`,
    );
    res.json({ items: r.rows });
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Global search (Section 6.1: orders, jobs, machines, items)
// ============================================================
adminRouter.get('/search', ...guard, async (req, res, next) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 2) {
      res.json({ orders: [], jobs: [], machines: [], items: [] });
      return;
    }
    const like = `%${q}%`;
    const scope = Array.isArray(req.user?.division_scope) ? req.user!.division_scope.filter(Boolean) : [];
    const hasScope = scope.length > 0 && req.user?.role !== 'Admin';
    const [machines, items, orders, jobs] = await Promise.all([
      query(
        `SELECT id, code, name FROM machines WHERE is_active = true AND (code ILIKE $1 OR name ILIKE $1) ORDER BY code LIMIT 10`,
        [like],
      ),
      query(
        `SELECT id, code, name, item_type FROM items WHERE is_active = true AND (code ILIKE $1 OR name ILIKE $1) ORDER BY code LIMIT 10`,
        [like],
      ),
      hasScope
        ? query(
            `SELECT id, order_no AS code, COALESCE(customer_po_no, status) AS name
               FROM orders
              WHERE is_active = true AND order_no ILIKE $1 AND division_id = ANY($2::uuid[])
              ORDER BY order_no LIMIT 10`,
            [like, scope],
          )
        : query(
            `SELECT id, order_no AS code, COALESCE(customer_po_no, status) AS name
               FROM orders
              WHERE is_active = true AND order_no ILIKE $1
              ORDER BY order_no LIMIT 10`,
            [like],
          ),
      hasScope
        ? query(
            `SELECT j.id, j.job_no AS code, j.status AS name
               FROM jobs j
               JOIN order_lines ol ON ol.id = j.order_line_id
               JOIN orders o ON o.id = ol.order_id
              WHERE j.is_active = true AND j.job_no ILIKE $1 AND o.division_id = ANY($2::uuid[])
              ORDER BY j.job_no LIMIT 10`,
            [like, scope],
          )
        : query(
            `SELECT id, job_no AS code, status AS name
               FROM jobs
              WHERE is_active = true AND job_no ILIKE $1
              ORDER BY job_no LIMIT 10`,
            [like],
          ),
    ]);
    res.json({
      orders: orders.rows,
      jobs: jobs.rows,
      machines: machines.rows,
      items: items.rows,
    });
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Alerts summary for top bar bell (Stage 1 skeleton reading real table)
// ============================================================
adminRouter.get('/alerts/summary', ...guard, requireCapability('alerts', 'view'), async (_req, res, next) => {
  try {
    const r = await query<{ severity: string; cnt: string }>(
      `SELECT severity, COUNT(*)::text AS cnt
         FROM alerts
        WHERE is_active = true AND resolved_at IS NULL AND acknowledged_at IS NULL
        GROUP BY severity`,
    );
    const counts = { critical: 0, warning: 0, info: 0 };
    for (const row of r.rows) {
      if (row.severity === 'Critical') counts.critical = Number(row.cnt);
      else if (row.severity === 'Warning') counts.warning = Number(row.cnt);
      else counts.info = Number(row.cnt);
    }
    res.json(counts);
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Settings (14.5, Admin only)
// ============================================================
adminRouter.get('/settings', ...guard, requireCapability('settings_users', 'view'), async (_req, res, next) => {
  try {
    const r = await query<{ key: string; value: unknown; updated_at: Date }>(
      `SELECT key, value, updated_at FROM settings WHERE is_active = true`,
    );
    const map = new Map(r.rows.map((row) => [row.key, row]));
    const items = SETTINGS_DEFINITIONS.map((def) => ({
      ...def,
      value: map.has(def.key) ? map.get(def.key)!.value : def.defaultValue,
      updated_at: map.get(def.key)?.updated_at ?? null,
    }));
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

adminRouter.put('/settings', ...guard, requireCapability('settings_users', 'edit'), async (req, res, next) => {
  try {
    const body = req.body as { values?: Record<string, unknown> };
    if (!body || typeof body.values !== 'object' || !body.values) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Provide settings values.' } });
      return;
    }

    const defMap = new Map(SETTINGS_DEFINITIONS.map((d) => [d.key, d]));
    const updates: { key: string; value: unknown }[] = [];

    for (const [key, rawVal] of Object.entries(body.values)) {
      const def = defMap.get(key);
      if (!def) continue;
      if (def.type === 'number') {
        const n = Number(rawVal);
        if (!Number.isFinite(n)) {
          res.status(422).json({ error: { code: 'validation_error', message: `${def.label} must be a number.` } });
          return;
        }
        if (def.min !== undefined && n < def.min) {
          res.status(422).json({ error: { code: 'validation_error', message: `${def.label} must be at least ${def.min}.` } });
          return;
        }
        if (def.max !== undefined && n > def.max) {
          res.status(422).json({ error: { code: 'validation_error', message: `${def.label} must be at most ${def.max}.` } });
          return;
        }
        updates.push({ key, value: n });
      } else if (def.type === 'boolean') {
        updates.push({ key, value: Boolean(rawVal) });
      } else if (def.type === 'select') {
        const v = String(rawVal);
        if (def.options && !def.options.includes(v)) {
          res.status(422).json({ error: { code: 'validation_error', message: `Invalid value for ${def.label}.` } });
          return;
        }
        updates.push({ key, value: key === 'snap_minutes' ? Number(v) : v });
      } else if (def.type === 'json') {
        if (typeof rawVal === 'string') {
          try {
            updates.push({ key, value: JSON.parse(rawVal || '{}') });
          } catch {
            res.status(422).json({ error: { code: 'validation_error', message: `${def.label} must be valid JSON.` } });
            return;
          }
        } else {
          updates.push({ key, value: rawVal ?? {} });
        }
      } else {
        updates.push({ key, value: String(rawVal ?? '') });
      }
    }

    await withTransaction(async (client) => {
      for (const u of updates) {
        const prev = await client.query<{ value: unknown }>(
          `SELECT value FROM settings WHERE key = $1`,
          [u.key],
        );
        const beforeVal = prev.rows[0]?.value;
        if (JSON.stringify(beforeVal) === JSON.stringify(u.value)) continue;
        await client.query(
          `INSERT INTO settings (key, value, created_by, updated_by)
           VALUES ($1, $2::jsonb, $3, $3)
           ON CONFLICT (key) DO UPDATE
             SET value = EXCLUDED.value, updated_at = now(), updated_by = $3`,
          [u.key, JSON.stringify(u.value), req.user!.id],
        );
        await writeAuditLog(
          {
            userId: req.user!.id,
            entity: 'setting',
            entityId: u.key,
            action: 'Update',
            before: { key: u.key, value: beforeVal },
            after: { key: u.key, value: u.value },
          },
          client,
        );
      }
    });

    res.json({ ok: true, updated: updates.length });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/settings/recompute-history', ...guard, requireCapability('settings_users', 'edit'), async (req, res, next) => {
  try {
    const today = toIstDateOnly(new Date());
    const defaultFrom = toIstDateOnly(new Date(Date.now() - 90 * 86_400_000));
    const fromDate = typeof req.body?.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.from)
      ? req.body.from
      : defaultFrom;
    const toDate = typeof req.body?.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(req.body.to)
      ? req.body.to
      : today;
    if (fromDate > toDate) {
      res.status(422).json({ error: { code: 'validation_error', message: 'From date cannot be after To date.' } });
      return;
    }
    const queued = await enqueuePlanningJob({
      jobType: 'recompute_history',
      scenarioId: 'global',
      userId: req.user!.id,
      payload: {
        fromDate,
        toDate,
        includeToday: Boolean(req.body?.include_today),
      },
    });
    await writeAuditLog({
      userId: req.user!.id,
      entity: 'capital_daily',
      entityId: queued.job_id,
      action: 'Update',
      after: { fromDate, toDate, job_id: queued.job_id },
    });
    res.status(202).json(queued);
  } catch (err) {
    next(err);
  }
});

// Email configuration status (Admin only, never exposes MAIL_APP_PASSWORD / SMTP_PASSWORD)
adminRouter.get('/admin/smtp-status', ...guard, requireCapability('settings_users', 'view'), (_req, res) => {
  res.json(getSmtpStatus());
});

// Send a test email to the signed-in Admin's own address (Admin only)
adminRouter.post('/admin/smtp-test', ...guard, requireCapability('settings_users', 'edit'), async (req, res, next) => {
  try {
    const adminEmail = (req.user?.email || '').trim();
    const adminName = (req.user?.name || 'Admin').trim();
    if (!adminEmail || !adminEmail.includes('@')) {
      res.status(422).json({
        error: { code: 'invalid_admin_email', message: 'Your Admin account does not have a valid email address.' },
      });
      return;
    }
    if (!isSmtpConfigured()) {
      const status = getSmtpStatus();
      res.status(422).json({
        error: { code: 'email_not_configured', message: status.message },
      });
      return;
    }
    const origin = req.get('origin') || `${req.protocol}://${req.get('host')}`;
    const result = await sendTestEmailToAdmin({
      to: adminEmail,
      name: adminName,
      requestOrigin: origin,
    });
    await writeAuditLog({
      userId: req.user!.id,
      entity: 'email_test',
      entityId: req.user!.id,
      action: 'Create',
      after: {
        to: adminEmail,
        ok: result.ok,
        ...(result.ok ? {} : { error: result.message }),
      },
    });
    if (!result.ok) {
      res.status(422).json({
        error: { code: 'smtp_test_failed', message: result.message },
      });
      return;
    }
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// Scheduled job run history (Admin only — proposed addition to Section 14.5)
adminRouter.get('/admin/scheduled-jobs', ...guard, requireCapability('settings_users', 'view'), async (_req, res, next) => {
  try {
    const r = await query<{
      job_name: string;
      last_run_at: Date;
      last_status: string;
      last_summary: unknown;
      last_error: string | null;
      duration_ms: number;
    }>(
      `SELECT job_name, last_run_at, last_status, last_summary, last_error, duration_ms
         FROM scheduled_job_runs`,
    );
    const byName = new Map(r.rows.map((row) => [row.job_name, row]));
    const items = SCHEDULED_JOB_NAMES.map((name) => {
      const row = byName.get(name);
      return {
        job_name: name,
        last_run_at: row?.last_run_at ? row.last_run_at.toISOString() : null,
        last_status: row?.last_status ?? 'never',
        last_summary: row?.last_summary ?? null,
        last_error: row?.last_error ?? null,
        duration_ms: row?.duration_ms ?? null,
      };
    });
    res.json({ items });
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Users and Roles (14.4, Admin only)
// ============================================================
adminRouter.get('/users', ...guard, requireCapability('settings_users', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT u.id, u.name, u.email, u.role, u.division_scope, u.employee_id,
              e.name AS employee_name, u.operator_language, u.status,
              u.last_login_at, u.is_active, u.created_at
         FROM users u
         LEFT JOIN employees e ON e.id = u.employee_id
        WHERE ($1::boolean OR u.is_active = true)
        ORDER BY u.name ASC`,
      [showInactive],
    );
    res.json({ items: r.rows });
  } catch (err) {
    next(err);
  }
});

const createUserSchema = z.object({
  name: z.string().trim().min(2).max(120),
  email: z.string().trim().email().max(180),
  role: z.enum(ROLES),
  division_scope: z.array(z.string().uuid()).default([]),
  employee_id: z.string().uuid().nullable().optional(),
  operator_language: z.enum(['en', 'hi', 'bn']).optional(),
  password: z.string().min(10).max(200).optional(),
});

adminRouter.post('/users', ...guard, requireCapability('settings_users', 'edit'), async (req, res, next) => {
  try {
    const parsed = createUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid user data.' } });
      return;
    }
    const d = parsed.data;
    if ((d.role === 'Operator' || d.role === 'Supervisor') && !d.employee_id) {
      res.status(422).json({
        error: { code: 'employee_required', message: `An employee must be linked for the ${d.role} role.` },
      });
      return;
    }

    const email = d.email.toLowerCase();
    const inviteToken = generateOpaqueToken();
    const inviteHash = hashToken(inviteToken);
    const pwHash = d.password ? await hashPassword(d.password) : null;

    const created = await withTransaction(async (client) => {
      const langRes = await client.query<{ value: unknown }>(
        `SELECT value FROM settings WHERE key = 'default_operator_language' LIMIT 1`,
      );
      const defaultLang = String(langRes.rows[0]?.value || 'en');
      const lang = d.operator_language || (['en', 'hi', 'bn'].includes(defaultLang) ? defaultLang : 'en');

      const ins = await client.query(
        `INSERT INTO users (name, email, password_hash, role, division_scope, employee_id,
                            operator_language, status, invite_token_hash, invite_expires_at,
                            created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, 'Active', $8, now() + interval '3 days', $9, $9)
         RETURNING id, name, email, role, division_scope, employee_id, operator_language, status, is_active`,
        [d.name, email, pwHash, d.role, d.division_scope, d.employee_id ?? null, lang, pwHash ? null : inviteHash, req.user!.id],
      );
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'user',
          entityId: ins.rows[0].id,
          action: 'Create',
          after: ins.rows[0],
        },
        client,
      );
      return ins.rows[0];
    });

    let emailSent = false;
    let emailNotice: string | undefined;
    if (!pwHash) {
      const origin = req.get('origin') || `${req.protocol}://${req.get('host')}`;
      const mail = await sendUserInvitationEmail({
        to: email,
        name: d.name,
        token: inviteToken,
        expiresDays: 3,
        requestOrigin: origin,
      });
      emailSent = mail.sent;
      emailNotice = mail.notice;
    }

    res.status(201).json({
      user: created,
      invite_link_expires_days: pwHash ? null : 3,
      email_sent: emailSent,
      ...(emailNotice ? { email_notice: emailNotice } : {}),
    });
  } catch (err) {
    next(err);
  }
});

const updateUserSchema = z.object({
  name: z.string().trim().min(2).max(120).optional(),
  role: z.enum(ROLES).optional(),
  division_scope: z.array(z.string().uuid()).optional(),
  employee_id: z.string().uuid().nullable().optional(),
  operator_language: z.enum(['en', 'hi', 'bn']).optional(),
  status: z.enum(['Active', 'Inactive']).optional(),
  password: z.string().min(10).max(200).optional(),
});

adminRouter.patch('/users/:id', ...guard, requireCapability('settings_users', 'edit'), async (req, res, next) => {
  try {
    const parsed = updateUserSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid update.' } });
      return;
    }
    const id = String(req.params.id);
    const prevRes = await query(`SELECT * FROM users WHERE id = $1 LIMIT 1`, [id]);
    const prev = prevRes.rows[0];
    if (!prev) {
      res.status(404).json({ error: { code: 'not_found', message: 'User not found.' } });
      return;
    }

    const nextRole = parsed.data.role ?? prev.role;
    const nextEmp = parsed.data.employee_id !== undefined ? parsed.data.employee_id : prev.employee_id;
    if ((nextRole === 'Operator' || nextRole === 'Supervisor') && !nextEmp) {
      res.status(422).json({
        error: { code: 'employee_required', message: `An employee must be linked for the ${nextRole} role.` },
      });
      return;
    }

    const pwHash = parsed.data.password ? await hashPassword(parsed.data.password) : prev.password_hash;
    const updated = await withTransaction(async (client) => {
      const u = await client.query(
        `UPDATE users
            SET name = $2,
                role = $3,
                division_scope = $4::uuid[],
                employee_id = $5,
                operator_language = $6,
                status = $7,
                password_hash = $8,
                updated_at = now(),
                updated_by = $9
          WHERE id = $1
          RETURNING id, name, email, role, division_scope, employee_id, operator_language, status, is_active`,
        [
          id,
          parsed.data.name ?? prev.name,
          nextRole,
          parsed.data.division_scope ?? prev.division_scope,
          nextEmp,
          parsed.data.operator_language ?? prev.operator_language,
          parsed.data.status ?? prev.status,
          pwHash,
          req.user!.id,
        ],
      );
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'user',
          entityId: id,
          action: 'Update',
          before: { name: prev.name, role: prev.role, division_scope: prev.division_scope, employee_id: prev.employee_id, status: prev.status },
          after: u.rows[0],
        },
        client,
      );
      return u.rows[0];
    });
    res.json({ user: updated });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/users/:id/deactivate', ...guard, requireCapability('settings_users', 'edit'), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    if (id === req.user!.id) {
      res.status(422).json({ error: { code: 'cannot_deactivate_self', message: 'You cannot deactivate your own account.' } });
      return;
    }
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE users SET is_active = false, status = 'Inactive', updated_at = now(), updated_by = $2 WHERE id = $1`,
        [id, req.user!.id],
      );
      await client.query(`UPDATE sessions SET revoked_at = now() WHERE user_id = $1 AND revoked_at IS NULL`, [id]);
      await writeAuditLog({ userId: req.user!.id, entity: 'user', entityId: id, action: 'Delete' }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/users/:id/reactivate', ...guard, requireCapability('settings_users', 'edit'), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE users SET is_active = true, status = 'Active', updated_at = now(), updated_by = $2 WHERE id = $1`,
        [id, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'user', entityId: id, action: 'Update', after: { is_active: true } }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/users/:id/resend-invite', ...guard, requireCapability('settings_users', 'edit'), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const inviteToken = generateOpaqueToken();
    const inviteHash = hashToken(inviteToken);

    const user = await withTransaction(async (client) => {
      const r = await client.query<{ id: string; name: string; email: string; is_active: boolean; status: string }>(
        `SELECT id, name, email, is_active, status FROM users WHERE id = $1 LIMIT 1`,
        [id],
      );
      const u = r.rows[0];
      if (!u || !u.is_active || u.status !== 'Active') return null;

      await client.query(
        `UPDATE users
            SET invite_token_hash = $2,
                invite_expires_at = now() + interval '3 days',
                updated_at = now(),
                updated_by = $3
          WHERE id = $1`,
        [id, inviteHash, req.user!.id],
      );
      await writeAuditLog(
        { userId: req.user!.id, entity: 'user', entityId: id, action: 'Update', after: { invitation_resent: true } },
        client,
      );
      return u;
    });

    if (!user) {
      res.status(404).json({ error: { code: 'not_found', message: 'Active user not found.' } });
      return;
    }

    const origin = req.get('origin') || `${req.protocol}://${req.get('host')}`;
    const mail = await sendUserInvitationEmail({
      to: user.email,
      name: user.name,
      token: inviteToken,
      expiresDays: 3,
      requestOrigin: origin,
    });
    res.json({
      ok: true,
      invite_link_expires_days: 3,
      email_sent: mail.sent,
      email_notice: mail.notice,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.post('/users/:id/reset-password', ...guard, requireCapability('settings_users', 'edit'), async (req, res, next) => {
  try {
    const id = String(req.params.id);
    const resetToken = generateOpaqueToken();
    const resetHash = hashToken(resetToken);

    const user = await withTransaction(async (client) => {
      const r = await client.query<{ id: string; name: string; email: string; is_active: boolean; status: string }>(
        `SELECT id, name, email, is_active, status FROM users WHERE id = $1 LIMIT 1`,
        [id],
      );
      const u = r.rows[0];
      if (!u || !u.is_active || u.status !== 'Active') return null;

      await client.query(
        `UPDATE users
            SET reset_token_hash = $2,
                reset_expires_at = now() + interval '3 days',
                updated_at = now(),
                updated_by = $3
          WHERE id = $1`,
        [id, resetHash, req.user!.id],
      );
      await writeAuditLog(
        { userId: req.user!.id, entity: 'user', entityId: id, action: 'Update', after: { password_reset_requested: true } },
        client,
      );
      return u;
    });

    if (!user) {
      res.status(404).json({ error: { code: 'not_found', message: 'Active user not found.' } });
      return;
    }

    const origin = req.get('origin') || `${req.protocol}://${req.get('host')}`;
    const mail = await sendPasswordResetEmail({
      to: user.email,
      name: user.name,
      token: resetToken,
      expiresDays: 3,
      requestOrigin: origin,
    });
    res.json({
      ok: true,
      reset_link_expires_days: 3,
      email_sent: mail.sent,
      email_notice: mail.notice,
    });
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Audit Log (14.6, Admin and Finance only, read-only)
// ============================================================
function buildAuditFilterClause(reqQuery: Record<string, unknown>): {
  whereSql: string;
  params: unknown[];
  activeFilters: Record<string, string>;
} {
  const from = reqQuery.from ? String(reqQuery.from) : null;
  const to = reqQuery.to ? String(reqQuery.to) : null;
  const userId = reqQuery.user_id ? String(reqQuery.user_id) : null;
  const entity = reqQuery.entity ? String(reqQuery.entity) : null;
  const action = reqQuery.action ? String(reqQuery.action) : null;

  const where: string[] = [];
  const params: unknown[] = [];
  const activeFilters: Record<string, string> = {};
  if (from) {
    params.push(from);
    where.push(`a.at >= $${params.length}::timestamptz`);
    activeFilters.from = from;
  }
  if (to) {
    params.push(to);
    where.push(`a.at <= $${params.length}::timestamptz`);
    activeFilters.to = to;
  }
  if (userId) {
    params.push(userId);
    where.push(`a.user_id = $${params.length}::uuid`);
    activeFilters.user_id = userId;
  }
  if (entity) {
    params.push(entity);
    where.push(`a.entity = $${params.length}`);
    activeFilters.entity = entity;
  }
  if (action) {
    params.push(action);
    where.push(`a.action = $${params.length}`);
    activeFilters.action = action;
  }
  return {
    whereSql: where.length > 0 ? `WHERE ${where.join(' AND ')}` : '',
    params,
    activeFilters,
  };
}

adminRouter.get('/audit', ...guard, requireCapability('audit_log', 'view'), async (req, res, next) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const pageSize = [25, 50, 100].includes(Number(req.query.page_size)) ? Number(req.query.page_size) : 25;
    const offset = (page - 1) * pageSize;

    const { whereSql, params } = buildAuditFilterClause(req.query as Record<string, unknown>);

    const countRes = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM audit_logs a ${whereSql}`,
      params,
    );
    const total = Number(countRes.rows[0]?.cnt || '0');

    const rowsRes = await query(
      `SELECT a.id, a.at, a.user_id, COALESCE(u.name, 'System') AS user_name,
              a.entity, a.entity_id, a.action, a.before_json, a.after_json
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         ${whereSql}
        ORDER BY a.at DESC
        LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, pageSize, offset],
    );

    const [entitiesRes, usersRes] = await Promise.all([
      query<{ entity: string }>(`SELECT DISTINCT entity FROM audit_logs ORDER BY entity ASC`),
      query<{ id: string; name: string }>(
        `SELECT DISTINCT u.id, u.name
           FROM audit_logs a
           JOIN users u ON u.id = a.user_id
          ORDER BY u.name ASC`,
      ),
    ]);

    res.json({
      items: rowsRes.rows,
      total,
      page,
      page_size: pageSize,
      entities: entitiesRes.rows.map((r) => r.entity),
      users: usersRes.rows,
    });
  } catch (err) {
    next(err);
  }
});

adminRouter.get('/audit/export.csv', ...guard, requireCapability('audit_log', 'view'), async (req, res, next) => {
  try {
    const { whereSql, params, activeFilters } = buildAuditFilterClause(req.query as Record<string, unknown>);
    const r = await query<{
      at: Date;
      user_name: string;
      entity: string;
      entity_id: string | null;
      action: string;
      before_json: unknown;
      after_json: unknown;
    }>(
      `SELECT a.at, COALESCE(u.name, 'System') AS user_name, a.entity, a.entity_id, a.action, a.before_json, a.after_json
         FROM audit_logs a
         LEFT JOIN users u ON u.id = a.user_id
         ${whereSql}
        ORDER BY a.at DESC
        LIMIT 5000`,
      params,
    );
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? '' : typeof v === 'string' ? v : JSON.stringify(v);
      return `"${s.replace(/"/g, '""')}"`;
    };
    const lines = [
      'Time,User,Entity,Entity ID,Action,Before,After',
      ...r.rows.map((row) =>
        [row.at.toISOString(), row.user_name, row.entity, row.entity_id || '', row.action, row.before_json, row.after_json]
          .map(esc)
          .join(','),
      ),
    ];
    await writeAuditLog({
      userId: req.user!.id,
      entity: 'audit_log',
      action: 'Export',
      after: { rows: r.rows.length, filters: activeFilters },
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="audit-log.csv"');
    res.send(lines.join('\n'));
  } catch (err) {
    next(err);
  }
});
