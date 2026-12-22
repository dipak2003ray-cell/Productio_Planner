import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { canEdit, canView } from '../../shared/rbac.js';
import { writeAuditLog } from '../audit.js';
import {
  formatCodeUpper,
  parseTimeToMinutes,
  validateBom,
  validateRouting,
  validateShiftBreaks,
  type BomLineInput,
  type RoutingLinkInput,
  type RoutingStepInput,
} from '../../shared/validators.js';
import {
  DOWNTIME_REASONS,
  EMPLOYEE_STATUSES,
  ISSUE_TIMINGS,
  ITEM_TYPES,
  LAG_BASES,
  LEAVE_TYPES,
  LINK_TYPES,
  MACHINE_STATUSES,
  PO_STATUSES,
  PRIORITY_CLASSES,
  TRANSFER_MODES,
  UOMS,
} from '../../shared/constants.js';
import { generateBlankTemplateBuffer, IMPORT_TEMPLATES } from '../import/templates.js';
import { processGoLiveImport } from '../import/importer.js';
import { clearAutoBomPendingIfValid, clearAutoRoutePendingIfValid, lineHasStartedOperations } from '../orders/service.js';

export const mastersRouter = Router();

mastersRouter.use(requireAuth, requireCsrf);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB max (Section 19)
});

function hasDivisionAccess(userDivisions: string[], divisionId: string | null | undefined): boolean {
  if (!userDivisions || userDivisions.length === 0) return true;
  if (!divisionId) return true;
  return userDivisions.includes(divisionId);
}

// ============================================================
// Import templates & Go-live import (17.6, 17.7, T86)
// ============================================================
mastersRouter.get('/import/templates', (_req, res) => {
  res.json({
    items: IMPORT_TEMPLATES.map((t) => ({
      level: t.level,
      id: t.id,
      title: t.title,
      filename: t.filename,
      sheets: t.sheets.map((s) => s.name),
    })),
  });
});

mastersRouter.get('/import/templates/:id/download', async (req, res, next) => {
  try {
    const out = await generateBlankTemplateBuffer(req.params.id);
    if (!out) {
      res.status(404).json({ error: { code: 'not_found', message: 'Template not found.' } });
      return;
    }
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.send(out.buffer);
  } catch (err) {
    next(err);
  }
});

mastersRouter.post(
  '/import/go-live',
  requireCapability('masters_plant', 'edit'),
  upload.single('file'),
  async (req, res, next) => {
    try {
      const file = req.file;
      if (!file) {
        res.status(422).json({ error: { code: 'missing_file', message: 'Choose an .xlsx or .csv file to upload.' } });
        return;
      }
      const lower = file.originalname.toLowerCase();
      if (!lower.endsWith('.xlsx') && !lower.endsWith('.csv') && !lower.endsWith('.xlsm')) {
        res.status(422).json({ error: { code: 'invalid_file', message: 'Only .xlsx and .csv files up to 5 MB are allowed.' } });
        return;
      }
      const dryRun = String(req.body?.dry_run ?? req.query.dry_run ?? 'true') === 'true';
      const result = await processGoLiveImport({
        buffer: file.buffer,
        filename: file.originalname,
        userId: req.user!.id,
        dryRun,
      });
      res.status(result.ok ? 200 : 422).json(result);
    } catch (err) {
      next(err);
    }
  },
);

