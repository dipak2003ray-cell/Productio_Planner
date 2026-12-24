import { Router, type Response } from 'express';
import ExcelJS from 'exceljs';
import multer from 'multer';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { writeAuditLog } from '../audit.js';
import { scanWorkbookForMacros } from '../import/importer.js';
import {
  checkOrderEditableFields,
  deriveOrderHealth,
  derivePlanState,
  formatHoldChipText,
  toIstDateOnly,
  validateBatches,
  validateOrderImportRow,
  validatePendingExpectedDate,
  type BatchDraft,
  type DeliveryMode,
  type OrderImportRowInput,
} from '../../shared/orders.js';
import {
  HttpError,
  allocateOrderNumber,
  cancelOrderTx,
  checkEarliestDateForOrder,
  confirmOrderTx,
  copyBomFromItemToOrderLine,
  copyRoutingToOrderLine,
  ensureJobAndBatches,
  getBooleanSetting,
  getLiveScenarioId,
  holdOrderTx,
  releaseOrderTx,
  resolveEffectiveBomOwner,
  resolveEffectiveRoutingOwner,
  resumeOrderTx,
  saveOrderBatchesTx,
  syncOrderLineArtifacts,
  updateHoldTx,
} from '../orders/service.js';

export const ordersRouter = Router();

ordersRouter.use('/orders', requireAuth, requireCsrf);
ordersRouter.use('/order-lines', requireAuth, requireCsrf);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024 },
});

function sendHttpError(res: Response, err: unknown): boolean {
  if (err instanceof HttpError) {
    res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
    });
    return true;
  }
  return false;
}

const ORDER_PRIORITIES = ['Urgent', 'High', 'Normal', 'Low'] as const;
const ORDER_TYPES = ['Regular', 'Custom'] as const;
const DELIVERY_MODES = ['Single', 'Fixed batch size', 'Number of batches', 'Custom schedule'] as const;

const orderLineSchema = z.object({
  id: z.string().uuid().optional(),
  item_id: z.string().uuid(),
  qty: z.coerce.number().positive(),
  due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  unit_price_paise: z.coerce.number().int().min(0).nullable().optional(),
  delivery_mode: z.enum(DELIVERY_MODES).optional().default('Single'),
  batch_size: z.coerce.number().positive().nullable().optional(),
  batch_count: z.coerce.number().int().min(1).max(100).nullable().optional(),
  bom_pending: z.boolean().optional(),
  bom_pending_note: z.string().max(200).nullable().optional(),
  bom_expected_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
  route_pending: z.boolean().optional(),
  route_pending_note: z.string().max(200).nullable().optional(),
  route_expected_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional(),
});

const createOrderSchema = z.object({
  customer_id: z.string().uuid(),
  customer_po_no: z.string().trim().max(40).nullable().optional(),
  order_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  division_id: z.string().uuid(),
  priority: z.enum(ORDER_PRIORITIES).default('Normal'),
  order_type: z.enum(ORDER_TYPES).default('Regular'),
  advance_received_paise: z.coerce.number().int().min(0).default(0),
  remarks: z.string().trim().max(500).nullable().optional(),
  lines: z.array(orderLineSchema).min(1, 'Add at least one order line.'),
});

const updateOrderSchema = z.object({
  customer_id: z.string().uuid().optional(),
  customer_po_no: z.string().trim().max(40).nullable().optional(),
  order_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  division_id: z.string().uuid().optional(),
  priority: z.enum(ORDER_PRIORITIES).optional(),
  order_type: z.enum(ORDER_TYPES).optional(),
  advance_received_paise: z.coerce.number().int().min(0).optional(),
  remarks: z.string().trim().max(500).nullable().optional(),
  lines: z.array(orderLineSchema).min(1).optional(),
});

function dateStr(v: unknown): string | null {
  if (!v) return null;
  if (v instanceof Date) return toIstDateOnly(v);
  return String(v).slice(0, 10);
}

// ============================================================
// Order Import (Section 10.3) — MUST be before /orders/:orderNo
// ============================================================
const ORDER_IMPORT_COLUMNS = [
  'customer_code',
  'customer_po_no',
  'order_date',
  'priority',
  'item_code',
  'qty',
  'due_date',
  'unit_price',
  'advance_received',
] as const;

ordersRouter.get('/orders/import/template.xlsx', requireCapability('orders_edit', 'edit'), async (_req, res, next) => {
  try {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Orders');
    ws.addRow([...ORDER_IMPORT_COLUMNS]);
    ws.getRow(1).font = { bold: true };
    ws.columns.forEach((col) => { col.width = 20; });
    const buf = await wb.xlsx.writeBuffer();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="orders_import_template.xlsx"');
    res.send(Buffer.from(buf));
  } catch (err) {
    next(err);
  }
});

interface ParsedOrderImportRow {
  row_no: number;
  customer_code: string;
  customer_po_no: string;
  order_date: string;
  priority: string;
  item_code: string;
  qty: number;
  due_date: string;
  unit_price: number | null;
  advance_received: number | null;
  errors: string[];
}

function cellText(val: unknown): string {
  if (val === null || val === undefined) return '';
  if (val instanceof Date) return toIstDateOnly(val);
  if (typeof val === 'object') {
    const obj = val as Record<string, unknown>;
    if ('result' in obj && obj.result !== undefined && obj.result !== null) return cellText(obj.result);
    if ('text' in obj && obj.text !== undefined) return String(obj.text).trim();
    if ('richText' in obj && Array.isArray(obj.richText)) {
      return obj.richText.map((r) => String((r as { text?: unknown }).text || '')).join('').trim();
    }
    return '';
  }
  return String(val).trim();
}

function normalizeIsoDateCell(val: unknown): string {
  if (val instanceof Date && !Number.isNaN(val.getTime())) return toIstDateOnly(val);
  const s = cellText(val);
  if (!s) return '';
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const num = Number(s);
  if (Number.isFinite(num) && num > 20000 && num < 80000) {
    return new Date(Math.round((num - 25569) * 86400_000)).toISOString().slice(0, 10);
  }
  return s;
}

async function parseOrderImportFile(buffer: Buffer, filename: string): Promise<{
  rows: ParsedOrderImportRow[];
  validCount: number;
  errorCount: number;
}> {
  const macroErr = await scanWorkbookForMacros(buffer, filename);
  if (macroErr) throw new HttpError(422, 'macro_rejected', macroErr);

  const rawRows: { row_no: number; data: OrderImportRowInput }[] = [];
  if (filename.toLowerCase().endsWith('.csv')) {
    const text = buffer.toString('utf8').replace(/^\uFEFF/, '');
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < 2) return { rows: [], validCount: 0, errorCount: 0 };
    const headers = lines[0].split(',').map((h) => h.trim().toLowerCase());
    const idx = (name: string) => headers.indexOf(name);
    for (let i = 1; i < lines.length; i++) {
      const parts = lines[i].split(',').map((p) => p.trim().replace(/^"|"$/g, ''));
      const get = (name: string) => (idx(name) >= 0 ? parts[idx(name)] || '' : '');
      rawRows.push({
        row_no: i + 1,
        data: {
          customer_code: get('customer_code'),
          customer_po_no: get('customer_po_no'),
          order_date: normalizeIsoDateCell(get('order_date')),
          priority: get('priority') || 'Normal',
          item_code: get('item_code'),
          qty: Number(get('qty')),
          due_date: normalizeIsoDateCell(get('due_date')),
          unit_price: get('unit_price') ? Number(get('unit_price')) : null,
          advance_received: get('advance_received') ? Number(get('advance_received')) : null,
        },
      });
    }
  } else {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buffer as unknown as ArrayBuffer);
    const ws = wb.worksheets[0];
    if (!ws || ws.rowCount < 2) return { rows: [], validCount: 0, errorCount: 0 };
    const headerMap = new Map<string, number>();
    ws.getRow(1).eachCell((cell, colNumber) => {
      headerMap.set(cellText(cell.value).toLowerCase(), colNumber);
    });
    const getCell = (row: ExcelJS.Row, col: string): unknown => {
      const cIdx = headerMap.get(col);
      return cIdx ? row.getCell(cIdx).value : '';
    };
    for (let r = 2; r <= ws.rowCount; r++) {
      const row = ws.getRow(r);
      const cc = cellText(getCell(row, 'customer_code'));
      const ic = cellText(getCell(row, 'item_code'));
      const qRaw = cellText(getCell(row, 'qty'));
      if (!cc && !ic && !qRaw) continue;
      const upRaw = cellText(getCell(row, 'unit_price'));
      const advRaw = cellText(getCell(row, 'advance_received'));
      rawRows.push({
        row_no: r,
        data: {
          customer_code: cc,
          customer_po_no: cellText(getCell(row, 'customer_po_no')),
          order_date: normalizeIsoDateCell(getCell(row, 'order_date')),
          priority: cellText(getCell(row, 'priority')) || 'Normal',
          item_code: ic,
          qty: Number(qRaw),
          due_date: normalizeIsoDateCell(getCell(row, 'due_date')),
          unit_price: upRaw ? Number(upRaw) : null,
          advance_received: advRaw ? Number(advRaw) : null,
        },
      });
    }
  }

  const [custRes, itemRes] = await Promise.all([
    query<{ code: string }>(`SELECT code FROM customers WHERE is_active = true`),
    query<{ code: string }>(`SELECT code FROM items WHERE is_active = true AND item_type IN ('FG', 'SFG')`),
  ]);
  const customerCodes = new Set(custRes.rows.map((r) => r.code.toUpperCase()));
  const itemCodes = new Set(itemRes.rows.map((r) => r.code.toUpperCase()));

  const rows: ParsedOrderImportRow[] = rawRows.map(({ row_no, data }) => {
    const errors = validateOrderImportRow(data, customerCodes, itemCodes);
    return {
      row_no,
      customer_code: data.customer_code,
      customer_po_no: data.customer_po_no || '',
      order_date: data.order_date,
      priority: ORDER_PRIORITIES.includes((data.priority || 'Normal') as (typeof ORDER_PRIORITIES)[number])
        ? (data.priority || 'Normal')
        : 'Normal',
      item_code: data.item_code,
      qty: Number.isFinite(data.qty) ? data.qty : 0,
      due_date: data.due_date,
      unit_price: data.unit_price !== null && data.unit_price !== undefined && Number.isFinite(data.unit_price) ? data.unit_price : null,
      advance_received: data.advance_received !== null && data.advance_received !== undefined && Number.isFinite(data.advance_received) ? data.advance_received : null,
      errors,
    };
  });

  const errorCount = rows.filter((r) => r.errors.length > 0).length;
  return { rows, validCount: rows.length - errorCount, errorCount };
}