// ============================================================
// Divisions
// ============================================================
mastersRouter.get('/divisions', requireCapability('masters_commercial', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT id, code, name, is_active, created_at, updated_at
         FROM divisions
        WHERE ($1::boolean OR is_active = true)
        ORDER BY code ASC`,
      [showInactive],
    );
    const filtered = r.rows.filter((d) => hasDivisionAccess(req.user!.division_scope, d.id));
    res.json({ items: filtered });
  } catch (err) {
    next(err);
  }
});

mastersRouter.post('/divisions', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({ code: z.string().trim().min(1).max(20), name: z.string().trim().min(1).max(120) }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Code and name are required.' } }); return; }
    const code = formatCodeUpper(parsed.data.code);
    const created = await withTransaction(async (client) => {
      const r = await client.query(
        `INSERT INTO divisions (code, name, created_by, updated_by) VALUES ($1, $2, $3, $3) RETURNING *`,
        [code, parsed.data.name, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'division', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.status(201).json({ item: created });
  } catch (err) { next(err); }
});

mastersRouter.patch('/divisions/:id', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({ name: z.string().trim().min(1).max(120) }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Name is required.' } }); return; }
    const prev = (await query(`SELECT * FROM divisions WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Division not found.' } }); return; }
    const updated = await withTransaction(async (client) => {
      const r = await client.query(
        `UPDATE divisions SET name = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`,
        [req.params.id, parsed.data.name, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'division', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.json({ item: updated });
  } catch (err) { next(err); }
});

mastersRouter.post('/divisions/:id/toggle-active', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    const updated = await withTransaction(async (client) => {
      const r = await client.query(
        `UPDATE divisions SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`,
        [req.params.id, nextActive, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'division', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.json({ item: updated });
  } catch (err) { next(err); }
});

// ============================================================
// Departments (27.1)
// ============================================================
mastersRouter.get('/departments', requireCapability('masters_templates', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT d.id, d.code, d.name, d.division_id, dv.name AS division_name,
              d.supervisor_employee_id, e.name AS supervisor_name, d.is_active,
              (SELECT COUNT(*)::int FROM machines m WHERE m.department_id = d.id AND m.is_active = true) AS machine_count,
              (SELECT COUNT(*)::int FROM employees em WHERE em.department_id = d.id AND em.is_active = true) AS employee_count
         FROM departments d
         LEFT JOIN divisions dv ON dv.id = d.division_id
         LEFT JOIN employees e ON e.id = d.supervisor_employee_id
        WHERE ($1::boolean OR d.is_active = true)
        ORDER BY d.code ASC`,
      [showInactive],
    );
    res.json({ items: r.rows.filter((d) => hasDivisionAccess(req.user!.division_scope, d.division_id)) });
  } catch (err) { next(err); }
});

mastersRouter.post('/departments', requireCapability('masters_templates', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      code: z.string().trim().min(1).max(20),
      name: z.string().trim().min(1).max(120),
      division_id: z.string().uuid().nullable().optional(),
      supervisor_employee_id: z.string().uuid().nullable().optional(),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Code and name are required.' } }); return; }
    const d = parsed.data;
    if (d.supervisor_employee_id) {
      const sup = await query(`SELECT is_supervisor FROM employees WHERE id = $1 AND is_active = true`, [d.supervisor_employee_id]);
      if (!sup.rows[0]?.is_supervisor) {
        res.status(422).json({ error: { code: 'invalid_supervisor', message: 'Supervisor must be an employee marked as Supervisor.' } });
        return;
      }
    }
    const created = await withTransaction(async (client) => {
      const r = await client.query(
        `INSERT INTO departments (code, name, division_id, supervisor_employee_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING *`,
        [formatCodeUpper(d.code), d.name, d.division_id ?? null, d.supervisor_employee_id ?? null, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'department', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.status(201).json({ item: created });
  } catch (err) { next(err); }
});

mastersRouter.patch('/departments/:id', requireCapability('masters_templates', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      name: z.string().trim().min(1).max(120).optional(),
      division_id: z.string().uuid().nullable().optional(),
      supervisor_employee_id: z.string().uuid().nullable().optional(),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Invalid department data.' } }); return; }
    const prev = (await query(`SELECT * FROM departments WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Department not found.' } }); return; }
    const updated = await withTransaction(async (client) => {
      const r = await client.query(
        `UPDATE departments
            SET name = $2, division_id = $3, supervisor_employee_id = $4, updated_at = now(), updated_by = $5
          WHERE id = $1 RETURNING *`,
        [
          req.params.id,
          parsed.data.name ?? prev.name,
          parsed.data.division_id !== undefined ? parsed.data.division_id : prev.division_id,
          parsed.data.supervisor_employee_id !== undefined ? parsed.data.supervisor_employee_id : prev.supervisor_employee_id,
          req.user!.id,
        ],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'department', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.json({ item: updated });
  } catch (err) { next(err); }
});

mastersRouter.post('/departments/:id/toggle-active', requireCapability('masters_templates', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    if (!nextActive) {
      const mCnt = await query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM machines WHERE department_id = $1 AND is_active = true`, [req.params.id]);
      if (Number(mCnt.rows[0]?.cnt || '0') > 0) {
        res.status(422).json({ error: { code: 'in_use', message: `Used by ${mCnt.rows[0].cnt} active machine(s). Reassign them first.` } });
        return;
      }
    }
    const r = await query(`UPDATE departments SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    await writeAuditLog({ userId: req.user!.id, entity: 'department', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

// ============================================================
// Customers (4.1)
// ============================================================
mastersRouter.get('/customers', requireCapability('masters_commercial', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT c.id, c.code, c.name, c.city, c.priority_class, c.payment_terms_days, c.is_active,
              (SELECT COUNT(*)::int FROM orders o WHERE o.customer_id = c.id AND o.is_active = true AND o.status NOT IN ('Closed', 'Cancelled')) AS open_orders
         FROM customers c
        WHERE ($1::boolean OR c.is_active = true)
        ORDER BY c.code ASC`,
      [showInactive],
    );
    res.json({ items: r.rows });
  } catch (err) { next(err); }
});

mastersRouter.post('/customers', requireCapability('masters_commercial', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      code: z.string().trim().regex(/^[A-Za-z0-9-]{1,20}$/, 'Use up to 20 letters, digits, or hyphens.'),
      name: z.string().trim().min(1).max(120),
      city: z.string().trim().max(60).optional().nullable(),
      priority_class: z.enum(PRIORITY_CLASSES).default('B'),
      payment_terms_days: z.coerce.number().int().min(0).max(365).default(30),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid customer.' } }); return; }
    const d = parsed.data;
    const created = await withTransaction(async (client) => {
      const r = await client.query(
        `INSERT INTO customers (code, name, city, priority_class, payment_terms_days, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $6) RETURNING *`,
        [formatCodeUpper(d.code), d.name, d.city || null, d.priority_class, d.payment_terms_days, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'customer', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.status(201).json({ item: created });
  } catch (err) { next(err); }
});

mastersRouter.patch('/customers/:id', requireCapability('masters_commercial', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      name: z.string().trim().min(1).max(120).optional(),
      city: z.string().trim().max(60).optional().nullable(),
      priority_class: z.enum(PRIORITY_CLASSES).optional(),
      payment_terms_days: z.coerce.number().int().min(0).max(365).optional(),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid customer.' } }); return; }
    const prev = (await query(`SELECT * FROM customers WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Customer not found.' } }); return; }
    const d = parsed.data;
    const updated = await withTransaction(async (client) => {
      const r = await client.query(
        `UPDATE customers
            SET name = $2, city = $3, priority_class = $4, payment_terms_days = $5, updated_at = now(), updated_by = $6
          WHERE id = $1 RETURNING *`,
        [req.params.id, d.name ?? prev.name, d.city !== undefined ? d.city : prev.city, d.priority_class ?? prev.priority_class, d.payment_terms_days ?? prev.payment_terms_days, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'customer', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.json({ item: updated });
  } catch (err) { next(err); }
});

mastersRouter.post('/customers/:id/toggle-active', requireCapability('masters_commercial', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    if (!nextActive) {
      const open = await query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM orders WHERE customer_id = $1 AND is_active = true AND status NOT IN ('Closed', 'Cancelled')`,
        [req.params.id],
      );
      const n = Number(open.rows[0]?.cnt || '0');
      if (n > 0) {
        res.status(422).json({ error: { code: 'in_use', message: `Used by ${n} open orders. Close or cancel them first.` } });
        return;
      }
    }
    const r = await query(`UPDATE customers SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    await writeAuditLog({ userId: req.user!.id, entity: 'customer', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

// ============================================================
// Items (4.2)
// ============================================================
mastersRouter.get('/items', requireCapability('masters_commercial', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT i.id, i.code, i.name, i.item_type, i.division_id, d.name AS division_name,
              i.product_family, i.uom, i.std_cost_paise, i.lead_time_buffer_min, i.min_batch_qty, i.is_active,
              EXISTS (SELECT 1 FROM routing_steps rs WHERE rs.owner_type = 'Item' AND rs.owner_id = i.id AND rs.is_active = true) AS has_routing,
              EXISTS (SELECT 1 FROM bom_lines bl WHERE bl.owner_type = 'Item' AND bl.owner_id = i.id AND bl.is_active = true) AS has_bom,
              (SELECT COUNT(*)::int FROM routing_steps rs WHERE rs.owner_type = 'Item' AND rs.owner_id = i.id AND rs.is_active = true) AS routing_step_count,
              (SELECT ROUND(COALESCE(SUM(rs.setup_min + rs.run_min_per_unit), 0) / 60.0, 2)::float8 FROM routing_steps rs WHERE rs.owner_type = 'Item' AND rs.owner_id = i.id AND rs.is_active = true) AS routing_est_hours,
              (SELECT COUNT(*)::int FROM bom_lines bl WHERE bl.owner_type = 'Item' AND bl.owner_id = i.id AND bl.is_active = true) AS bom_line_count
         FROM items i
         LEFT JOIN divisions d ON d.id = i.division_id
        WHERE ($1::boolean OR i.is_active = true)
        ORDER BY i.code ASC`,
      [showInactive],
    );
    res.json({ items: r.rows.filter((i) => hasDivisionAccess(req.user!.division_scope, i.division_id)) });
  } catch (err) { next(err); }
});

mastersRouter.post('/items', requireCapability('masters_commercial', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      code: z.string().trim().min(1).max(30),
      name: z.string().trim().min(1).max(150),
      item_type: z.enum(ITEM_TYPES),
      division_id: z.string().uuid().nullable().optional(),
      product_family: z.string().trim().max(60).nullable().optional(),
      uom: z.enum(UOMS),
      std_cost_paise: z.coerce.number().int().min(0).default(0),
      lead_time_buffer_min: z.coerce.number().int().min(0).default(0),
      min_batch_qty: z.coerce.number().positive().nullable().optional(),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid item.' } }); return; }
    const d = parsed.data;
    if ((d.item_type === 'FG' || d.item_type === 'SFG') && !d.division_id) {
      res.status(422).json({ error: { code: 'division_required', message: 'Division is required for FG and SFG items.' } });
      return;
    }
    const created = await withTransaction(async (client) => {
      const r = await client.query(
        `INSERT INTO items (code, name, item_type, division_id, product_family, uom, std_cost_paise, lead_time_buffer_min, min_batch_qty, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10) RETURNING *`,
        [formatCodeUpper(d.code), d.name, d.item_type, d.division_id ?? null, d.product_family || null, d.uom, d.std_cost_paise, d.lead_time_buffer_min, d.min_batch_qty ?? null, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'item', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.status(201).json({ item: created });
  } catch (err) { next(err); }
});

mastersRouter.patch('/items/:id', requireCapability('masters_commercial', 'edit'), async (req, res, next) => {
  try {
    const prev = (await query(`SELECT * FROM items WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Item not found.' } }); return; }
    const d = req.body;
    const updated = await withTransaction(async (client) => {
      const r = await client.query(
        `UPDATE items
            SET name = $2, division_id = $3, product_family = $4, uom = $5,
                std_cost_paise = $6, lead_time_buffer_min = $7, min_batch_qty = $8,
                updated_at = now(), updated_by = $9
          WHERE id = $1 RETURNING *`,
        [
          req.params.id,
          d.name ?? prev.name,
          d.division_id !== undefined ? d.division_id : prev.division_id,
          d.product_family !== undefined ? d.product_family : prev.product_family,
          d.uom ?? prev.uom,
          d.std_cost_paise !== undefined ? Number(d.std_cost_paise) : prev.std_cost_paise,
          d.lead_time_buffer_min !== undefined ? Number(d.lead_time_buffer_min) : prev.lead_time_buffer_min,
          d.min_batch_qty !== undefined ? d.min_batch_qty : prev.min_batch_qty,
          req.user!.id,
        ],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'item', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.json({ item: updated });
  } catch (err) { next(err); }
});

mastersRouter.post('/items/:id/toggle-active', requireCapability('masters_commercial', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    if (!nextActive) {
      const open = await query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
           FROM order_lines ol JOIN orders o ON o.id = ol.order_id
          WHERE ol.item_id = $1 AND ol.is_active = true AND o.is_active = true AND o.status NOT IN ('Closed', 'Cancelled')`,
        [req.params.id],
      );
      const n = Number(open.rows[0]?.cnt || '0');
      if (n > 0) {
        res.status(422).json({ error: { code: 'in_use', message: `Used by ${n} open orders. Close or cancel them first.` } });
        return;
      }
    }
    const r = await query(`UPDATE items SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    await writeAuditLog({ userId: req.user!.id, entity: 'item', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

// ============================================================
// Machine groups & Machines (4.5)
// ============================================================
mastersRouter.get('/machine-groups', requireCapability('masters_plant', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT mg.id, mg.code, mg.name, mg.division_id, d.name AS division_name, mg.setup_by_family, mg.is_active,
              (SELECT COUNT(*)::int FROM machines m WHERE m.machine_group_id = mg.id AND m.is_active = true AND m.status = 'Available') AS available_machines
         FROM machine_groups mg
         LEFT JOIN divisions d ON d.id = mg.division_id
        WHERE ($1::boolean OR mg.is_active = true)
        ORDER BY mg.code ASC`,
      [showInactive],
    );
    res.json({ items: r.rows.filter((g) => hasDivisionAccess(req.user!.division_scope, g.division_id)) });
  } catch (err) { next(err); }
});

mastersRouter.post('/machine-groups', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      code: z.string().trim().min(1).max(20),
      name: z.string().trim().min(1).max(120),
      division_id: z.string().uuid().nullable().optional(),
      setup_by_family: z.boolean().default(false),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Code and name are required.' } }); return; }
    const d = parsed.data;
    const created = await withTransaction(async (client) => {
      const r = await client.query(
        `INSERT INTO machine_groups (code, name, division_id, setup_by_family, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $5) RETURNING *`,
        [formatCodeUpper(d.code), d.name, d.division_id ?? null, d.setup_by_family, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'machine_group', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.status(201).json({ item: created });
  } catch (err) { next(err); }
});

mastersRouter.patch('/machine-groups/:id', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const prev = (await query(`SELECT * FROM machine_groups WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Machine group not found.' } }); return; }
    const d = req.body;
    const r = await query(
      `UPDATE machine_groups SET name = $2, division_id = $3, setup_by_family = $4, updated_at = now(), updated_by = $5 WHERE id = $1 RETURNING *`,
      [req.params.id, d.name ?? prev.name, d.division_id !== undefined ? d.division_id : prev.division_id, d.setup_by_family !== undefined ? Boolean(d.setup_by_family) : prev.setup_by_family, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'machine_group', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/machine-groups/:id/toggle-active', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    if (!nextActive) {
      const m = await query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM machines WHERE machine_group_id = $1 AND is_active = true AND status = 'Available'`, [req.params.id]);
      if (Number(m.rows[0]?.cnt || '0') > 0) {
        res.status(422).json({ error: { code: 'in_use', message: 'Machine group contains Available machines. Retire or move them first.' } });
        return;
      }
    }
    const r = await query(`UPDATE machine_groups SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    await writeAuditLog({ userId: req.user!.id, entity: 'machine_group', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.get('/machines', requireCapability('masters_plant', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT m.id, m.code, m.name, m.machine_group_id, mg.name AS group_name, mg.division_id,
              m.department_id, dp.name AS department_name, m.calendar_id, sc.name AS calendar_name,
              m.speed_factor, m.oee_pct, m.info_skill_id, sk.code AS info_skill_code,
              m.hourly_cost_paise, m.status, m.location, m.is_active
         FROM machines m
         JOIN machine_groups mg ON mg.id = m.machine_group_id
         JOIN departments dp ON dp.id = m.department_id
         JOIN shift_calendars sc ON sc.id = m.calendar_id
         LEFT JOIN skills sk ON sk.id = m.info_skill_id
        WHERE ($1::boolean OR m.is_active = true)
        ORDER BY m.code ASC`,
      [showInactive],
    );
    res.json({ items: r.rows.filter((m) => hasDivisionAccess(req.user!.division_scope, m.division_id)) });
  } catch (err) { next(err); }
});

mastersRouter.post('/machines', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      code: z.string().trim().min(1).max(20),
      name: z.string().trim().min(1).max(80),
      machine_group_id: z.string().uuid(),
      department_id: z.string().uuid(),
      calendar_id: z.string().uuid(),
      speed_factor: z.coerce.number().positive().default(1),
      oee_pct: z.coerce.number().gt(0).max(100).default(100),
      info_skill_id: z.string().uuid().nullable().optional(),
      hourly_cost_paise: z.coerce.number().int().min(0).default(0),
      status: z.enum(MACHINE_STATUSES).default('Available'),
      location: z.string().trim().max(60).nullable().optional(),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid machine.' } }); return; }
    const d = parsed.data;
    const created = await withTransaction(async (client) => {
      const r = await client.query(
        `INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, speed_factor, oee_pct, info_skill_id, hourly_cost_paise, status, location, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12) RETURNING *`,
        [formatCodeUpper(d.code), d.name, d.machine_group_id, d.department_id, d.calendar_id, d.speed_factor, d.oee_pct, d.info_skill_id ?? null, d.hourly_cost_paise, d.status, d.location || null, req.user!.id],
      );
      await writeAuditLog({ userId: req.user!.id, entity: 'machine', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.status(201).json({ item: created });
  } catch (err) { next(err); }
});

mastersRouter.patch('/machines/:id', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const prev = (await query(`SELECT * FROM machines WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Machine not found.' } }); return; }
    const d = req.body;
    const oee = d.oee_pct !== undefined ? Number(d.oee_pct) : Number(prev.oee_pct);
    const speed = d.speed_factor !== undefined ? Number(d.speed_factor) : Number(prev.speed_factor);
    if (!(oee > 0 && oee <= 100)) { res.status(422).json({ error: { code: 'validation_error', message: 'OEE must be above 0 and at most 100.' } }); return; }
    if (!(speed > 0)) { res.status(422).json({ error: { code: 'validation_error', message: 'Speed factor must be above 0.' } }); return; }
    const r = await query(
      `UPDATE machines
          SET name = $2, machine_group_id = $3, department_id = $4, calendar_id = $5,
              speed_factor = $6, oee_pct = $7, info_skill_id = $8, hourly_cost_paise = $9,
              status = $10, location = $11, updated_at = now(), updated_by = $12
        WHERE id = $1 RETURNING *`,
      [
        req.params.id, d.name ?? prev.name, d.machine_group_id ?? prev.machine_group_id,
        d.department_id ?? prev.department_id, d.calendar_id ?? prev.calendar_id,
        speed, oee, d.info_skill_id !== undefined ? d.info_skill_id : prev.info_skill_id,
        d.hourly_cost_paise !== undefined ? Number(d.hourly_cost_paise) : prev.hourly_cost_paise,
        d.status ?? prev.status, d.location !== undefined ? d.location : prev.location, req.user!.id,
      ],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'machine', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/machines/:id/toggle-active', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    if (!nextActive) {
      const ops = await query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt
           FROM operation_schedules os JOIN operations o ON o.id = os.operation_id
          WHERE os.machine_id = $1 AND os.is_active = true AND o.status IN ('Scheduled', 'Ready', 'Running', 'Paused')`,
        [req.params.id],
      );
      const n = Number(ops.rows[0]?.cnt || '0');
      if (n > 0) {
        res.status(422).json({ error: { code: 'in_use', message: `${n} operations are scheduled on this machine. Move them first.` } });
        return;
      }
    }
    const r = await query(`UPDATE machines SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    await writeAuditLog({ userId: req.user!.id, entity: 'machine', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

// Committed load (4.5)
mastersRouter.get('/committed-loads', requireCapability('masters_plant', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT cl.id, cl.machine_group_id, mg.code AS group_code, mg.name AS group_name,
              cl.from_date, cl.to_date, cl.hours, cl.note, cl.is_active
         FROM committed_loads cl
         JOIN machine_groups mg ON mg.id = cl.machine_group_id
        WHERE ($1::boolean OR cl.is_active = true)
        ORDER BY cl.from_date ASC`,
      [showInactive],
    );
    res.json({ items: r.rows });
  } catch (err) { next(err); }
});

mastersRouter.post('/committed-loads', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      machine_group_id: z.string().uuid(),
      from_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      to_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      hours: z.coerce.number().positive(),
      note: z.string().max(200).optional().nullable(),
    }).safeParse(req.body);
    if (!parsed.success || parsed.data.to_date < parsed.data.from_date) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Provide valid dates and hours > 0.' } });
      return;
    }
    const d = parsed.data;
    const r = await query(
      `INSERT INTO committed_loads (machine_group_id, from_date, to_date, hours, note, created_by, updated_by)
       VALUES ($1, $2::date, $3::date, $4, $5, $6, $6) RETURNING *`,
      [d.machine_group_id, d.from_date, d.to_date, d.hours, d.note || null, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'committed_load', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] });
    res.status(201).json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.patch('/committed-loads/:id', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const prev = (await query(`SELECT * FROM committed_loads WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Committed load not found.' } }); return; }
    const d = req.body;
    const fromDate = d.from_date ?? String(prev.from_date).slice(0, 10);
    const toDate = d.to_date ?? String(prev.to_date).slice(0, 10);
    const hours = d.hours !== undefined ? Number(d.hours) : Number(prev.hours);
    if (!Number.isFinite(hours) || hours <= 0 || toDate < fromDate) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Provide valid dates and hours > 0.' } });
      return;
    }
    const r = await query(
      `UPDATE committed_loads SET from_date = $2::date, to_date = $3::date, hours = $4, note = $5, updated_at = now(), updated_by = $6 WHERE id = $1 RETURNING *`,
      [req.params.id, fromDate, toDate, hours, d.note !== undefined ? d.note : prev.note, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'committed_load', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/committed-loads/:id/toggle-active', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    const r = await query(`UPDATE committed_loads SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    if (!r.rows[0]) { res.status(404).json({ error: { code: 'not_found', message: 'Committed load not found.' } }); return; }
    await writeAuditLog({ userId: req.user!.id, entity: 'committed_load', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

// Machine downtime (4.5)
mastersRouter.get('/downtime', requireCapability('masters_plant', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT d.id, d.machine_id, m.code AS machine_code, m.name AS machine_name,
              d.start_at, d.end_at, d.reason, d.note, d.is_active
         FROM machine_downtime d
         JOIN machines m ON m.id = d.machine_id
        WHERE ($1::boolean OR d.is_active = true)
        ORDER BY d.start_at DESC`,
      [showInactive],
    );
    res.json({ items: r.rows });
  } catch (err) { next(err); }
});

mastersRouter.post('/downtime', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      machine_id: z.string().uuid(),
      start_at: z.string().min(1),
      end_at: z.string().min(1),
      reason: z.enum(DOWNTIME_REASONS),
      note: z.string().max(200).optional().nullable(),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Invalid downtime entry.' } }); return; }
    const d = parsed.data;
    const r = await query(
      `INSERT INTO machine_downtime (machine_id, start_at, end_at, reason, note, created_by, updated_by)
       VALUES ($1, $2::timestamptz, $3::timestamptz, $4, $5, $6, $6) RETURNING *`,
      [d.machine_id, d.start_at, d.end_at, d.reason, d.note || null, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'downtime', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] });
    res.status(201).json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.patch('/downtime/:id', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    const prev = (await query(`SELECT * FROM machine_downtime WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Downtime entry not found.' } }); return; }
    const d = req.body;
    const reason = d.reason ?? prev.reason;
    if (!(DOWNTIME_REASONS as readonly string[]).includes(reason)) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid downtime reason.' } });
      return;
    }
    const r = await query(
      `UPDATE machine_downtime SET start_at = $2::timestamptz, end_at = $3::timestamptz, reason = $4, note = $5, updated_at = now(), updated_by = $6 WHERE id = $1 RETURNING *`,
      [req.params.id, d.start_at ?? prev.start_at, d.end_at ?? prev.end_at, reason, d.note !== undefined ? d.note : prev.note, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'downtime', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/downtime/:id/toggle-active', requireCapability('machine_view', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    const r = await query(`UPDATE machine_downtime SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    if (!r.rows[0]) { res.status(404).json({ error: { code: 'not_found', message: 'Downtime entry not found.' } }); return; }
    await writeAuditLog({ userId: req.user!.id, entity: 'downtime', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

// ============================================================
// Shift Calendars, Breaks (T65/T66), Holidays & Calendar Exceptions (4.6, 14.3, 26.7)
// ============================================================
mastersRouter.get('/calendars', requireCapability('masters_plant', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const cals = await query(
      `SELECT id, code, name, is_active FROM shift_calendars WHERE ($1::boolean OR is_active = true) ORDER BY code ASC`,
      [showInactive],
    );
    const shifts = await query(
      `SELECT s.id, s.calendar_id, s.shift_code, s.weekday, s.start_time, s.end_time,
              COALESCE(json_agg(json_build_object('id', b.id, 'break_start', b.break_start, 'break_end', b.break_end, 'paid', b.paid)
                ORDER BY b.break_start) FILTER (WHERE b.id IS NOT NULL), '[]'::json) AS breaks
         FROM shifts s
         LEFT JOIN shift_breaks b ON b.shift_id = s.id AND b.is_active = true
        WHERE s.is_active = true
        GROUP BY s.id
        ORDER BY s.weekday, s.start_time`,
    );
    const hols = await query(
      `SELECT id, calendar_id, holiday_date, name FROM holidays WHERE is_active = true ORDER BY holiday_date ASC`,
    );

    const items = cals.rows.map((c) => {
      const myShifts = shifts.rows.filter((s) => s.calendar_id === c.id);
      const myHols = hols.rows.filter((h) => h.calendar_id === c.id);
      return { ...c, shifts: myShifts, holidays: myHols };
    });
    res.json({ items });
  } catch (err) { next(err); }
});

mastersRouter.post('/calendars', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      code: z.string().trim().min(1).max(20),
      name: z.string().trim().min(1).max(120),
      shifts: z.array(z.object({
        shift_code: z.string().trim().min(1).max(5),
        weekday: z.number().int().min(0).max(6),
        start_time: z.string().min(4),
        end_time: z.string().min(4),
        breaks: z.array(z.object({
          break_start: z.string().min(4),
          break_end: z.string().min(4),
          paid: z.boolean().optional().default(false),
        })).max(3).default([]),
      })).default([]),
      holidays: z.array(z.object({
        holiday_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
        name: z.string().trim().min(1).max(120),
      })).default([]),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid calendar.' } });
      return;
    }
    const d = parsed.data;
    // Validate shift breaks (T66 exact messages)
    for (const s of d.shifts) {
      const errs = validateShiftBreaks(
        parseTimeToMinutes(s.start_time),
        parseTimeToMinutes(s.end_time),
        s.breaks.map((b) => ({
          startMin: parseTimeToMinutes(b.break_start),
          endMin: parseTimeToMinutes(b.break_end),
          paid: b.paid,
        })),
      );
      if (errs.length > 0) {
        res.status(422).json({ error: { code: 'break_invalid', message: errs[0] } });
        return;
      }
    }

    const created = await withTransaction(async (client) => {
      const cRes = await client.query(
        `INSERT INTO shift_calendars (code, name, created_by, updated_by) VALUES ($1, $2, $3, $3) RETURNING *`,
        [formatCodeUpper(d.code), d.name, req.user!.id],
      );
      const calId = cRes.rows[0].id;
      for (const s of d.shifts) {
        const sRes = await client.query(
          `INSERT INTO shifts (calendar_id, shift_code, weekday, start_time, end_time, created_by, updated_by)
           VALUES ($1, $2, $3, $4::time, $5::time, $6, $6) RETURNING id`,
          [calId, formatCodeUpper(s.shift_code), s.weekday, s.start_time, s.end_time, req.user!.id],
        );
        for (const b of s.breaks) {
          await client.query(
            `INSERT INTO shift_breaks (shift_id, break_start, break_end, paid, created_by, updated_by)
             VALUES ($1, $2::time, $3::time, $4, $5, $5)`,
            [sRes.rows[0].id, b.break_start, b.break_end, Boolean(b.paid), req.user!.id],
          );
        }
      }
      for (const h of d.holidays) {
        await client.query(
          `INSERT INTO holidays (calendar_id, holiday_date, name, created_by, updated_by) VALUES ($1, $2::date, $3, $4, $4)`,
          [calId, h.holiday_date, h.name, req.user!.id],
        );
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'calendar', entityId: calId, action: 'Create', after: { code: cRes.rows[0].code, name: d.name, shifts: d.shifts.length, holidays: d.holidays.length } }, client);
      return cRes.rows[0];
    });
    res.status(201).json({ item: created });
  } catch (err) { next(err); }
});

mastersRouter.put('/calendars/:id', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const calId = String(req.params.id);
    const prev = (await query(`SELECT * FROM shift_calendars WHERE id = $1`, [calId])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Calendar not found.' } }); return; }
    const d = req.body as {
      name?: string;
      shifts?: { shift_code: string; weekday: number; start_time: string; end_time: string; breaks?: { break_start: string; break_end: string; paid?: boolean }[] }[];
      holidays?: { holiday_date: string; name: string }[];
    };
    for (const s of d.shifts || []) {
      const errs = validateShiftBreaks(
        parseTimeToMinutes(s.start_time),
        parseTimeToMinutes(s.end_time),
        (s.breaks || []).map((b) => ({
          startMin: parseTimeToMinutes(b.break_start),
          endMin: parseTimeToMinutes(b.break_end),
          paid: b.paid,
        })),
      );
      if (errs.length > 0) {
        res.status(422).json({ error: { code: 'break_invalid', message: errs[0] } });
        return;
      }
    }

    await withTransaction(async (client) => {
      if (d.name) {
        await client.query(`UPDATE shift_calendars SET name = $2, updated_at = now(), updated_by = $3 WHERE id = $1`, [calId, d.name, req.user!.id]);
      }
      if (d.shifts) {
        await client.query(`UPDATE shifts SET is_active = false, updated_at = now(), updated_by = $2 WHERE calendar_id = $1 AND is_active = true`, [calId, req.user!.id]);
        for (const s of d.shifts) {
          const sRes = await client.query(
            `INSERT INTO shifts (calendar_id, shift_code, weekday, start_time, end_time, created_by, updated_by)
             VALUES ($1, $2, $3, $4::time, $5::time, $6, $6) RETURNING id`,
            [calId, formatCodeUpper(s.shift_code), s.weekday, s.start_time, s.end_time, req.user!.id],
          );
          for (const b of s.breaks || []) {
            await client.query(
              `INSERT INTO shift_breaks (shift_id, break_start, break_end, paid, created_by, updated_by)
               VALUES ($1, $2::time, $3::time, $4, $5, $5)`,
              [sRes.rows[0].id, b.break_start, b.break_end, Boolean(b.paid), req.user!.id],
            );
          }
        }
      }
      if (d.holidays) {
        await client.query(`UPDATE holidays SET is_active = false, updated_at = now(), updated_by = $2 WHERE calendar_id = $1 AND is_active = true`, [calId, req.user!.id]);
        for (const h of d.holidays) {
          await client.query(
            `INSERT INTO holidays (calendar_id, holiday_date, name, created_by, updated_by)
             VALUES ($1, $2::date, $3, $4, $4)
             ON CONFLICT (calendar_id, holiday_date) WHERE is_active = true DO UPDATE SET name = EXCLUDED.name`,
            [calId, h.holiday_date, h.name, req.user!.id],
          );
        }
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'calendar', entityId: calId, action: 'Update', before: prev, after: { name: d.name ?? prev.name, shifts: d.shifts?.length, holidays: d.holidays?.length } }, client);
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

mastersRouter.post('/calendars/:id/toggle-active', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    if (!nextActive) {
      const mCnt = await query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM machines WHERE calendar_id = $1 AND is_active = true`, [req.params.id]);
      const eCnt = await query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM employees WHERE calendar_id = $1 AND is_active = true`, [req.params.id]);
      const total = Number(mCnt.rows[0]?.cnt || '0') + Number(eCnt.rows[0]?.cnt || '0');
      if (total > 0) {
        res.status(422).json({ error: { code: 'in_use', message: `Calendar is used by ${total} machine(s) or employee(s). Reassign them first.` } });
        return;
      }
    }
    const r = await query(`UPDATE shift_calendars SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    await writeAuditLog({ userId: req.user!.id, entity: 'calendar', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

// Calendar Exceptions (26.7)
const calExceptionSchema = z.object({
  machine_id: z.string().uuid().nullable().optional(),
  machine_group_id: z.string().uuid().nullable().optional(),
  exception_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  start_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  end_time: z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/),
  exception_type: z.enum(['Extra time', 'Closed']),
  reason: z.string().trim().min(1).max(100),
});

mastersRouter.get('/calendar-exceptions', requireCapability('masters_plant', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT ce.id, ce.machine_id, m.code AS machine_code, m.name AS machine_name,
              ce.machine_group_id, mg.code AS machine_group_code, mg.name AS machine_group_name,
              ce.exception_date, ce.start_time, ce.end_time, ce.exception_type, ce.reason, ce.is_active
         FROM calendar_exceptions ce
         LEFT JOIN machines m ON m.id = ce.machine_id
         LEFT JOIN machine_groups mg ON mg.id = ce.machine_group_id
        WHERE ($1::boolean OR ce.is_active = true)
        ORDER BY ce.exception_date DESC, ce.start_time ASC`,
      [showInactive],
    );
    res.json({ items: r.rows });
  } catch (err) { next(err); }
});

mastersRouter.post('/calendar-exceptions', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = calExceptionSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid calendar exception.' } });
      return;
    }
    const d = parsed.data;
    const hasMachine = Boolean(d.machine_id);
    const hasGroup = Boolean(d.machine_group_id);
    if (hasMachine === hasGroup) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Select either a machine or a machine group (not both).' } });
      return;
    }
    if (parseTimeToMinutes(d.end_time.slice(0, 5)) <= parseTimeToMinutes(d.start_time.slice(0, 5))) {
      res.status(422).json({ error: { code: 'validation_error', message: 'End time must be after start time.' } });
      return;
    }
    const r = await query(
      `INSERT INTO calendar_exceptions (machine_id, machine_group_id, exception_date, start_time, end_time, exception_type, reason, created_by, updated_by)
       VALUES ($1, $2, $3::date, $4::time, $5::time, $6, $7, $8, $8) RETURNING *`,
      [d.machine_id || null, d.machine_group_id || null, d.exception_date, d.start_time, d.end_time, d.exception_type, d.reason, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'calendar_exception', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] });
    res.status(201).json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.patch('/calendar-exceptions/:id', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const prev = (await query(`SELECT * FROM calendar_exceptions WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Calendar exception not found.' } }); return; }
    const merged = {
      machine_id: req.body?.machine_id !== undefined ? (req.body.machine_id || null) : prev.machine_id,
      machine_group_id: req.body?.machine_group_id !== undefined ? (req.body.machine_group_id || null) : prev.machine_group_id,
      exception_date: req.body?.exception_date ?? String(prev.exception_date).slice(0, 10),
      start_time: req.body?.start_time ?? String(prev.start_time).slice(0, 5),
      end_time: req.body?.end_time ?? String(prev.end_time).slice(0, 5),
      exception_type: req.body?.exception_type ?? prev.exception_type,
      reason: req.body?.reason ?? prev.reason,
    };
    const parsed = calExceptionSchema.safeParse(merged);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid calendar exception.' } });
      return;
    }
    const d = parsed.data;
    if (Boolean(d.machine_id) === Boolean(d.machine_group_id)) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Select either a machine or a machine group (not both).' } });
      return;
    }
    if (parseTimeToMinutes(d.end_time.slice(0, 5)) <= parseTimeToMinutes(d.start_time.slice(0, 5))) {
      res.status(422).json({ error: { code: 'validation_error', message: 'End time must be after start time.' } });
      return;
    }
    const r = await query(
      `UPDATE calendar_exceptions
          SET machine_id = $2, machine_group_id = $3, exception_date = $4::date,
              start_time = $5::time, end_time = $6::time, exception_type = $7, reason = $8,
              updated_at = now(), updated_by = $9
        WHERE id = $1 RETURNING *`,
      [req.params.id, d.machine_id || null, d.machine_group_id || null, d.exception_date, d.start_time, d.end_time, d.exception_type, d.reason, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'calendar_exception', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/calendar-exceptions/:id/toggle-active', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    const r = await query(`UPDATE calendar_exceptions SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    if (!r.rows[0]) { res.status(404).json({ error: { code: 'not_found', message: 'Calendar exception not found.' } }); return; }
    await writeAuditLog({ userId: req.user!.id, entity: 'calendar_exception', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

// ============================================================
// Skills, Pools & Employees (4.7)
// ============================================================
mastersRouter.get('/skills', requireCapability('masters_plant', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT id, code, name, is_active FROM skills WHERE ($1::boolean OR is_active = true) ORDER BY code ASC`,
      [showInactive],
    );
    res.json({ items: r.rows });
  } catch (err) { next(err); }
});

mastersRouter.post('/skills', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({ code: z.string().trim().min(1).max(20), name: z.string().trim().min(1).max(120) }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Code and name are required.' } }); return; }
    const r = await query(
      `INSERT INTO skills (code, name, created_by, updated_by) VALUES ($1, $2, $3, $3) RETURNING *`,
      [formatCodeUpper(parsed.data.code), parsed.data.name, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'skill', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] });
    res.status(201).json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.patch('/skills/:id', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({ name: z.string().trim().min(1).max(120) }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Name is required.' } }); return; }
    const prev = (await query(`SELECT * FROM skills WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Skill not found.' } }); return; }
    const r = await query(`UPDATE skills SET name = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, parsed.data.name, req.user!.id]);
    await writeAuditLog({ userId: req.user!.id, entity: 'skill', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/skills/:id/toggle-active', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    const r = await query(`UPDATE skills SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    if (!r.rows[0]) { res.status(404).json({ error: { code: 'not_found', message: 'Skill not found.' } }); return; }
    await writeAuditLog({ userId: req.user!.id, entity: 'skill', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.get('/pool-headcounts', requireCapability('masters_plant', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT p.id, p.calendar_id, sc.code AS calendar_code, p.shift_code, p.weekday,
              p.skill_id, sk.code AS skill_code, sk.name AS skill_name, p.headcount, p.is_active
         FROM skill_pool_headcounts p
         JOIN shift_calendars sc ON sc.id = p.calendar_id
         JOIN skills sk ON sk.id = p.skill_id
        WHERE ($1::boolean OR p.is_active = true)
        ORDER BY sc.code, p.shift_code, sk.code`,
      [showInactive],
    );
    res.json({ items: r.rows });
  } catch (err) { next(err); }
});

mastersRouter.post('/pool-headcounts', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      calendar_id: z.string().uuid(),
      shift_code: z.string().trim().min(1).max(5),
      weekday: z.coerce.number().int().min(0).max(6).nullable().optional(),
      skill_id: z.string().uuid(),
      headcount: z.coerce.number().int().min(0),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Invalid pool headcount.' } }); return; }
    const d = parsed.data;
    const r = await query(
      `INSERT INTO skill_pool_headcounts (calendar_id, shift_code, weekday, skill_id, headcount, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $6)
       ON CONFLICT (calendar_id, UPPER(shift_code), COALESCE(weekday, -1), skill_id) WHERE is_active = true
       DO UPDATE SET headcount = EXCLUDED.headcount, updated_at = now(), updated_by = $6
       RETURNING *`,
      [d.calendar_id, formatCodeUpper(d.shift_code), d.weekday ?? null, d.skill_id, d.headcount, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'pool_headcount', entityId: r.rows[0].id, action: 'Update', after: r.rows[0] });
    res.status(201).json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/pool-headcounts/:id/toggle-active', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    const r = await query(`UPDATE skill_pool_headcounts SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    if (!r.rows[0]) { res.status(404).json({ error: { code: 'not_found', message: 'Pool headcount not found.' } }); return; }
    await writeAuditLog({ userId: req.user!.id, entity: 'pool_headcount', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.get('/employees', requireCapability('masters_plant', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT e.id, e.code, e.name, e.division_id, dv.name AS division_name,
              e.department_id, dp.name AS department_name, e.calendar_id, sc.name AS calendar_name,
              e.hourly_cost_paise, e.phone, e.status, e.is_supervisor, e.supervisor_id, e.is_active,
              COALESCE(json_agg(json_build_object('skill_id', es.skill_id, 'code', sk.code, 'name', sk.name, 'level', es.level)
                ORDER BY sk.code) FILTER (WHERE es.id IS NOT NULL), '[]'::json) AS skills
         FROM employees e
         LEFT JOIN divisions dv ON dv.id = e.division_id
         LEFT JOIN departments dp ON dp.id = e.department_id
         JOIN shift_calendars sc ON sc.id = e.calendar_id
         LEFT JOIN employee_skills es ON es.employee_id = e.id AND es.is_active = true
         LEFT JOIN skills sk ON sk.id = es.skill_id
        WHERE ($1::boolean OR e.is_active = true)
        GROUP BY e.id, dv.name, dp.name, sc.name
        ORDER BY e.code ASC`,
      [showInactive],
    );
    res.json({ items: r.rows.filter((e) => hasDivisionAccess(req.user!.division_scope, e.division_id)) });
  } catch (err) { next(err); }
});

mastersRouter.post('/employees', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      code: z.string().trim().min(1).max(20),
      name: z.string().trim().min(1).max(120),
      division_id: z.string().uuid().nullable().optional(),
      department_id: z.string().uuid().nullable().optional(),
      calendar_id: z.string().uuid(),
      hourly_cost_paise: z.coerce.number().int().min(0).default(0),
      phone: z.string().trim().max(15).nullable().optional(),
      status: z.enum(EMPLOYEE_STATUSES).default('Active'),
      is_supervisor: z.boolean().default(false),
      supervisor_id: z.string().uuid().nullable().optional(),
      skills: z.array(z.object({ skill_id: z.string().uuid(), level: z.coerce.number().int().min(1).max(3) })).default([]),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid employee.' } }); return; }
    const d = parsed.data;
    if (d.skills.length > 0 && !d.department_id) {
      res.status(422).json({ error: { code: 'department_required', message: 'Department is required for any employee holding a skill.' } });
      return;
    }
    const created = await withTransaction(async (client) => {
      const r = await client.query(
        `INSERT INTO employees (code, name, division_id, department_id, calendar_id, hourly_cost_paise, phone, status, is_supervisor, supervisor_id, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11) RETURNING *`,
        [formatCodeUpper(d.code), d.name, d.division_id ?? null, d.department_id ?? null, d.calendar_id, d.hourly_cost_paise, d.phone || null, d.status, d.is_supervisor, d.supervisor_id ?? null, req.user!.id],
      );
      for (const s of d.skills) {
        await client.query(
          `INSERT INTO employee_skills (employee_id, skill_id, level, created_by, updated_by) VALUES ($1, $2, $3, $4, $4)`,
          [r.rows[0].id, s.skill_id, s.level, req.user!.id],
        );
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'employee', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.status(201).json({ item: created });
  } catch (err) { next(err); }
});

mastersRouter.patch('/employees/:id', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const prev = (await query(`SELECT * FROM employees WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Employee not found.' } }); return; }
    const d = req.body;
    const nextDept = d.department_id !== undefined ? d.department_id : prev.department_id;
    const skills = Array.isArray(d.skills) ? d.skills as { skill_id: string; level: number }[] : null;
    if (skills && skills.length > 0 && !nextDept) {
      res.status(422).json({ error: { code: 'department_required', message: 'Department is required for any employee holding a skill.' } });
      return;
    }
    const updated = await withTransaction(async (client) => {
      const r = await client.query(
        `UPDATE employees
            SET name = $2, division_id = $3, department_id = $4, calendar_id = $5,
                hourly_cost_paise = $6, phone = $7, status = $8, is_supervisor = $9,
                supervisor_id = $10, updated_at = now(), updated_by = $11
          WHERE id = $1 RETURNING *`,
        [
          req.params.id,
          d.name ?? prev.name,
          d.division_id !== undefined ? d.division_id : prev.division_id,
          nextDept,
          d.calendar_id ?? prev.calendar_id,
          d.hourly_cost_paise !== undefined ? Number(d.hourly_cost_paise) : prev.hourly_cost_paise,
          d.phone !== undefined ? d.phone : prev.phone,
          d.status ?? prev.status,
          d.is_supervisor !== undefined ? Boolean(d.is_supervisor) : prev.is_supervisor,
          d.supervisor_id !== undefined ? d.supervisor_id : prev.supervisor_id,
          req.user!.id,
        ],
      );
      if (skills) {
        await client.query(`UPDATE employee_skills SET is_active = false, updated_at = now(), updated_by = $2 WHERE employee_id = $1`, [req.params.id, req.user!.id]);
        for (const s of skills) {
          await client.query(
            `INSERT INTO employee_skills (employee_id, skill_id, level, created_by, updated_by) VALUES ($1, $2, $3, $4, $4)`,
            [req.params.id, s.skill_id, Number(s.level) || 1, req.user!.id],
          );
        }
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'employee', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] }, client);
      return r.rows[0];
    });
    res.json({ item: updated });
  } catch (err) { next(err); }
});

mastersRouter.post('/employees/:id/toggle-active', requireCapability('masters_plant', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    const r = await query(`UPDATE employees SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    if (!r.rows[0]) { res.status(404).json({ error: { code: 'not_found', message: 'Employee not found.' } }); return; }
    await writeAuditLog({ userId: req.user!.id, entity: 'employee', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

// ============================================================
// Routing templates, Routing editor (V1–V15) & BOM editor (24.1)
// ============================================================
mastersRouter.get('/routing-templates', requireCapability('masters_templates', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const r = await query(
      `SELECT t.id, t.code, t.name, t.is_active,
              (SELECT COUNT(*)::int FROM routing_steps rs WHERE rs.owner_type = 'Template' AND rs.owner_id = t.id AND rs.is_active = true) AS step_count,
              COALESCE((SELECT SUM(rs.run_min_per_unit)::numeric(10,3) FROM routing_steps rs WHERE rs.owner_type = 'Template' AND rs.owner_id = t.id AND rs.is_active = true), 0) AS total_run_min
         FROM routing_templates t
        WHERE ($1::boolean OR t.is_active = true)
        ORDER BY t.code ASC`,
      [showInactive],
    );
    res.json({ items: r.rows });
  } catch (err) { next(err); }
});

mastersRouter.post('/routing-templates', requireCapability('masters_templates', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({ code: z.string().trim().min(1).max(30), name: z.string().trim().min(1).max(120) }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Code and name are required.' } }); return; }
    const r = await query(
      `INSERT INTO routing_templates (code, name, created_by, updated_by) VALUES ($1, $2, $3, $3) RETURNING *`,
      [formatCodeUpper(parsed.data.code), parsed.data.name, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'routing_template', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] });
    res.status(201).json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.patch('/routing-templates/:id', requireCapability('masters_templates', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({ name: z.string().trim().min(1).max(120) }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Name is required.' } }); return; }
    const prev = (await query(`SELECT * FROM routing_templates WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Routing template not found.' } }); return; }
    const r = await query(`UPDATE routing_templates SET name = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, parsed.data.name, req.user!.id]);
    await writeAuditLog({ userId: req.user!.id, entity: 'routing_template', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/routing-templates/:id/toggle-active', requireCapability('masters_templates', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    const r = await query(`UPDATE routing_templates SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    if (!r.rows[0]) { res.status(404).json({ error: { code: 'not_found', message: 'Routing template not found.' } }); return; }
    await writeAuditLog({ userId: req.user!.id, entity: 'routing_template', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/routing-templates/from-routing', requireCapability('masters_templates', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      code: z.string().trim().min(1).max(30),
      name: z.string().trim().min(1).max(120),
      steps: z.array(z.any()),
      links: z.array(z.any()),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Code, name, steps, and links are required.' } });
      return;
    }
    const groupsRes = await query<{ id: string; name: string; avail: number }>(
      `SELECT mg.id, mg.name,
              (SELECT COUNT(*)::int FROM machines m WHERE m.machine_group_id = mg.id AND m.is_active = true AND m.status = 'Available') AS avail
         FROM machine_groups mg WHERE mg.is_active = true`,
    );
    const gMap = new Map(groupsRes.rows.map((g) => [g.id, g]));
    const steps = (parsed.data.steps as RoutingStepInput[]).map((s) => {
      const g = s.machine_group_id ? gMap.get(s.machine_group_id) : undefined;
      return {
        ...s,
        step_code: formatCodeUpper(s.step_code || ''),
        machine_group_name: g?.name || s.machine_group_name,
        machine_group_available_count: g ? g.avail : 0,
      };
    });
    const links = parsed.data.links as RoutingLinkInput[];
    const errs = validateRouting(steps, links);
    if (errs.length > 0) {
      res.status(422).json({ error: { code: 'routing_invalid', message: errs[0].message, details: errs } });
      return;
    }
    const tpl = await withTransaction(async (client) => {
      const created = await client.query(
        `INSERT INTO routing_templates (code, name, created_by, updated_by) VALUES ($1, $2, $3, $3) RETURNING *`,
        [formatCodeUpper(parsed.data.code), parsed.data.name, req.user!.id],
      );
      const tid = created.rows[0].id as string;
      for (const s of steps) {
        const firstOp = s.crew.find((c) => c.role === 'Operator');
        const opCount = s.crew.filter((c) => c.role === 'Operator').reduce((acc, c) => acc + c.count, 0);
        await client.query(
          `INSERT INTO routing_steps (owner_type, owner_id, step_code, seq, name, machine_group_id, setup_min, repeat_setup_min, setup_family, run_min_per_unit, skill_id, min_skill_level, operators_needed, yield_pct, output_item_id, created_by, updated_by)
           VALUES ('Template', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $15)`,
          [
            tid, s.step_code, s.seq, s.name, s.machine_group_id,
            s.setup_min, s.repeat_setup_min, s.setup_family || null, s.run_min_per_unit,
            firstOp?.skill_id || null, firstOp?.min_skill_level || 1, opCount, s.yield_pct,
            s.output_item_id || null, req.user!.id,
          ],
        );
        for (const c of s.crew) {
          await client.query(
            `INSERT INTO step_crew (owner_type, owner_id, step_code, skill_id, role, count, min_skill_level, created_by, updated_by)
             VALUES ('Template', $1, $2, $3, $4, $5, $6, $7, $7)`,
            [tid, s.step_code, c.skill_id, c.role, c.count, c.min_skill_level || 1, req.user!.id],
          );
        }
      }
      for (const l of links) {
        await client.query(
          `INSERT INTO routing_links (owner_type, owner_id, predecessor_step, successor_step, link_type, lag_min, lag_basis, transfer_mode, transfer_qty, transfer_pct, ff_lag_min, release_set_qty, qty_ratio, created_by, updated_by)
           VALUES ('Template', $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $13)`,
          [
            tid, formatCodeUpper(l.predecessor_step), formatCodeUpper(l.successor_step),
            (LINK_TYPES as readonly string[]).includes(l.link_type) ? l.link_type : 'FS',
            l.lag_min || 0,
            (LAG_BASES as readonly string[]).includes(l.lag_basis) ? l.lag_basis : 'Working',
            l.transfer_mode && (TRANSFER_MODES as readonly string[]).includes(l.transfer_mode) ? l.transfer_mode : null,
            l.transfer_qty ?? null, l.transfer_pct ?? null, l.ff_lag_min ?? null,
            l.release_set_qty ?? null, l.qty_ratio || 1, req.user!.id,
          ],
        );
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'routing_template', entityId: tid, action: 'Create', after: { code: created.rows[0].code, name: created.rows[0].name, steps: steps.length, links: links.length } }, client);
      return created.rows[0];
    });
    res.status(201).json({ item: tpl });
  } catch (err) { next(err); }
});

mastersRouter.get('/routings', requireCapability('masters_commercial', 'view'), async (_req, res, next) => {
  try {
    const r = await query(
      `SELECT i.id AS item_id, i.code AS item_code, i.name AS item_name,
              COUNT(rs.id)::int AS step_count,
              COALESCE(SUM(rs.run_min_per_unit), 0)::numeric(10,3) AS total_std_min
         FROM items i
         LEFT JOIN routing_steps rs ON rs.owner_type = 'Item' AND rs.owner_id = i.id AND rs.is_active = true
        WHERE i.is_active = true AND i.item_type IN ('FG', 'SFG')
        GROUP BY i.id
        ORDER BY i.code ASC`,
    );
    res.json({ items: r.rows });
  } catch (err) { next(err); }
});

mastersRouter.get('/routings/:ownerType/:ownerId', async (req, res, next) => {
  try {
    const ownerType = String(req.params.ownerType);
    const ownerId = String(req.params.ownerId);
    if (!['Item', 'OrderLine', 'Template'].includes(ownerType)) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid owner type.' } });
      return;
    }
    const cap = ownerType === 'Template' ? 'masters_templates' : ownerType === 'OrderLine' ? 'custom_routing_bom' : 'masters_commercial';
    if (!canView(req.user!.role, cap)) {
      res.status(403).json({ error: { code: 'forbidden', message: `Your role (${req.user!.role}) does not have permission for this action.` } });
      return;
    }
    const [steps, links, crew] = await Promise.all([
      query(`SELECT * FROM routing_steps WHERE owner_type = $1 AND owner_id = $2 AND is_active = true ORDER BY seq ASC, step_code ASC`, [ownerType, ownerId]),
      query(`SELECT * FROM routing_links WHERE owner_type = $1 AND owner_id = $2 AND is_active = true ORDER BY predecessor_step, successor_step`, [ownerType, ownerId]),
      query(`SELECT sc.*, sk.code AS skill_code, sk.name AS skill_name FROM step_crew sc JOIN skills sk ON sk.id = sc.skill_id WHERE sc.owner_type = $1 AND sc.owner_id = $2 AND sc.is_active = true`, [ownerType, ownerId]),
    ]);
    res.json({
      steps: steps.rows.map((s) => ({
        ...s,
        crew: crew.rows.filter((c) => c.step_code === s.step_code),
      })),
      links: links.rows,
    });
  } catch (err) { next(err); }
});

mastersRouter.put('/routings/:ownerType/:ownerId', async (req, res, next) => {
  try {
    const ownerType = String(req.params.ownerType);
    const ownerId = String(req.params.ownerId);
    if (!['Item', 'OrderLine', 'Template'].includes(ownerType)) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid owner type.' } });
      return;
    }
    const cap = ownerType === 'Template' ? 'masters_templates' : ownerType === 'OrderLine' ? 'custom_routing_bom' : 'masters_commercial';
    if (!canEdit(req.user!.role, cap)) {
      res.status(403).json({ error: { code: 'forbidden', message: `Your role (${req.user!.role}) does not have permission for this action.` } });
      return;
    }
    if (ownerType === 'OrderLine' && await lineHasStartedOperations({ query }, ownerId)) {
      res.status(409).json({ error: { code: 'routing_locked', message: 'Cannot change routing because production has already started on this line.' } });
      return;
    }
    const steps = (req.body?.steps || []) as RoutingStepInput[];
    const links = (req.body?.links || []) as RoutingLinkInput[];

    // Enrich with machine group availability counts for V6
    const groupsRes = await query<{ id: string; name: string; avail: number }>(
      `SELECT mg.id, mg.name,
              (SELECT COUNT(*)::int FROM machines m WHERE m.machine_group_id = mg.id AND m.is_active = true AND m.status = 'Available') AS avail
         FROM machine_groups mg WHERE mg.is_active = true`,
    );
    const gMap = new Map(groupsRes.rows.map((g) => [g.id, g]));
    const enrichedSteps: RoutingStepInput[] = steps.map((s) => {
      const g = s.machine_group_id ? gMap.get(s.machine_group_id) : undefined;
      return {
        ...s,
        step_code: formatCodeUpper(s.step_code || ''),
        machine_group_name: g?.name || s.machine_group_name,
        machine_group_available_count: g ? g.avail : 0,
      };
    });

    const validationErrors = validateRouting(enrichedSteps, links);
    if (validationErrors.length > 0) {
      res.status(422).json({ error: { code: 'routing_invalid', message: validationErrors[0].message, details: validationErrors } });
      return;
    }

    await withTransaction(async (client) => {
      await client.query(`UPDATE routing_steps SET is_active = false WHERE owner_type = $1 AND owner_id = $2`, [ownerType, ownerId]);
      await client.query(`UPDATE routing_links SET is_active = false WHERE owner_type = $1 AND owner_id = $2`, [ownerType, ownerId]);
      await client.query(`UPDATE step_crew SET is_active = false WHERE owner_type = $1 AND owner_id = $2`, [ownerType, ownerId]);

      for (const s of enrichedSteps) {
        const firstOp = s.crew.find((c) => c.role === 'Operator');
        const opCount = s.crew.filter((c) => c.role === 'Operator').reduce((acc, c) => acc + c.count, 0);
        await client.query(
          `INSERT INTO routing_steps (owner_type, owner_id, step_code, seq, name, machine_group_id, setup_min, repeat_setup_min, setup_family, run_min_per_unit, skill_id, min_skill_level, operators_needed, yield_pct, output_item_id, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16)`,
          [
            ownerType, ownerId, s.step_code, s.seq, s.name, s.machine_group_id,
            s.setup_min, s.repeat_setup_min, s.setup_family || null, s.run_min_per_unit,
            firstOp?.skill_id || null, firstOp?.min_skill_level || 1, opCount, s.yield_pct,
            s.output_item_id || null, req.user!.id,
          ],
        );
        for (const c of s.crew) {
          await client.query(
            `INSERT INTO step_crew (owner_type, owner_id, step_code, skill_id, role, count, min_skill_level, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $8)`,
            [ownerType, ownerId, s.step_code, c.skill_id, c.role, c.count, c.min_skill_level || 1, req.user!.id],
          );
        }
      }

      for (const l of links) {
        await client.query(
          `INSERT INTO routing_links (owner_type, owner_id, predecessor_step, successor_step, link_type, lag_min, lag_basis, transfer_mode, transfer_qty, transfer_pct, ff_lag_min, release_set_qty, qty_ratio, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $14)`,
          [
            ownerType, ownerId, formatCodeUpper(l.predecessor_step), formatCodeUpper(l.successor_step),
            (LINK_TYPES as readonly string[]).includes(l.link_type) ? l.link_type : 'FS',
            l.lag_min || 0,
            (LAG_BASES as readonly string[]).includes(l.lag_basis) ? l.lag_basis : 'Working',
            l.transfer_mode && (TRANSFER_MODES as readonly string[]).includes(l.transfer_mode) ? l.transfer_mode : null,
            l.transfer_qty ?? null, l.transfer_pct ?? null, l.ff_lag_min ?? null,
            l.release_set_qty ?? null, l.qty_ratio || 1, req.user!.id,
          ],
        );
      }

      await writeAuditLog({ userId: req.user!.id, entity: 'routing', entityId: `${ownerType}:${ownerId}`, action: 'Update', after: { steps: enrichedSteps.length, links: links.length } }, client);
      if (ownerType === 'OrderLine') {
        await clearAutoRoutePendingIfValid(client, ownerId, req.user!.id);
      }
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

mastersRouter.get('/boms/:ownerType/:ownerId', async (req, res, next) => {
  try {
    const ownerType = String(req.params.ownerType);
    if (!['Item', 'OrderLine'].includes(ownerType)) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid owner type.' } });
      return;
    }
    const cap = ownerType === 'OrderLine' ? 'custom_routing_bom' : 'masters_commercial';
    if (!canView(req.user!.role, cap)) {
      res.status(403).json({ error: { code: 'forbidden', message: `Your role (${req.user!.role}) does not have permission for this action.` } });
      return;
    }
    const r = await query(
      `SELECT b.*, i.code AS material_code, i.name AS material_name, i.uom AS material_uom
         FROM bom_lines b
         JOIN items i ON i.id = b.material_item_id
        WHERE b.owner_type = $1 AND b.owner_id = $2 AND b.is_active = true
        ORDER BY b.step_code, i.code`,
      [ownerType, req.params.ownerId],
    );
    res.json({ items: r.rows });
  } catch (err) { next(err); }
});

mastersRouter.put('/boms/:ownerType/:ownerId', async (req, res, next) => {
  try {
    const ownerType = String(req.params.ownerType);
    const ownerId = String(req.params.ownerId);
    if (!['Item', 'OrderLine'].includes(ownerType)) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid owner type.' } });
      return;
    }
    const cap = ownerType === 'OrderLine' ? 'custom_routing_bom' : 'masters_commercial';
    if (!canEdit(req.user!.role, cap)) {
      res.status(403).json({ error: { code: 'forbidden', message: `Your role (${req.user!.role}) does not have permission for this action.` } });
      return;
    }
    const lines = (req.body?.lines || []) as BomLineInput[];
    const [steps, links] = await Promise.all([
      query<{ step_code: string; output_item_id: string | null }>(`SELECT step_code, output_item_id FROM routing_steps WHERE owner_type = $1 AND owner_id = $2 AND is_active = true`, [ownerType, ownerId]),
      query<{ predecessor_step: string; successor_step: string }>(`SELECT predecessor_step, successor_step FROM routing_links WHERE owner_type = $1 AND owner_id = $2 AND is_active = true`, [ownerType, ownerId]),
    ]);
    const errs = validateBom(lines, steps.rows, links.rows);
    if (errs.length > 0) {
      res.status(422).json({ error: { code: 'bom_invalid', message: errs[0], details: errs } });
      return;
    }
    await withTransaction(async (client) => {
      await client.query(`UPDATE bom_lines SET is_active = false WHERE owner_type = $1 AND owner_id = $2`, [ownerType, ownerId]);
      for (const l of lines) {
        await client.query(
          `INSERT INTO bom_lines (owner_type, owner_id, step_code, material_item_id, qty_per_unit, scrap_pct, supply, from_step_code, issue_timing, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)`,
          [
            ownerType, ownerId, formatCodeUpper(l.step_code), l.material_item_id,
            l.qty_per_unit, l.scrap_pct || 0, l.supply || 'Stock', l.from_step_code || null,
            (ISSUE_TIMINGS as readonly string[]).includes(l.issue_timing) ? l.issue_timing : 'At step start',
            req.user!.id,
          ],
        );
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'bom', entityId: `${ownerType}:${ownerId}`, action: 'Update', after: { lines: lines.length } }, client);
      if (ownerType === 'OrderLine') {
        await clearAutoBomPendingIfValid(client, ownerId, req.user!.id);
      }
    });
    res.json({ ok: true });
  } catch (err) { next(err); }
});

// ============================================================
// Stock & Expected Purchase Receipts (4.8)
// ============================================================
mastersRouter.get('/stock', requireCapability('materials', 'view'), async (req, res, next) => {
  try {
    const showInactive = req.query.show_inactive === 'true';
    const [balances, pos] = await Promise.all([
      query(
        `SELECT s.id, s.item_id, i.code AS item_code, i.name AS item_name, i.uom,
                s.store, s.on_hand_qty, s.avg_cost_paise, s.as_of,
                (SELECT COUNT(*)::int FROM purchase_receipts_expected p WHERE p.item_id = s.item_id AND p.status = 'Open' AND p.is_active = true) AS open_po_count
           FROM stock_balances s
           JOIN items i ON i.id = s.item_id
          WHERE s.is_active = true
          ORDER BY i.code, s.store`,
      ),
      query(
        `SELECT p.id, p.item_id, i.code AS item_code, i.name AS item_name, i.uom,
                p.po_no, p.supplier, p.qty, p.expected_date, p.status, p.is_active
           FROM purchase_receipts_expected p
           JOIN items i ON i.id = p.item_id
          WHERE ($1::boolean OR p.is_active = true)
          ORDER BY p.expected_date ASC`,
        [showInactive],
      ),
    ]);
    res.json({ balances: balances.rows, purchase_receipts: pos.rows });
  } catch (err) { next(err); }
});

mastersRouter.post('/stock', requireCapability('stock_adjust', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      item_id: z.string().uuid(),
      store: z.string().trim().min(1).max(40),
      on_hand_qty: z.coerce.number().min(0),
      avg_cost_paise: z.coerce.number().int().min(0).default(0),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Invalid stock balance.' } }); return; }
    const d = parsed.data;
    const r = await query(
      `INSERT INTO stock_balances (item_id, store, on_hand_qty, avg_cost_paise, as_of, created_by, updated_by)
       VALUES ($1, $2, $3, $4, now(), $5, $5)
       ON CONFLICT (item_id, UPPER(store)) WHERE is_active = true
       DO UPDATE SET on_hand_qty = EXCLUDED.on_hand_qty, avg_cost_paise = EXCLUDED.avg_cost_paise, as_of = now(), updated_at = now(), updated_by = $5
       RETURNING *`,
      [d.item_id, d.store, d.on_hand_qty, d.avg_cost_paise, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'stock_balance', entityId: r.rows[0].id, action: 'Update', after: r.rows[0] });
    res.status(201).json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/purchase-receipts', requireCapability('purchase_process', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      item_id: z.string().uuid(),
      po_no: z.string().trim().min(1).max(30),
      supplier: z.string().trim().min(1).max(100),
      qty: z.coerce.number().positive(),
      expected_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      status: z.enum(PO_STATUSES).default('Open'),
    }).safeParse(req.body);
    if (!parsed.success) { res.status(422).json({ error: { code: 'validation_error', message: 'Invalid purchase receipt.' } }); return; }
    const d = parsed.data;
    const r = await query(
      `INSERT INTO purchase_receipts_expected (item_id, po_no, supplier, qty, expected_date, status, created_by, updated_by)
       VALUES ($1, $2, $3, $4, $5::date, $6, $7, $7) RETURNING *`,
      [d.item_id, d.po_no, d.supplier, d.qty, d.expected_date, d.status, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'purchase_receipt', entityId: r.rows[0].id, action: 'Create', after: r.rows[0] });
    res.status(201).json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.patch('/purchase-receipts/:id', requireCapability('purchase_process', 'edit'), async (req, res, next) => {
  try {
    const prev = (await query(`SELECT * FROM purchase_receipts_expected WHERE id = $1`, [req.params.id])).rows[0];
    if (!prev) { res.status(404).json({ error: { code: 'not_found', message: 'Purchase receipt not found.' } }); return; }
    const d = req.body;
    const status = d.status ?? prev.status;
    if (!(PO_STATUSES as readonly string[]).includes(status)) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid PO status.' } });
      return;
    }
    const r = await query(
      `UPDATE purchase_receipts_expected SET supplier = $2, qty = $3, expected_date = $4::date, status = $5, updated_at = now(), updated_by = $6 WHERE id = $1 RETURNING *`,
      [req.params.id, d.supplier ?? prev.supplier, d.qty !== undefined ? Number(d.qty) : prev.qty, d.expected_date ?? prev.expected_date, status, req.user!.id],
    );
    await writeAuditLog({ userId: req.user!.id, entity: 'purchase_receipt', entityId: String(req.params.id), action: 'Update', before: prev, after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});

mastersRouter.post('/purchase-receipts/:id/toggle-active', requireCapability('purchase_process', 'edit'), async (req, res, next) => {
  try {
    const nextActive = Boolean(req.body?.is_active);
    const r = await query(`UPDATE purchase_receipts_expected SET is_active = $2, updated_at = now(), updated_by = $3 WHERE id = $1 RETURNING *`, [req.params.id, nextActive, req.user!.id]);
    if (!r.rows[0]) { res.status(404).json({ error: { code: 'not_found', message: 'Purchase receipt not found.' } }); return; }
    await writeAuditLog({ userId: req.user!.id, entity: 'purchase_receipt', entityId: String(req.params.id), action: nextActive ? 'Update' : 'Delete', after: r.rows[0] });
    res.json({ item: r.rows[0] });
  } catch (err) { next(err); }
});