ordersRouter.post('/orders/import/check', requireCapability('orders_edit', 'edit'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      res.status(422).json({ error: { code: 'missing_file', message: 'Upload a .xlsx or .csv file.' } });
      return;
    }
    const result = await parseOrderImportFile(req.file.buffer, req.file.originalname);
    res.json(result);
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.post('/orders/import/errors.xlsx', requireCapability('orders_edit', 'edit'), async (req, res, next) => {
  try {
    const errRows = (req.body?.rows || []) as ParsedOrderImportRow[];
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Import Errors');
    ws.addRow(['row_no', ...ORDER_IMPORT_COLUMNS, 'errors']);
    ws.getRow(1).font = { bold: true };
    const filteredErrRows = errRows.filter((x) => Array.isArray(x.errors) && x.errors.length > 0);
    for (const r of filteredErrRows) {
      ws.addRow([
        r.row_no, r.customer_code, r.customer_po_no, r.order_date, r.priority,
        r.item_code, r.qty, r.due_date, r.unit_price ?? '', r.advance_received ?? '',
        r.errors.join('; '),
      ]);
    }
    const buf = await wb.xlsx.writeBuffer();
    await writeAuditLog({
      userId: req.user!.id,
      entity: 'order_import_errors',
      entityId: 'order_import_errors.xlsx',
      action: 'Export',
      after: { row_count: filteredErrRows.length },
    });
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="order_import_errors.xlsx"');
    res.send(Buffer.from(buf));
  } catch (err) {
    next(err);
  }
});

ordersRouter.post('/orders/import/commit', requireCapability('orders_edit', 'edit'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      res.status(422).json({ error: { code: 'missing_file', message: 'Upload a .xlsx or .csv file.' } });
      return;
    }
    const parsed = await parseOrderImportFile(req.file.buffer, req.file.originalname);
    if (parsed.validCount === 0) {
      res.status(422).json({
        error: { code: 'no_valid_rows', message: 'No valid rows to import.' },
        ...parsed,
      });
      return;
    }

    const validRows = parsed.rows.filter((r) => r.errors.length === 0);
    // Group rows by customer_code + customer_po_no + order_date (per Section 10.3)
    const groups = new Map<string, ParsedOrderImportRow[]>();
    for (const r of validRows) {
      const key = `${r.customer_code.toUpperCase()}|${r.customer_po_no.toUpperCase()}|${r.order_date}`;
      const list = groups.get(key) || [];
      list.push(r);
      groups.set(key, list);
    }

    const createdOrders = await withTransaction(async (client) => {
      const [custs, items, divs] = await Promise.all([
        client.query<{ id: string; code: string }>(`SELECT id, code FROM customers WHERE is_active = true`),
        client.query<{ id: string; code: string; uom: string; division_id: string | null }>(`SELECT id, code, uom, division_id FROM items WHERE is_active = true`),
        client.query<{ id: string }>(`SELECT id FROM divisions WHERE is_active = true ORDER BY code ASC LIMIT 1`),
      ]);
      const custMap = new Map(custs.rows.map((c) => [c.code.toUpperCase(), c]));
      const itemMap = new Map(items.rows.map((i) => [i.code.toUpperCase(), i]));
      const defaultDivId = divs.rows[0]?.id;
      if (!defaultDivId) throw new HttpError(422, 'no_division', 'Create a division before importing orders.');

      const created: string[] = [];
      for (const [, grpRows] of groups.entries()) {
        const first = grpRows[0];
        const cust = custMap.get(first.customer_code.toUpperCase());
        const firstItem = itemMap.get(first.item_code.toUpperCase());
        if (!cust || !firstItem) continue;
        const orderDate = first.order_date || toIstDateOnly(new Date());
        const year = Number(orderDate.slice(0, 4)) || new Date().getUTCFullYear();
        const orderNo = await allocateOrderNumber(client, year);
        const divisionId = firstItem.division_id || defaultDivId;
        const advPaise = Math.max(0, Math.round((first.advance_received || 0) * 100));

        const oIns = await client.query<{ id: string }>(
          `INSERT INTO orders (order_no, customer_id, customer_po_no, order_date, division_id, priority, status, advance_received_paise, order_type, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5, $6, 'Draft', $7, 'Regular', $8, $8)
           RETURNING id`,
          [orderNo, cust.id, first.customer_po_no || null, orderDate, divisionId, first.priority, advPaise, req.user!.id],
        );
        const orderId = oIns.rows[0].id;

        for (let idx = 0; idx < grpRows.length; idx++) {
          const row = grpRows[idx];
          const it = itemMap.get(row.item_code.toUpperCase());
          if (!it) continue;
          const unitPricePaise = row.unit_price !== null ? Math.round(row.unit_price * 100) : null;
          await client.query(
            `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, unit_price_paise, status, created_by, updated_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'Draft', $8, $8)`,
            [orderId, idx + 1, it.id, row.qty, it.uom, row.due_date || orderDate, unitPricePaise, req.user!.id],
          );
        }
        await writeAuditLog(
          { userId: req.user!.id, entity: 'order', entityId: orderNo, action: 'Create', after: { source: 'import', lines: grpRows.length } },
          client,
        );
        created.push(orderNo);
      }
      return created;
    });

    res.status(201).json({
      created_orders: createdOrders,
      imported_rows: validRows.length,
      error_rows: parsed.rows.filter((r) => r.errors.length > 0),
    });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

// ============================================================
// Bulk Actions (Section 10.1 / T62)
// ============================================================
ordersRouter.post('/orders/bulk', async (req, res, next) => {
  try {
    const schema = z.object({
      action: z.enum(['confirm', 'release', 'hold', 'resume']),
      order_nos: z.array(z.string().min(1)).min(1),
      mode: z.enum(['mark_pending_if_missing', 'confirm_complete_only']).optional(),
      hold: z.object({
        reason: z.string(),
        note: z.string().nullable().optional(),
        hold_until: z.string().nullable().optional(),
        keep_slots: z.boolean().optional(),
      }).optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid bulk request.' } });
      return;
    }
    const { action, order_nos, mode, hold } = parsed.data;
    const role = req.user!.role;

    const neededCap =
      action === 'confirm' ? 'order_confirm'
      : action === 'release' ? 'order_control'
      : 'hold_resume';
    const { canEdit } = await import('../../shared/rbac.js');
    if (!canEdit(role, neededCap)) {
      res.status(403).json({ error: { code: 'forbidden', message: `Your role (${role}) does not have permission for this action.` } });
      return;
    }

    const succeeded: string[] = [];
    const failed: { order_no: string; code: string; message: string }[] = [];

    for (const orderNo of order_nos) {
      try {
        await withTransaction(async (client) => {
          if (action === 'confirm') {
            await confirmOrderTx(client, orderNo, req.user!.id, {
              markPendingIfMissing: mode === 'mark_pending_if_missing',
            });
          } else if (action === 'release') {
            await releaseOrderTx(client, orderNo, req.user!.id, { releaseReadyOnly: true, confirmMaterialShort: true });
          } else if (action === 'hold') {
            if (!hold) throw new HttpError(422, 'validation_error', 'Hold details are required.');
            await holdOrderTx(client, orderNo, req.user!.id, hold);
          } else if (action === 'resume') {
            await resumeOrderTx(client, orderNo, req.user!.id, 'Resumed early');
          }
        });
        succeeded.push(orderNo);
      } catch (err) {
        if (err instanceof HttpError) {
          failed.push({ order_no: orderNo, code: err.code, message: err.message });
        } else {
          failed.push({ order_no: orderNo, code: 'error', message: 'Failed to process order.' });
        }
      }
    }

    res.json({ action, succeeded, failed });
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Export selected orders CSV (Section 10.1)
// ============================================================
ordersRouter.post('/orders/export.csv', requireCapability('order_view', 'view'), async (req, res, next) => {
  try {
    const orderNos = Array.isArray(req.body?.order_nos)
      ? req.body.order_nos.map((s: unknown) => String(s).trim()).filter(Boolean)
      : [];
    const params: unknown[] = [];
    let whereSql = 'o.is_active = true';
    if (orderNos.length > 0) {
      params.push(orderNos.map((n: string) => n.toUpperCase()));
      whereSql += ` AND UPPER(o.order_no) = ANY($1::text[])`;
    }
    const r = await query<Record<string, any>>(
      `SELECT o.order_no, c.code AS customer_code, c.name AS customer_name, o.customer_po_no,
              d.code AS division_code, o.order_date, o.confirmed_at, o.priority, o.order_type,
              o.status, o.earliest_possible_finish,
              (SELECT COUNT(*)::int FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS line_count,
              (SELECT MIN(ol.due_date) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS first_due_date,
              (SELECT COALESCE(SUM(ol.qty * COALESCE(ol.unit_price_paise, 0)), 0)::bigint FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS value_paise
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         JOIN divisions d ON d.id = o.division_id
        WHERE ${whereSql}
        ORDER BY o.order_date DESC, o.order_no DESC`,
      params,
    );
    const esc = (v: unknown) => {
      const s = v === null || v === undefined ? '' : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const todayIst = toIstDateOnly(new Date());
    const header = ['Order No', 'Customer Code', 'Customer', 'PO No', 'Division', 'Order Date', 'Confirmed Date', 'First Due', 'Predicted Finish', 'Days to Due', 'Health', 'Priority', 'Type', 'Lines', 'Status', 'Value INR'];
    const lines = [header.join(',')];
    for (const row of r.rows) {
      const firstDue = dateStr(row.first_due_date);
      const pred = dateStr(row.earliest_possible_finish);
      const h = deriveOrderHealth(String(row.status), firstDue, pred, todayIst);
      lines.push([
        row.order_no,
        row.customer_code,
        row.customer_name,
        row.customer_po_no || '',
        row.division_code,
        dateStr(row.order_date) || '',
        row.confirmed_at ? toIstDateOnly(new Date(row.confirmed_at)) : '',
        firstDue || '',
        pred || '',
        h.days_to_due ?? '',
        h.health,
        row.priority,
        row.order_type,
        row.line_count,
        row.status,
        (Number(row.value_paise || 0) / 100).toFixed(2),
      ].map(esc).join(','));
    }
    await writeAuditLog({
      userId: req.user!.id,
      entity: 'orders',
      entityId: orderNos.length > 0 ? orderNos.slice(0, 10).join(',') : 'all',
      action: 'Export',
      after: { count: r.rows.length },
    });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="orders_export.csv"');
    res.send(lines.join('\r\n'));
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Order List (Section 10.1)
// ============================================================
ordersRouter.get('/orders', requireCapability('order_view', 'view'), async (req, res, next) => {
  try {
    const search = String(req.query.search || '').trim();
    const statusRaw = String(req.query.status || '').trim();
    const statuses = statusRaw ? statusRaw.split(',').map((s) => s.trim()).filter(Boolean) : [];
    const priority = String(req.query.priority || '').trim();
    const orderType = String(req.query.order_type || '').trim();
    const divisionId = String(req.query.division_id || '').trim();
    const customerId = String(req.query.customer_id || '').trim();
    const pending = String(req.query.pending || '').trim();
    const healthFilter = String(req.query.health || '').trim();
    const orderFrom = String(req.query.order_from || '').trim();
    const orderTo = String(req.query.order_to || '').trim();
    const dueFrom = String(req.query.due_from || '').trim();
    const dueTo = String(req.query.due_to || '').trim();

    const params: unknown[] = [];
    const where: string[] = ['o.is_active = true'];
    if (search) {
      params.push(`%${search.toLowerCase()}%`);
      where.push(`(LOWER(o.order_no) LIKE $${params.length} OR LOWER(c.name) LIKE $${params.length} OR LOWER(COALESCE(o.customer_po_no, '')) LIKE $${params.length})`);
    }
    if (statuses.length > 0) {
      params.push(statuses);
      where.push(`o.status = ANY($${params.length}::text[])`);
    }
    if (priority) {
      params.push(priority);
      where.push(`o.priority = $${params.length}`);
    }
    if (orderType) {
      params.push(orderType);
      where.push(`o.order_type = $${params.length}`);
    }
    if (divisionId) {
      params.push(divisionId);
      where.push(`o.division_id = $${params.length}`);
    }
    if (customerId) {
      params.push(customerId);
      where.push(`o.customer_id = $${params.length}`);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(orderFrom)) {
      params.push(orderFrom);
      where.push(`o.order_date >= $${params.length}::date`);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(orderTo)) {
      params.push(orderTo);
      where.push(`o.order_date <= $${params.length}::date`);
    }

    const [liveId, defaultHoldKeep] = await Promise.all([
      getLiveScenarioId({ query }),
      getBooleanSetting({ query }, 'hold_keeps_slots', false),
    ]);
    const todayIst = toIstDateOnly(new Date());

    const r = await query<Record<string, any>>(
      `SELECT o.*, c.code AS customer_code, c.name AS customer_name, d.code AS division_code, d.name AS division_name,
              (SELECT COUNT(*)::int FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS line_count,
              (SELECT MIN(ol.due_date) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS first_due_date,
              (SELECT COALESCE(SUM(ol.qty * COALESCE(ol.unit_price_paise, 0)), 0)::bigint FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS value_paise,
              (SELECT COALESCE(BOOL_OR(ol.bom_pending), false) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS any_bom_pending,
              (SELECT COALESCE(BOOL_OR(ol.route_pending), false) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS any_route_pending,
              (SELECT COALESCE(BOOL_OR(ol.material_shortage_manual), false) FROM order_lines ol WHERE ol.order_id = o.id AND ol.is_active = true) AS any_mat_manual,
              (SELECT COUNT(*)::int FROM material_requirements mr JOIN jobs j ON j.id = mr.job_id JOIN order_lines ol ON ol.id = j.order_line_id WHERE ol.order_id = o.id AND mr.is_active = true AND mr.status = 'Short') AS mat_short_count,
              (SELECT COUNT(*)::int FROM operations op JOIN batches b ON b.id = op.batch_id JOIN jobs j ON j.id = b.job_id JOIN order_lines ol ON ol.id = j.order_line_id WHERE ol.order_id = o.id AND op.is_active = true AND op.status <> 'Cancelled') AS op_count,
              (SELECT COUNT(*)::int FROM operations op JOIN batches b ON b.id = op.batch_id JOIN jobs j ON j.id = b.job_id JOIN order_lines ol ON ol.id = j.order_line_id LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $${params.length + 1} AND os.is_active = true WHERE ol.order_id = o.id AND op.is_active = true AND op.status <> 'Cancelled' AND (os.planned_start IS NOT NULL OR op.status IN ('Scheduled','Ready','Running','Paused','Completed'))) AS planned_op_count
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         JOIN divisions d ON d.id = o.division_id
        WHERE ${where.join(' AND ')}`,
      [...params, liveId],
    );

    const healthRank: Record<string, number> = { Late: 0, 'At risk': 1, 'On track': 2, '—': 3 };

    const items = r.rows
      .map((row): Record<string, any> => {
        const flags: string[] = [];
        if (row.status === 'On hold') flags.push(formatHoldChipText(row.hold_until));
        if (row.any_bom_pending) flags.push('BOM pending');
        if (row.any_route_pending) flags.push('Route pending');
        if (row.any_mat_manual || Number(row.mat_short_count) > 0) flags.push('Material short');

        const planState = derivePlanState(
          Boolean(row.any_route_pending) && Number(row.op_count) === 0,
          Array.from({ length: Number(row.op_count || 0) }, (_, i) => ({
            status: i < Number(row.planned_op_count || 0) ? 'Scheduled' : 'Unscheduled',
            hasSchedule: i < Number(row.planned_op_count || 0),
          })),
        );

        const firstDue = dateStr(row.first_due_date);
        const predictedFinish = dateStr(row.earliest_possible_finish);
        const { health, days_to_due } = deriveOrderHealth(String(row.status), firstDue, predictedFinish, todayIst);

        return {
          ...row,
          order_date: dateStr(row.order_date),
          confirmed_at: row.confirmed_at ? new Date(row.confirmed_at).toISOString() : null,
          first_due_date: firstDue,
          earliest_possible_finish: predictedFinish,
          predicted_finish: predictedFinish,
          days_to_due,
          health,
          hold_until: row.hold_until ? new Date(row.hold_until).toISOString() : null,
          plan_state: planState,
          flags,
          has_material_short: Boolean(row.any_mat_manual) || Number(row.mat_short_count) > 0,
        };
      })
      .filter((item) => {
        if (dueFrom && (!item.first_due_date || item.first_due_date < dueFrom)) return false;
        if (dueTo && (!item.first_due_date || item.first_due_date > dueTo)) return false;
        if (healthFilter) {
          const allowedHealth = healthFilter.split(',').map((h) => h.trim()).filter(Boolean);
          if (allowedHealth.length > 0 && !allowedHealth.includes(item.health)) return false;
        }
        if (!pending) return true;
        if (pending === 'bom') return item.any_bom_pending;
        if (pending === 'route') return item.any_route_pending;
        if (pending === 'material') return item.has_material_short;
        if (pending === 'hold') return item.status === 'On hold';
        if (pending === 'any') return item.flags.length > 0;
        return true;
      })
      .sort((a, b) => {
        const hr = (healthRank[a.health] ?? 9) - (healthRank[b.health] ?? 9);
        if (hr !== 0) return hr;
        const ad = a.first_due_date || '9999-12-31';
        const bd = b.first_due_date || '9999-12-31';
        if (ad !== bd) return ad.localeCompare(bd);
        return String(b.order_no).localeCompare(String(a.order_no));
      });

    res.json({ items, default_hold_keeps_slots: defaultHoldKeep });
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Order Detail
// ============================================================
ordersRouter.get('/orders/:orderNo', requireCapability('order_view', 'view'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const oRes = await query(
      `SELECT o.*, c.code AS customer_code, c.name AS customer_name, d.code AS division_code, d.name AS division_name
         FROM orders o
         JOIN customers c ON c.id = o.customer_id
         JOIN divisions d ON d.id = o.division_id
        WHERE UPPER(o.order_no) = UPPER($1) AND o.is_active = true
        LIMIT 1`,
      [orderNo],
    );
    const order = oRes.rows[0];
    if (!order) {
      res.status(404).json({ error: { code: 'not_found', message: `Order ${orderNo} not found.` } });
      return;
    }

    const linesRes = await query(
      `SELECT ol.*, i.code AS item_code, i.name AS item_name, i.item_type, i.min_batch_qty,
              j.id AS job_id, j.job_no
         FROM order_lines ol
         JOIN items i ON i.id = ol.item_id
         LEFT JOIN jobs j ON j.order_line_id = ol.id AND j.is_active = true
        WHERE ol.order_id = $1 AND ol.is_active = true
        ORDER BY ol.line_no ASC`,
      [order.id],
    );

    const [liveId, defaultHoldKeep] = await Promise.all([
      getLiveScenarioId({ query }),
      getBooleanSetting({ query }, 'hold_keeps_slots', false),
    ]);
    const lines = await Promise.all(
      linesRes.rows.map(async (l) => {
        const [rOwner, bOwner, batchesRes, opsRes, matRes, stdRouteRes] = await Promise.all([
          resolveEffectiveRoutingOwner({ query }, l.id, l.item_id, order.order_type),
          resolveEffectiveBomOwner({ query }, l.id, l.item_id, order.order_type),
          l.job_id
            ? query(`SELECT * FROM batches WHERE job_id = $1 AND is_active = true ORDER BY batch_no ASC`, [l.job_id])
            : Promise.resolve({ rows: [] }),
          query<{ status: string; actual_start: Date | null; has_sched: boolean }>(
            `SELECT op.status, op.actual_start,
                    CASE WHEN os.planned_start IS NOT NULL AND os.planned_end IS NOT NULL THEN true ELSE false END AS has_sched
               FROM operations op
               JOIN batches b ON b.id = op.batch_id
               JOIN jobs j ON j.id = b.job_id
               LEFT JOIN operation_schedules os ON os.operation_id = op.id AND os.scenario_id = $2 AND os.is_active = true
              WHERE j.order_line_id = $1 AND op.is_active = true`,
            [l.id, liveId],
          ),
          l.job_id
            ? query<{ short_cnt: number }>(
                `SELECT COUNT(*)::int AS short_cnt FROM material_requirements WHERE job_id = $1 AND is_active = true AND status = 'Short'`,
                [l.job_id],
              )
            : Promise.resolve({ rows: [{ short_cnt: 0 }] }),
          query<{ cnt: number }>(
            `SELECT COUNT(*)::int AS cnt FROM routing_steps WHERE owner_type = 'Item' AND owner_id = $1 AND is_active = true`,
            [l.item_id],
          ),
        ]);

        const estRes = await query<{ est_hours: number }>(
          `SELECT ROUND(COALESCE(SUM(setup_min + run_min_per_unit * $3), 0) / 60.0, 2)::float8 AS est_hours
             FROM routing_steps WHERE owner_type = $1 AND owner_id = $2 AND is_active = true`,
          [rOwner.ownerType, rOwner.ownerId, Number(l.qty)],
        );

        const unstartedOpCount = opsRes.rows.filter((o) => !o.actual_start && !['Running', 'Paused', 'Completed', 'Cancelled'].includes(o.status)).length;

        return {
          ...l,
          qty: Number(l.qty),
          min_batch_qty: l.min_batch_qty !== null ? Number(l.min_batch_qty) : null,
          due_date: dateStr(l.due_date),
          bom_expected_date: dateStr(l.bom_expected_date),
          route_expected_date: dateStr(l.route_expected_date),
          routing_step_count: rOwner.stepCount,
          routing_owner_type: rOwner.ownerType,
          routing_est_hours: Number(estRes.rows[0]?.est_hours || 0),
          has_standard_routing: Number(stdRouteRes.rows[0]?.cnt || 0) > 0,
          bom_line_count: bOwner.lineCount,
          bom_owner_type: bOwner.ownerType,
          unstarted_op_count: unstartedOpCount,
          plan_state: derivePlanState(Boolean(l.route_pending), opsRes.rows.map((o) => ({ status: o.status, hasSchedule: o.has_sched }))),
          material_short_count: Number(matRes.rows[0]?.short_cnt || 0),
          batches: batchesRes.rows.map((b) => ({
            ...b,
            qty: Number(b.qty),
            due_date: dateStr(b.due_date),
          })),
        };
      }),
    );

    const eventsRes = await query(
      `SELECT fe.*, u.name AS set_by_name
         FROM order_flag_events fe
         LEFT JOIN users u ON u.id = fe.set_by
        WHERE fe.order_id = $1 AND fe.is_active = true
        ORDER BY fe.set_at DESC`,
      [order.id],
    );

    res.json({
      order: {
        ...order,
        order_date: dateStr(order.order_date),
        earliest_possible_finish: dateStr(order.earliest_possible_finish),
        hold_until: order.hold_until ? new Date(order.hold_until).toISOString() : null,
        hold_chip: order.status === 'On hold' ? formatHoldChipText(order.hold_until) : null,
        default_hold_keeps_slots: defaultHoldKeep,
      },
      lines,
      flag_events: eventsRes.rows,
    });
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Create / Update / Delete Draft Order
// ============================================================
ordersRouter.post('/orders', requireCapability('orders_edit', 'edit'), async (req, res, next) => {
  try {
    const parsed = createOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: {
          code: 'validation_error',
          message: parsed.error.issues[0]?.message || 'Invalid order details.',
          details: parsed.error.issues,
        },
      });
      return;
    }
    const d = parsed.data;
    const orderDate = d.order_date || toIstDateOnly(new Date());
    const year = Number(orderDate.slice(0, 4)) || new Date().getUTCFullYear();

    const created = await withTransaction(async (client) => {
      const orderNo = await allocateOrderNumber(client, year);
      const oIns = await client.query<{ id: string }>(
        `INSERT INTO orders (
           order_no, customer_id, customer_po_no, order_date, division_id, priority,
           status, advance_received_paise, remarks, order_type, created_by, updated_by
         )
         VALUES ($1, $2, $3, $4, $5, $6, 'Draft', $7, $8, $9, $10, $10)
         RETURNING id`,
        [
          orderNo, d.customer_id, d.customer_po_no || null, orderDate, d.division_id,
          d.priority, d.advance_received_paise, d.remarks || null, d.order_type, req.user!.id,
        ],
      );
      const orderId = oIns.rows[0].id;

      const lineIds: string[] = [];
      for (let i = 0; i < d.lines.length; i++) {
        const l = d.lines[i];
        const itemRes = await client.query<{ uom: string }>(`SELECT uom FROM items WHERE id = $1 AND is_active = true`, [l.item_id]);
        if (!itemRes.rows[0]) throw new HttpError(422, 'invalid_item', `Line ${i + 1}: item not found.`);
        const uom = itemRes.rows[0].uom;
        const insLine = await client.query<{ id: string }>(
          `INSERT INTO order_lines (
             order_id, line_no, item_id, qty, uom, due_date, unit_price_paise,
             status, delivery_mode, batch_size, batch_count,
             bom_pending, bom_pending_source, bom_pending_note, bom_expected_date, bom_pending_since,
             route_pending, route_pending_source, route_pending_note, route_expected_date, route_pending_since,
             created_by, updated_by
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, 'Draft', $8, $9, $10,
                   $11, $12, $13, $14, $15,
                   $16, $17, $18, $19, $20,
                   $21, $21)
           RETURNING id`,
          [
            orderId, i + 1, l.item_id, l.qty, uom, l.due_date, l.unit_price_paise ?? null,
            l.delivery_mode, l.batch_size ?? null, l.batch_count ?? null,
            Boolean(l.bom_pending), l.bom_pending ? 'manual' : null, l.bom_pending_note || null, l.bom_expected_date || null, l.bom_pending ? new Date() : null,
            Boolean(l.route_pending), l.route_pending ? 'manual' : null, l.route_pending_note || null, l.route_expected_date || null, l.route_pending ? new Date() : null,
            req.user!.id,
          ],
        );
        lineIds.push(insLine.rows[0].id);
      }

      await writeAuditLog(
        { userId: req.user!.id, entity: 'order', entityId: orderNo, action: 'Create', after: { order_no: orderNo, order_type: d.order_type, lines: d.lines.length } },
        client,
      );
      return { id: orderId, order_no: orderNo, line_ids: lineIds };
    });

    res.status(201).json(created);
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.patch('/orders/:orderNo', requireCapability('orders_edit', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const parsed = updateOrderSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid update payload.' } });
      return;
    }
    const d = parsed.data;

    await withTransaction(async (client) => {
      const oRes = await client.query<{
        id: string;
        status: string;
        order_type: string;
        customer_id: string;
        order_date: Date | string;
        division_id: string;
      }>(
        `SELECT id, status, order_type, customer_id, order_date, division_id
           FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
        [orderNo],
      );
      const order = oRes.rows[0];
      if (!order) throw new HttpError(404, 'not_found', `Order ${orderNo} not found.`);
      if (['Closed', 'Cancelled', 'Despatched'].includes(order.status)) {
        throw new HttpError(409, 'order_locked', `Orders in status ${order.status} cannot be edited.`);
      }

      const existingLinesRes = await client.query<{
        id: string;
        item_id: string;
        qty: string;
        unit_price_paise: number | null;
      }>(
        `SELECT id, item_id, qty, unit_price_paise FROM order_lines WHERE order_id = $1 AND is_active = true`,
        [order.id],
      );

      const editCheck = checkOrderEditableFields(
        {
          status: order.status,
          customer_id: order.customer_id,
          order_date: dateStr(order.order_date) || '',
          division_id: order.division_id,
          order_type: order.order_type,
          lines: existingLinesRes.rows.map((l) => ({
            id: l.id,
            item_id: l.item_id,
            qty: Number(l.qty),
            unit_price_paise: l.unit_price_paise !== null ? Number(l.unit_price_paise) : null,
          })),
        },
        d,
      );
      if (!editCheck.ok) {
        throw new HttpError(422, 'field_locked', editCheck.message);
      }

      const nextType = d.order_type || order.order_type;
      const typeChanged = order.status === 'Draft' && nextType !== order.order_type;

      await client.query(
        `UPDATE orders
            SET customer_id = COALESCE($2, customer_id),
                customer_po_no = CASE WHEN $3::boolean THEN $4 ELSE customer_po_no END,
                order_date = COALESCE($5, order_date),
                division_id = COALESCE($6, division_id),
                priority = COALESCE($7, priority),
                order_type = $8,
                advance_received_paise = COALESCE($9, advance_received_paise),
                remarks = CASE WHEN $10::boolean THEN $11 ELSE remarks END,
                updated_at = now(),
                updated_by = $12
          WHERE id = $1`,
        [
          order.id,
          d.customer_id ?? null,
          d.customer_po_no !== undefined,
          d.customer_po_no ?? null,
          d.order_date ?? null,
          d.division_id ?? null,
          d.priority ?? null,
          nextType,
          d.advance_received_paise ?? null,
          d.remarks !== undefined,
          d.remarks ?? null,
          req.user!.id,
        ],
      );

      if (typeChanged && existingLinesRes.rows.length > 0) {
        const lineIds = existingLinesRes.rows.map((l) => l.id);
        await client.query(`UPDATE routing_steps SET is_active = false, updated_at = now(), updated_by = $2 WHERE owner_type = 'OrderLine' AND owner_id = ANY($1::uuid[]) AND is_active = true`, [lineIds, req.user!.id]);
        await client.query(`UPDATE routing_links SET is_active = false, updated_at = now(), updated_by = $2 WHERE owner_type = 'OrderLine' AND owner_id = ANY($1::uuid[]) AND is_active = true`, [lineIds, req.user!.id]);
        await client.query(`UPDATE step_crew SET is_active = false, updated_at = now(), updated_by = $2 WHERE owner_type = 'OrderLine' AND owner_id = ANY($1::uuid[]) AND is_active = true`, [lineIds, req.user!.id]);
        await client.query(`UPDATE bom_lines SET is_active = false, updated_at = now(), updated_by = $2 WHERE owner_type = 'OrderLine' AND owner_id = ANY($1::uuid[]) AND is_active = true`, [lineIds, req.user!.id]);
      }

      if (d.lines) {
        const keepIds = new Set(d.lines.filter((l) => l.id).map((l) => l.id!));
        // Only soft-delete removed lines on Draft orders
        if (order.status === 'Draft') {
          await client.query(
            `UPDATE order_lines SET is_active = false, updated_at = now(), updated_by = $2
              WHERE order_id = $1 AND is_active = true AND NOT (id = ANY($3::uuid[]))`,
            [order.id, req.user!.id, [...keepIds]],
          );
        }
        for (let i = 0; i < d.lines.length; i++) {
          const l = d.lines[i];
          const itemRes = await client.query<{ uom: string }>(`SELECT uom FROM items WHERE id = $1 AND is_active = true`, [l.item_id]);
          if (!itemRes.rows[0]) throw new HttpError(422, 'invalid_item', `Line ${i + 1}: item not found.`);
          const uom = itemRes.rows[0].uom;
          if (l.id) {
            await client.query(
              `UPDATE order_lines
                  SET line_no = $2, item_id = $3, qty = $4, uom = $5, due_date = $6,
                      unit_price_paise = $7, delivery_mode = $8, batch_size = $9, batch_count = $10,
                      updated_at = now(), updated_by = $11
                WHERE id = $1 AND order_id = $12`,
              [
                l.id, i + 1, l.item_id, l.qty, uom, l.due_date, l.unit_price_paise ?? null,
                l.delivery_mode, l.batch_size ?? null, l.batch_count ?? null, req.user!.id, order.id,
              ],
            );
          } else {
            await client.query(
              `INSERT INTO order_lines (
                 order_id, line_no, item_id, qty, uom, due_date, unit_price_paise,
                 status, delivery_mode, batch_size, batch_count, created_by, updated_by
               )
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)`,
              [
                order.id, i + 1, l.item_id, l.qty, uom, l.due_date, l.unit_price_paise ?? null,
                order.status === 'Draft' ? 'Draft' : 'Confirmed', l.delivery_mode, l.batch_size ?? null, l.batch_count ?? null, req.user!.id,
              ],
            );
          }
        }
      }

      await writeAuditLog(
        { userId: req.user!.id, entity: 'order', entityId: orderNo, action: 'Update', after: { order_type: nextType, type_changed: typeChanged, lines: d.lines?.length } },
        client,
      );
    });

    res.json({ ok: true, order_no: orderNo });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.delete('/orders/:orderNo', requireCapability('orders_edit', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    await withTransaction(async (client) => {
      const oRes = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
        [orderNo],
      );
      const order = oRes.rows[0];
      if (!order) throw new HttpError(404, 'not_found', `Order ${orderNo} not found.`);
      if (order.status !== 'Draft') {
        throw new HttpError(409, 'delete_blocked', 'Only Draft orders can be deleted. Use Cancel instead.');
      }
      await client.query(`UPDATE order_lines SET is_active = false, updated_at = now(), updated_by = $2 WHERE order_id = $1`, [order.id, req.user!.id]);
      await client.query(`UPDATE orders SET is_active = false, updated_at = now(), updated_by = $2 WHERE id = $1`, [order.id, req.user!.id]);
      // Order number counter is NEVER decremented — numbers are never reused.
      await writeAuditLog({ userId: req.user!.id, entity: 'order', entityId: orderNo, action: 'Delete', before: { status: 'Draft' } }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

// ============================================================
// Lifecycle Transitions (Confirm, Release, Hold, Resume, Cancel)
// ============================================================
ordersRouter.post('/orders/:orderNo/confirm', requireCapability('order_confirm', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const markPending = Boolean(req.body?.mark_pending_if_missing);
    const result = await withTransaction((client) => confirmOrderTx(client, orderNo, req.user!.id, { markPendingIfMissing: markPending }));
    res.json(result);
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.post('/orders/:orderNo/release', requireCapability('order_control', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const result = await withTransaction((client) =>
      releaseOrderTx(client, orderNo, req.user!.id, {
        releaseReadyOnly: Boolean(req.body?.release_ready_only),
        confirmMaterialShort: Boolean(req.body?.confirm_material_short),
      }),
    );
    res.json(result);
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.post('/orders/:orderNo/hold', requireCapability('hold_resume', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const result = await withTransaction((client) =>
      holdOrderTx(client, orderNo, req.user!.id, {
        reason: String(req.body?.reason || ''),
        note: req.body?.note ?? null,
        hold_until: req.body?.hold_until ?? null,
        keep_slots: typeof req.body?.keep_slots === 'boolean' ? req.body.keep_slots : undefined,
      }),
    );
    res.json(result);
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.patch('/orders/:orderNo/hold', requireCapability('hold_resume', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const result = await withTransaction((client) =>
      updateHoldTx(client, orderNo, req.user!.id, {
        reason: req.body?.reason,
        note: req.body?.note,
        hold_until: req.body?.hold_until,
      }),
    );
    res.json(result);
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.post('/orders/:orderNo/resume', requireCapability('hold_resume', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const result = await withTransaction((client) => resumeOrderTx(client, orderNo, req.user!.id, 'Resumed early'));
    res.json(result);
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.post('/orders/:orderNo/cancel', requireCapability('order_control', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const result = await withTransaction((client) => cancelOrderTx(client, orderNo, req.user!.id));
    res.json(result);
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

// ============================================================
// Batches (Section 25.2 / 25.3 / R15 / T35)
// ============================================================
ordersRouter.get('/orders/:orderNo/lines/:lineId/batches', requireCapability('order_view', 'view'), async (req, res, next) => {
  try {
    const { orderNo, lineId } = req.params;
    const lineRes = await query<{ id: string; qty: string; uom: string; due_date: Date | string; delivery_mode: string; batch_size: string | null; batch_count: number | null; min_batch_qty: string | null; order_status: string }>(
      `SELECT ol.id, ol.qty, ol.uom, ol.due_date, ol.delivery_mode, ol.batch_size, ol.batch_count, i.min_batch_qty, o.status AS order_status
         FROM order_lines ol
         JOIN orders o ON o.id = ol.order_id
         JOIN items i ON i.id = ol.item_id
        WHERE ol.id = $1 AND UPPER(o.order_no) = UPPER($2) AND ol.is_active = true`,
      [lineId, orderNo],
    );
    const line = lineRes.rows[0];
    if (!line) {
      res.status(404).json({ error: { code: 'not_found', message: 'Order line not found.' } });
      return;
    }
    const batchesRes = await query(
      `SELECT b.id, b.batch_no, b.batch_code, b.qty, b.due_date, b.status
         FROM batches b JOIN jobs j ON j.id = b.job_id
        WHERE j.order_line_id = $1 AND b.is_active = true
        ORDER BY b.batch_no ASC`,
      [lineId],
    );
    const items = batchesRes.rows.length > 0
      ? batchesRes.rows.map((b) => ({
          id: b.id,
          batch_no: Number(b.batch_no),
          batch_code: b.batch_code,
          qty: Number(b.qty),
          due_date: dateStr(b.due_date)!,
          status: b.status,
        }))
      : [{ batch_no: 1, batch_code: 'B1', qty: Number(line.qty), due_date: dateStr(line.due_date)!, status: 'Planned' }];
    res.json({
      line_qty: Number(line.qty),
      uom: line.uom,
      line_due_date: dateStr(line.due_date),
      delivery_mode: line.delivery_mode,
      batch_size: line.batch_size !== null ? Number(line.batch_size) : null,
      batch_count: line.batch_count,
      min_batch_qty: line.min_batch_qty !== null ? Number(line.min_batch_qty) : null,
      order_status: line.order_status,
      batches: items,
    });
  } catch (err) {
    next(err);
  }
});

ordersRouter.put('/orders/:orderNo/lines/:lineId/batches', requireCapability('plan_batches', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const lineId = String(req.params.lineId);
    const schema = z.object({
      delivery_mode: z.enum(DELIVERY_MODES).default('Custom schedule'),
      batch_size: z.coerce.number().positive().nullable().optional(),
      batch_count: z.coerce.number().int().min(1).max(100).nullable().optional(),
      batches: z.array(z.object({
        batch_no: z.coerce.number().int().min(1),
        qty: z.coerce.number(),
        due_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      })).min(1),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid batches.' } });
      return;
    }

    const lineRes = await query<{ qty: string; min_batch_qty: string | null }>(
      `SELECT ol.qty, i.min_batch_qty FROM order_lines ol JOIN orders o ON o.id = ol.order_id JOIN items i ON i.id = ol.item_id
        WHERE ol.id = $1 AND UPPER(o.order_no) = UPPER($2) AND ol.is_active = true`,
      [lineId, orderNo],
    );
    const line = lineRes.rows[0];
    if (!line) {
      res.status(404).json({ error: { code: 'not_found', message: 'Order line not found.' } });
      return;
    }
    const drafts: BatchDraft[] = parsed.data.batches.map((b, i) => ({
      batch_no: i + 1,
      qty: Number(b.qty),
      due_date: b.due_date,
    }));
    const errs = validateBatches(drafts, Number(line.qty), line.min_batch_qty ? Number(line.min_batch_qty) : null);
    if (errs.length > 0) {
      res.status(422).json({ error: { code: 'batch_invalid', message: errs[0], details: errs } });
      return;
    }

    await withTransaction((client) =>
      saveOrderBatchesTx(
        client, orderNo, lineId, drafts, parsed.data.delivery_mode as DeliveryMode,
        parsed.data.batch_size ?? null, parsed.data.batch_count ?? null, req.user!.id,
      ),
    );
    const latestDue = drafts.reduce((max, b) => (b.due_date > max ? b.due_date : max), drafts[0].due_date);
    res.json({ ok: true, line_due_date: latestDue });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

// ============================================================
// Copy Routing / Copy BOM to OrderLine (Section 22.1 / 24.7)
// ============================================================
ordersRouter.post('/orders/:orderNo/lines/:lineId/copy-routing', requireCapability('custom_routing_bom', 'edit'), async (req, res, next) => {
  try {
    const schema = z.object({
      source: z.enum(['item_standard', 'template', 'blank']),
      template_id: z.string().uuid().nullable().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid copy routing source.' } });
      return;
    }
    const check = await query<{ id: string }>(
      `SELECT ol.id FROM order_lines ol JOIN orders o ON o.id = ol.order_id WHERE ol.id = $1 AND UPPER(o.order_no) = UPPER($2) AND ol.is_active = true`,
      [String(req.params.lineId), String(req.params.orderNo)],
    );
    if (!check.rows[0]) {
      res.status(404).json({ error: { code: 'not_found', message: 'Order line not found for this order.' } });
      return;
    }
    const out = await withTransaction((client) =>
      copyRoutingToOrderLine(client, String(req.params.lineId), parsed.data.source, parsed.data.template_id ?? null, req.user!.id),
    );
    res.json({ ok: true, ...out });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.post('/orders/:orderNo/lines/:lineId/copy-bom', requireCapability('custom_routing_bom', 'edit'), async (req, res, next) => {
  try {
    const check = await query<{ id: string }>(
      `SELECT ol.id FROM order_lines ol JOIN orders o ON o.id = ol.order_id WHERE ol.id = $1 AND UPPER(o.order_no) = UPPER($2) AND ol.is_active = true`,
      [String(req.params.lineId), String(req.params.orderNo)],
    );
    if (!check.rows[0]) {
      res.status(404).json({ error: { code: 'not_found', message: 'Order line not found for this order.' } });
      return;
    }
    const out = await withTransaction((client) =>
      copyBomFromItemToOrderLine(client, String(req.params.lineId), req.user!.id),
    );
    res.json({ ok: true, ...out });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

// ============================================================
// Check Earliest Date (Section 10.2) — dry run, NEVER saves
// ============================================================
ordersRouter.post('/orders/:orderNo/check-earliest', requireCapability('orders_edit', 'edit'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    let priority = String(req.body?.priority || 'Normal');
    let lines: { item_id: string; qty: number; due_date: string }[] = Array.isArray(req.body?.lines) ? req.body.lines : [];
    let orderId: string | undefined;

    if (orderNo !== 'new' && lines.length === 0) {
      const oRes = await query<{ id: string; priority: string }>(
        `SELECT id, priority FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
        [orderNo],
      );
      if (oRes.rows[0]) {
        orderId = oRes.rows[0].id;
        priority = oRes.rows[0].priority;
        const lRes = await query<{ item_id: string; qty: string; due_date: Date | string }>(
          `SELECT item_id, qty, due_date FROM order_lines WHERE order_id = $1 AND is_active = true ORDER BY line_no`,
          [orderId],
        );
        lines = lRes.rows.map((l) => ({ item_id: l.item_id, qty: Number(l.qty), due_date: dateStr(l.due_date)! }));
      }
    }

    const result = await checkEarliestDateForOrder({ orderId, priority, lines });
    if (orderId && result.earliest_finish) {
      await query(
        `UPDATE orders SET earliest_possible_finish = $2, earliest_limiting = $3, earliest_checked_at = now() WHERE id = $1`,
        [orderId, result.earliest_finish, result.limiting_factor],
      );
    }
    res.json(result);
  } catch (err) {
    next(err);
  }
});

// ============================================================
// Flags Popover & Manual/Auto Controls (Section 30.4 / 30.14)
// ============================================================
ordersRouter.get('/orders/:orderNo/flags', requireCapability('order_view', 'view'), async (req, res, next) => {
  try {
    const orderNo = String(req.params.orderNo);
    const oRes = await query(
      `SELECT id, order_no, status, hold_reason, hold_note, hold_until, hold_keeps_slots, held_at
         FROM orders WHERE UPPER(order_no) = UPPER($1) AND is_active = true`,
      [orderNo],
    );
    const order = oRes.rows[0];
    if (!order) {
      res.status(404).json({ error: { code: 'not_found', message: `Order ${orderNo} not found.` } });
      return;
    }
    const [linesRes, eventsRes, defaultHoldKeep] = await Promise.all([
      query(
        `SELECT ol.id, ol.line_no, i.code AS item_code, i.name AS item_name,
                ol.bom_pending, ol.bom_pending_source, ol.bom_pending_note, ol.bom_expected_date, ol.bom_pending_since,
                ol.route_pending, ol.route_pending_source, ol.route_pending_note, ol.route_expected_date, ol.route_pending_since,
                ol.material_shortage_manual, ol.material_shortage_note, ol.material_shortage_expected_date,
                (SELECT COUNT(*)::int FROM material_requirements mr JOIN jobs j ON j.id = mr.job_id WHERE j.order_line_id = ol.id AND mr.is_active = true AND mr.status = 'Short') AS auto_mat_short_count
           FROM order_lines ol JOIN items i ON i.id = ol.item_id
          WHERE ol.order_id = $1 AND ol.is_active = true ORDER BY ol.line_no`,
        [order.id],
      ),
      query(
        `SELECT fe.*, u.name AS set_by_name
           FROM order_flag_events fe LEFT JOIN users u ON u.id = fe.set_by
          WHERE fe.order_id = $1 AND fe.is_active = true ORDER BY fe.set_at DESC`,
        [order.id],
      ),
      getBooleanSetting({ query }, 'hold_keeps_slots', false),
    ]);
    res.json({ order: { ...order, default_hold_keeps_slots: defaultHoldKeep }, lines: linesRes.rows, events: eventsRes.rows });
  } catch (err) {
    next(err);
  }
});

ordersRouter.post('/order-lines/:id/flags/bom-pending', requireCapability('flags_bom_route', 'edit'), async (req, res, next) => {
  try {
    const lineId = String(req.params.id);
    const active = Boolean(req.body?.active);
    const note = req.body?.note ? String(req.body.note).slice(0, 200) : null;
    const expectedDate = req.body?.expected_date || null;
    if (active) {
      const dateCheck = validatePendingExpectedDate(expectedDate);
      if (!dateCheck.ok) {
        res.status(422).json({ error: { code: 'invalid_expected_date', message: dateCheck.message } });
        return;
      }
    }

    await withTransaction(async (client) => {
      const r = await client.query<{ id: string; order_id: string; order_type: string; item_id: string; bom_pending: boolean; bom_pending_source: string | null }>(
        `SELECT ol.id, ol.order_id, o.order_type, ol.item_id, ol.bom_pending, ol.bom_pending_source
           FROM order_lines ol JOIN orders o ON o.id = ol.order_id
          WHERE ol.id = $1 AND ol.is_active = true`,
        [lineId],
      );
      const line = r.rows[0];
      if (!line) throw new HttpError(404, 'not_found', 'Order line not found.');

      if (!active && line.bom_pending && line.bom_pending_source === 'auto') {
        const bOwner = await resolveEffectiveBomOwner(client, lineId, line.item_id, line.order_type);
        if (bOwner.lineCount === 0) {
          throw new HttpError(422, 'cannot_clear_auto_bom', 'Define the BOM to clear this.');
        }
      }

      if (active) {
        await client.query(
          `UPDATE order_lines SET bom_pending = true, bom_pending_source = 'manual', bom_pending_note = $2, bom_expected_date = $3, bom_pending_since = COALESCE(bom_pending_since, now()), updated_at = now(), updated_by = $4 WHERE id = $1`,
          [lineId, note, expectedDate, req.user!.id],
        );
        await client.query(
          `INSERT INTO order_flag_events (order_id, order_line_id, flag, source, set_by, note, expected_date, created_by, updated_by)
           VALUES ($1, $2, 'bom_pending', 'manual', $3, $4, $5, $3, $3)`,
          [line.order_id, lineId, req.user!.id, note, expectedDate],
        );
      } else {
        await client.query(
          `UPDATE order_lines SET bom_pending = false, bom_pending_source = NULL, bom_pending_note = NULL, bom_expected_date = NULL, bom_pending_since = NULL, updated_at = now(), updated_by = $2 WHERE id = $1`,
          [lineId, req.user!.id],
        );
        await client.query(
          `UPDATE order_flag_events SET cleared_at = now(), end_reason = 'Cleared manually', updated_at = now(), updated_by = $2
            WHERE order_line_id = $1 AND flag = 'bom_pending' AND cleared_at IS NULL AND is_active = true`,
          [lineId, req.user!.id],
        );
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'order_flag', entityId: lineId, action: 'Update', after: { flag: 'bom_pending', active, note, expectedDate } }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.post('/order-lines/:id/flags/route-pending', requireCapability('flags_bom_route', 'edit'), async (req, res, next) => {
  try {
    const lineId = String(req.params.id);
    const active = Boolean(req.body?.active);
    const note = req.body?.note ? String(req.body.note).slice(0, 200) : null;
    const expectedDate = req.body?.expected_date || null;
    const confirmRemoveOps = Boolean(req.body?.confirm_remove_ops);
    if (active) {
      const dateCheck = validatePendingExpectedDate(expectedDate);
      if (!dateCheck.ok) {
        res.status(422).json({ error: { code: 'invalid_expected_date', message: dateCheck.message } });
        return;
      }
    }

    await withTransaction(async (client) => {
      const r = await client.query<{ id: string; order_id: string; order_type: string; item_id: string; route_pending: boolean; route_pending_source: string | null }>(
        `SELECT ol.id, ol.order_id, o.order_type, ol.item_id, ol.route_pending, ol.route_pending_source
           FROM order_lines ol JOIN orders o ON o.id = ol.order_id
          WHERE ol.id = $1 AND ol.is_active = true`,
        [lineId],
      );
      const line = r.rows[0];
      if (!line) throw new HttpError(404, 'not_found', 'Order line not found.');

      if (!active && line.route_pending && line.route_pending_source === 'auto') {
        const rOwner = await resolveEffectiveRoutingOwner(client, lineId, line.item_id, line.order_type);
        if (rOwner.stepCount === 0) {
          throw new HttpError(422, 'cannot_clear_auto_route', 'Define the routing to clear this.');
        }
      }

      if (active) {
        const liveId = await getLiveScenarioId(client);
        const unstartedRes = await client.query<{ op_id: string }>(
          `SELECT op.id AS op_id
             FROM operations op
             JOIN batches b ON b.id = op.batch_id
             JOIN jobs j ON j.id = b.job_id
            WHERE j.order_line_id = $1
              AND op.is_active = true
              AND op.actual_start IS NULL
              AND op.status IN ('Scheduled', 'Ready')`,
          [lineId],
        );
        const unstartedCount = unstartedRes.rows.length;
        if (unstartedCount > 0 && !confirmRemoveOps) {
          throw new HttpError(
            409,
            'confirm_remove_ops',
            `${unstartedCount} unstarted operations will be removed from the plan. Continue?`,
            { unstarted_op_count: unstartedCount },
          );
        }
        if (unstartedCount > 0) {
          const opIds = unstartedRes.rows.map((row) => row.op_id);
          if (liveId) {
            await client.query(
              `UPDATE operation_schedules SET is_active = false, updated_at = now(), updated_by = $2
                WHERE operation_id = ANY($1::uuid[]) AND scenario_id = $3 AND is_active = true`,
              [opIds, req.user!.id, liveId],
            );
          }
          await client.query(
            `UPDATE operations SET status = 'Unscheduled', updated_at = now(), updated_by = $2
              WHERE id = ANY($1::uuid[])`,
            [opIds, req.user!.id],
          );
        }

        await client.query(
          `UPDATE order_lines SET route_pending = true, route_pending_source = 'manual', route_pending_note = $2, route_expected_date = $3, route_pending_since = COALESCE(route_pending_since, now()), updated_at = now(), updated_by = $4 WHERE id = $1`,
          [lineId, note, expectedDate, req.user!.id],
        );
        await client.query(
          `INSERT INTO order_flag_events (order_id, order_line_id, flag, source, set_by, note, expected_date, created_by, updated_by)
           VALUES ($1, $2, 'route_pending', 'manual', $3, $4, $5, $3, $3)`,
          [line.order_id, lineId, req.user!.id, note, expectedDate],
        );
      } else {
        await client.query(
          `UPDATE order_lines SET route_pending = false, route_pending_source = NULL, route_pending_note = NULL, route_expected_date = NULL, route_pending_since = NULL, updated_at = now(), updated_by = $2 WHERE id = $1`,
          [lineId, req.user!.id],
        );
        await client.query(
          `UPDATE order_flag_events SET cleared_at = now(), end_reason = 'Cleared manually', updated_at = now(), updated_by = $2
            WHERE order_line_id = $1 AND flag = 'route_pending' AND cleared_at IS NULL AND is_active = true`,
          [lineId, req.user!.id],
        );
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'order_flag', entityId: lineId, action: 'Update', after: { flag: 'route_pending', active, note, expectedDate } }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

ordersRouter.post('/order-lines/:id/flags/material', requireCapability('flags_material', 'edit'), async (req, res, next) => {
  try {
    const lineId = String(req.params.id);
    const active = Boolean(req.body?.active);
    const note = req.body?.note ? String(req.body.note).slice(0, 200) : null;
    const expectedDate = req.body?.expected_date || null;
    if (active) {
      const dateCheck = validatePendingExpectedDate(expectedDate);
      if (!dateCheck.ok) {
        res.status(422).json({ error: { code: 'invalid_expected_date', message: dateCheck.message } });
        return;
      }
    }

    await withTransaction(async (client) => {
      const r = await client.query<{ id: string; order_id: string; material_shortage_manual: boolean }>(
        `SELECT id, order_id, material_shortage_manual FROM order_lines WHERE id = $1 AND is_active = true`,
        [lineId],
      );
      const line = r.rows[0];
      if (!line) throw new HttpError(404, 'not_found', 'Order line not found.');

      if (!active && !line.material_shortage_manual) {
        const shortRes = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM material_requirements mr JOIN jobs j ON j.id = mr.job_id
            WHERE j.order_line_id = $1 AND mr.is_active = true AND mr.status = 'Short'`,
          [lineId],
        );
        if (Number(shortRes.rows[0]?.cnt || 0) > 0) {
          throw new HttpError(422, 'cannot_clear_auto_material', 'Stock is short. Request purchase or wait for receipt.');
        }
      }

      await client.query(
        `UPDATE order_lines SET material_shortage_manual = $2, material_shortage_note = $3, material_shortage_expected_date = $4, updated_at = now(), updated_by = $5 WHERE id = $1`,
        [lineId, active, active ? note : null, active ? expectedDate : null, req.user!.id],
      );
      if (active) {
        await client.query(
          `INSERT INTO order_flag_events (order_id, order_line_id, flag, source, set_by, note, expected_date, created_by, updated_by)
           VALUES ($1, $2, 'material_short', 'manual', $3, $4, $5, $3, $3)`,
          [line.order_id, lineId, req.user!.id, note, expectedDate],
        );
      } else {
        await client.query(
          `UPDATE order_flag_events SET cleared_at = now(), end_reason = 'Cleared manually', updated_at = now(), updated_by = $2
            WHERE order_line_id = $1 AND flag = 'material_short' AND cleared_at IS NULL AND is_active = true`,
          [lineId, req.user!.id],
        );
      }
      await writeAuditLog({ userId: req.user!.id, entity: 'order_flag', entityId: lineId, action: 'Update', after: { flag: 'material_short', active, note, expectedDate } }, client);
    });
    res.json({ ok: true });
  } catch (err) {
    if (sendHttpError(res, err)) return;
    next(err);
  }
});

// Keep exported helper referenced for tests / internal sync
export { ensureJobAndBatches, syncOrderLineArtifacts };
