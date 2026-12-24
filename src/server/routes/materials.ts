import { Router } from 'express';
import multer from 'multer';
import ExcelJS from 'exceljs';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { writeAuditLog } from '../audit.js';
import { HttpError, getNumberSetting } from '../orders/service.js';
import { refreshTimePhasedMaterials, generatePurchaseRequestNoTx } from '../stage5/service.js';
import { scanWorkbookForMacros } from '../import/importer.js';
import { ALERT_MESSAGES } from '../../shared/stage5.js';
import { toIstDateOnly } from '../../shared/orders.js';
import { formatIstDateTimeShort } from '../../shared/planning.js';

export const materialsRouter = Router();
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024 } });

materialsRouter.use('/materials', requireAuth, requireCsrf);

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

async function validateMaterialUpload(file: Express.Multer.File): Promise<string | null> {
  const lower = (file.originalname || '').toLowerCase();
  if (!lower.endsWith('.xlsx') && !lower.endsWith('.csv') && !lower.endsWith('.xlsm') && !lower.endsWith('.xlsb') && !lower.endsWith('.xltm')) {
    return 'Only .xlsx or .csv files are allowed.';
  }
  return scanWorkbookForMacros(file.buffer, file.originalname || '');
}

// ============================================================
// 11.1 Materials overview (time-phased R8)
// ============================================================
materialsRouter.get('/materials/overview', requireCapability('materials', 'view'), async (req, res, next) => {
  try {
    const statusFilter = String(req.query.status || '').trim();
    const divisionId = String(req.query.division_id || '').trim();
    const search = String(req.query.search || '').trim().toLowerCase();

    const calc = await refreshTimePhasedMaterials({ query }, new Date(), false);
    const itemsRes = await query<{
      id: string; code: string; name: string; uom: string; item_type: string;
    }>(
      `SELECT DISTINCT i.id, i.code, i.name, i.uom, i.item_type
         FROM items i
        WHERE i.is_active = true
          AND (i.item_type IN ('RM', 'SFG')
               OR EXISTS (SELECT 1 FROM stock_balances sb WHERE sb.item_id = i.id AND sb.is_active = true)
               OR EXISTS (SELECT 1 FROM material_requirements mr WHERE mr.rm_item_id = i.id AND mr.is_active = true))
        ORDER BY i.code`,
    );

    let allowedByDivision: Set<string> | null = null;
    if (divisionId) {
      const divRes = await query<{ rm_item_id: string }>(
        `SELECT DISTINCT mr.rm_item_id
           FROM material_requirements mr
           JOIN jobs j ON j.id = mr.job_id
           JOIN order_lines ol ON ol.id = j.order_line_id
           JOIN orders o ON o.id = ol.order_id
          WHERE mr.is_active = true AND o.division_id = $1`,
        [divisionId],
      );
      allowedByDivision = new Set(divRes.rows.map((r) => r.rm_item_id));
    }

    const rows = itemsRes.rows
      .filter((it) => (!allowedByDivision || allowedByDivision.has(it.id)))
      .filter((it) => (!search || it.code.toLowerCase().includes(search) || it.name.toLowerCase().includes(search)))
      .map((it) => {
        const s = calc.summaryByItem.get(it.id);
        return {
          item_id: it.id,
          code: it.code,
          name: it.name,
          uom: it.uom,
          item_type: it.item_type,
          on_hand: s?.on_hand ?? 0,
          reserved: s?.reserved ?? 0,
          available: s?.available ?? 0,
          incoming: s?.incoming ?? 0,
          required_next_7: s?.required_next_7 ?? 0,
          required_next_28: s?.required_next_28 ?? 0,
          projected_28d: s?.projected_28d ?? 0,
          first_shortage_date: s?.first_shortage_date ?? null,
          days_of_cover: s?.days_of_cover ?? null,
          status: s?.status ?? 'OK',
        };
      })
      .filter((r) => (!statusFilter || r.status === statusFilter));

    res.json({ items: rows, today: calc.today });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 11.1 Export CSV
// ============================================================
materialsRouter.get('/materials/export.csv', requireCapability('materials', 'view'), async (req, res, next) => {
  try {
    const calc = await refreshTimePhasedMaterials({ query }, new Date(), false);
    const itemsRes = await query<{ id: string; code: string; name: string; uom: string }>(
      `SELECT id, code, name, uom FROM items WHERE is_active = true ORDER BY code`,
    );
    const header = 'item_code,name,uom,on_hand,reserved,available,incoming,req_7d,req_28d,projected_28d,first_shortage_date,days_of_cover,status';
    const lines = itemsRes.rows.map((it) => {
      const s = calc.summaryByItem.get(it.id);
      return [
        it.code, it.name, it.uom,
        s?.on_hand ?? 0, s?.reserved ?? 0, s?.available ?? 0, s?.incoming ?? 0,
        s?.required_next_7 ?? 0, s?.required_next_28 ?? 0, s?.projected_28d ?? 0,
        s?.first_shortage_date ?? '', s?.days_of_cover ?? '', s?.status ?? 'OK',
      ].map(csvCell).join(',');
    });
    await writeAuditLog({ userId: req.user!.id, entity: 'materials', action: 'Export', after: { rows: lines.length } });
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="materials_overview.csv"');
    res.send([header, ...lines].join('\n'));
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 11.2 Item drawer (Projection, Demand with Batch/Step, Supply)
// ============================================================
materialsRouter.get('/materials/items/:itemId', requireCapability('materials', 'view'), async (req, res, next) => {
  try {
    const itemId = String(req.params.itemId);
    const itemRes = await query<{ id: string; code: string; name: string; uom: string; item_type: string; std_cost_paise: string }>(
      `SELECT id, code, name, uom, item_type, std_cost_paise FROM items WHERE id = $1 AND is_active = true`,
      [itemId],
    );
    const item = itemRes.rows[0];
    if (!item) { res.status(404).json({ error: { code: 'not_found', message: 'Item not found.' } }); return; }

    const calc = await refreshTimePhasedMaterials({ query }, new Date(), false);
    const summary = calc.summaryByItem.get(itemId);

    const demandRes = await query<{
      id: string; order_no: string; job_no: string; batch_code: string; step_code: string;
      operation_name: string | null; needed_by: Date | null; required_qty: string;
      issued_qty: string; allocated_qty: string; status: string;
    }>(
      `SELECT mr.id, o.order_no, j.job_no, b.batch_code, mr.step_code,
              (SELECT op.name FROM operations op WHERE op.batch_id = b.id AND op.step_code = mr.step_code AND op.is_active = true LIMIT 1) AS operation_name,
              mr.needed_by, mr.required_qty, mr.issued_qty, mr.allocated_qty, mr.status
         FROM material_requirements mr
         JOIN batches b ON b.id = mr.batch_id
         JOIN jobs j ON j.id = mr.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
        WHERE mr.rm_item_id = $1 AND mr.is_active = true AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')
        ORDER BY mr.needed_by ASC NULLS LAST`,
      [itemId],
    );

    const supplyBalances = await query<{ id: string; store: string; on_hand_qty: string; avg_cost_paise: string; as_of: Date }>(
      `SELECT id, store, on_hand_qty, avg_cost_paise, as_of
         FROM stock_balances WHERE item_id = $1 AND is_active = true ORDER BY store`,
      [itemId],
    );
    const supplyReceipts = await query<{ id: string; po_no: string; supplier: string; qty: string; expected_date: Date | string; status: string }>(
      `SELECT id, po_no, supplier, qty, expected_date, status
         FROM purchase_receipts_expected
        WHERE item_id = $1 AND is_active = true AND status = 'Open'
        ORDER BY expected_date ASC`,
      [itemId],
    );

    res.json({
      item,
      summary: summary || {
        item_id: itemId, on_hand: 0, reserved: 0, available: 0, incoming: 0,
        required_next_7: 0, required_next_28: 0, projected_28d: 0,
        first_shortage_date: null, days_of_cover: null, status: 'OK', projection_days: [],
      },
      demand: demandRes.rows.map((d) => {
        const dyn = calc.resultsByReqId.get(d.id);
        return {
          id: d.id,
          order_no: d.order_no,
          job_no: d.job_no,
          batch_code: d.batch_code,
          step_code: d.step_code,
          operation_name: d.operation_name,
          needed_by: d.needed_by ? new Date(d.needed_by).toISOString() : null,
          required_qty: Number(d.required_qty),
          issued_qty: Number(d.issued_qty),
          allocated_qty: dyn?.allocated_qty ?? Number(d.allocated_qty),
          status: dyn?.status ?? d.status,
          short_qty: dyn?.short_qty ?? 0,
        };
      }),
      stores: supplyBalances.rows.map((s) => ({
        id: s.id, store: s.store, on_hand_qty: Number(s.on_hand_qty), avg_cost_paise: Number(s.avg_cost_paise), as_of: s.as_of,
      })),
      receipts: supplyReceipts.rows.map((r) => ({
        id: r.id, po_no: r.po_no, supplier: r.supplier, qty: Number(r.qty),
        expected_date: typeof r.expected_date === 'string' ? r.expected_date.slice(0, 10) : toIstDateOnly(r.expected_date),
        status: r.status,
      })),
    });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 11.3 Shortages tab
// ============================================================
materialsRouter.get('/materials/shortages', requireCapability('materials', 'view'), async (_req, res, next) => {
  try {
    const calc = await refreshTimePhasedMaterials({ query }, new Date(), true);
    const reqsRes = await query<{
      id: string; rm_item_id: string; item_code: string; item_name: string; uom: string;
      needed_by: Date | null; required_qty: string; issued_qty: string; status: string;
      order_no: string; batch_no: number; batch_code: string; step_code: string;
      step_name: string | null; customer_name: string; due_date: Date | string;
    }>(
      `SELECT mr.id, mr.rm_item_id, i.code AS item_code, i.name AS item_name, i.uom,
              mr.needed_by, mr.required_qty, mr.issued_qty, mr.status,
              o.order_no, b.batch_no, b.batch_code, mr.step_code,
              (SELECT op.name FROM operations op WHERE op.batch_id = b.id AND op.step_code = mr.step_code AND op.is_active = true LIMIT 1) AS step_name,
              c.name AS customer_name, b.due_date
         FROM material_requirements mr
         JOIN items i ON i.id = mr.rm_item_id
         JOIN batches b ON b.id = mr.batch_id
         JOIN jobs j ON j.id = mr.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
         JOIN customers c ON c.id = o.customer_id
        WHERE mr.is_active = true AND mr.status IN ('Short', 'Covered by incoming')
          AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched')
        ORDER BY mr.needed_by ASC NULLS LAST`,
    );

    const openPrRes = await query<{ request_no: string; item_id: string; qty: string }>(
      `SELECT request_no, item_id, qty FROM purchase_requests WHERE is_active = true AND status = 'Open'`,
    );
    const openPrByItem = new Map<string, { request_no: string; qty: number }>();
    for (const p of openPrRes.rows) {
      const prev = openPrByItem.get(p.item_id);
      if (!prev) openPrByItem.set(p.item_id, { request_no: p.request_no, qty: Number(p.qty) });
      else prev.qty += Number(p.qty);
    }

    const rcptRes = await query<{ item_id: string; po_no: string; qty: string; expected_date: Date | string }>(
      `SELECT item_id, po_no, qty, expected_date FROM purchase_receipts_expected
        WHERE is_active = true AND status = 'Open' ORDER BY expected_date ASC`,
    );
    const firstRcptByItem = new Map<string, { po_no: string; qty: number; expected_date: string }>();
    for (const r of rcptRes.rows) {
      if (!firstRcptByItem.has(r.item_id)) {
        firstRcptByItem.set(r.item_id, {
          po_no: r.po_no,
          qty: Number(r.qty),
          expected_date: typeof r.expected_date === 'string' ? r.expected_date.slice(0, 10) : toIstDateOnly(r.expected_date),
        });
      }
    }

    const items = reqsRes.rows.map((r) => {
      const dyn = calc.resultsByReqId.get(r.id);
      const shortQty = dyn?.short_qty ?? Math.max(0, Number(r.required_qty) - Number(r.issued_qty));
      const openPr = openPrByItem.get(r.rm_item_id);
      const byStr = r.needed_by ? formatIstDateTimeShort(r.needed_by) : 'ASAP';
      return {
        requirement_id: r.id,
        item_id: r.rm_item_id,
        item_code: r.item_code,
        item_name: r.item_name,
        uom: r.uom,
        needed_by: r.needed_by ? new Date(r.needed_by).toISOString() : null,
        short_qty: shortQty,
        required_qty: Number(r.required_qty),
        status: r.status,
        order_no: r.order_no,
        batch_no: r.batch_no,
        batch_code: r.batch_code,
        step_code: r.step_code,
        step_name: r.step_name || r.step_code,
        customer_name: r.customer_name,
        due_date: typeof r.due_date === 'string' ? r.due_date.slice(0, 10) : toIstDateOnly(r.due_date),
        expected_receipt: firstRcptByItem.get(r.rm_item_id) || null,
        covered_by_open_pr: openPr && openPr.qty >= shortQty ? openPr.request_no : null,
        message: ALERT_MESSAGES.A03Stage(r.order_no, r.batch_no, r.step_name || r.step_code, shortQty, r.uom, byStr),
      };
    });

    res.json({ items });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 11.4 & 24.5 Issue Queue (Store Keeper & Planner, respects rope)
// ============================================================
materialsRouter.get('/materials/issue-queue', requireCapability('materials', 'view'), async (_req, res, next) => {
  try {
    const lookaheadHours = await getNumberSetting({ query }, 'issue_lookahead_hours', 24);
    const cutoffIso = new Date(Date.now() + Math.max(1, lookaheadHours) * 3_600_000).toISOString();

    const rowsRes = await query<{
      requirement_id: string; job_id: string; job_no: string; order_no: string;
      batch_id: string; batch_code: string; step_code: string; step_name: string | null;
      rm_item_id: string; item_code: string; item_name: string; uom: string;
      required_qty: string; issued_qty: string; needed_by: Date | null;
      planned_release_date: Date | null;
    }>(
      `SELECT mr.id AS requirement_id, j.id AS job_id, j.job_no, o.order_no,
              b.id AS batch_id, b.batch_code, mr.step_code,
              (SELECT op.name FROM operations op WHERE op.batch_id = b.id AND op.step_code = mr.step_code AND op.is_active = true LIMIT 1) AS step_name,
              mr.rm_item_id, i.code AS item_code, i.name AS item_name, i.uom,
              mr.required_qty, mr.issued_qty, mr.needed_by, b.planned_release_date
         FROM material_requirements mr
         JOIN items i ON i.id = mr.rm_item_id
         JOIN batches b ON b.id = mr.batch_id
         JOIN jobs j ON j.id = mr.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
        WHERE mr.is_active = true
          AND mr.supply IS DISTINCT FROM 'Earlier step'
          AND mr.issued_qty < mr.required_qty
          AND o.status NOT IN ('Cancelled', 'Closed', 'Despatched', 'Draft')
          AND b.status <> 'Cancelled'
          AND (b.planned_release_date IS NULL OR b.planned_release_date <= now())
          AND (mr.needed_by IS NULL OR mr.needed_by <= $1::timestamptz)
        ORDER BY mr.needed_by ASC NULLS LAST, o.order_no`,
      [cutoffIso],
    );

    const stockRes = await query<{ item_id: string; store: string; on_hand_qty: string; avg_cost_paise: string }>(
      `SELECT item_id, store, on_hand_qty, avg_cost_paise FROM stock_balances WHERE is_active = true ORDER BY store`,
    );
    const storesByItem = new Map<string, Array<{ store: string; on_hand_qty: number; avg_cost_paise: number }>>();
    for (const s of stockRes.rows) {
      if (!storesByItem.has(s.item_id)) storesByItem.set(s.item_id, []);
      storesByItem.get(s.item_id)!.push({
        store: s.store,
        on_hand_qty: Number(s.on_hand_qty),
        avg_cost_paise: Number(s.avg_cost_paise),
      });
    }

    const items = rowsRes.rows.map((r) => {
      const stores = storesByItem.get(r.rm_item_id) || [];
      const totalOnHand = stores.reduce((s, x) => s + x.on_hand_qty, 0);
      const reqQty = Number(r.required_qty);
      const issQty = Number(r.issued_qty);
      return {
        requirement_id: r.requirement_id,
        job_id: r.job_id,
        job_no: r.job_no,
        order_no: r.order_no,
        batch_id: r.batch_id,
        batch_code: r.batch_code,
        step_code: r.step_code,
        step_name: r.step_name || r.step_code,
        rm_item_id: r.rm_item_id,
        item_code: r.item_code,
        item_name: r.item_name,
        uom: r.uom,
        required_qty: reqQty,
        issued_qty: issQty,
        to_issue: Math.max(0, Math.round((reqQty - issQty) * 1000) / 1000),
        needed_by: r.needed_by ? new Date(r.needed_by).toISOString() : null,
        planned_release_date: r.planned_release_date ? new Date(r.planned_release_date).toISOString() : null,
        store: stores[0]?.store || null,
        on_hand: totalOnHand,
        stores,
      };
    });

    res.json({ items, lookahead_hours: lookaheadHours });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 11.4 Issue material (supports partial issue & over-issue with reason)
// ============================================================
const issueSchema = z.object({
  requirement_id: z.string().uuid(),
  store: z.string().trim().min(1).max(40),
  qty: z.number().positive(),
  reason: z.string().trim().max(200).optional(),
  note: z.string().trim().max(200).optional(),
});

materialsRouter.post('/materials/issue', requireCapability('stock_adjust', 'edit'), async (req, res, next) => {
  try {
    const parsed = issueSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Provide a valid store and positive quantity.' } });
      return;
    }
    const result = await withTransaction(async (client) => {
      const mrRes = await client.query<{
        id: string; job_id: string; job_no: string; batch_id: string; step_code: string;
        rm_item_id: string; item_name: string; uom: string; required_qty: string; issued_qty: string;
      }>(
        `SELECT mr.id, mr.job_id, j.job_no, mr.batch_id, mr.step_code, mr.rm_item_id,
                i.name AS item_name, i.uom, mr.required_qty, mr.issued_qty
           FROM material_requirements mr
           JOIN jobs j ON j.id = mr.job_id
           JOIN items i ON i.id = mr.rm_item_id
          WHERE mr.id = $1 AND mr.is_active = true
          FOR UPDATE OF mr`,
        [parsed.data.requirement_id],
      );
      const mr = mrRes.rows[0];
      if (!mr) throw new HttpError(404, 'not_found', 'Material requirement not found.');

      const toIssue = Math.max(0, Number(mr.required_qty) - Number(mr.issued_qty));
      if (parsed.data.qty > toIssue + 1e-6 && (!parsed.data.reason || parsed.data.reason.length < 5)) {
        throw new HttpError(422, 'reason_required', 'A reason of at least 5 characters is needed.');
      }

      const sbRes = await client.query<{ id: string; on_hand_qty: string; avg_cost_paise: string }>(
        `SELECT id, on_hand_qty, avg_cost_paise FROM stock_balances
          WHERE item_id = $1 AND UPPER(store) = UPPER($2) AND is_active = true
          FOR UPDATE`,
        [mr.rm_item_id, parsed.data.store],
      );
      const sb = sbRes.rows[0];
      if (!sb) throw new HttpError(422, 'no_stock', `No stock balance found for ${mr.item_name} in store ${parsed.data.store}.`);
      if (parsed.data.qty > Number(sb.on_hand_qty) + 1e-6) {
        throw new HttpError(422, 'stock_insufficient', `Not enough stock in ${parsed.data.store}: ${Number(sb.on_hand_qty)} available.`);
      }

      const costPaise = Math.round(parsed.data.qty * Number(sb.avg_cost_paise));
      const newOnHand = Math.max(0, Number(sb.on_hand_qty) - parsed.data.qty);
      const newIssued = Number(mr.issued_qty) + parsed.data.qty;
      const newStatus = newIssued + 1e-6 >= Number(mr.required_qty) ? 'Issued' : undefined;

      await client.query(
        `UPDATE stock_balances SET on_hand_qty = $2, as_of = now(), updated_at = now(), updated_by = $3 WHERE id = $1`,
        [sb.id, newOnHand, req.user!.id],
      );
      const issIns = await client.query<{ id: string }>(
        `INSERT INTO material_issues (job_id, batch_id, rm_item_id, qty, issued_by, cost_paise, store, step_code, material_requirement_id, reason, note, is_return, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, false, $5, $5)
         RETURNING id`,
        [mr.job_id, mr.batch_id, mr.rm_item_id, parsed.data.qty, req.user!.id, costPaise, parsed.data.store, mr.step_code, mr.id, parsed.data.reason || null, parsed.data.note || null],
      );
      if (newStatus) {
        await client.query(
          `UPDATE material_requirements SET issued_qty = $2, status = $3, updated_at = now(), updated_by = $4 WHERE id = $1`,
          [mr.id, newIssued, newStatus, req.user!.id],
        );
      } else {
        await client.query(
          `UPDATE material_requirements SET issued_qty = $2, updated_at = now(), updated_by = $3 WHERE id = $1`,
          [mr.id, newIssued, req.user!.id],
        );
      }
      await refreshTimePhasedMaterials(client, new Date(), true);
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'material_issue',
          entityId: issIns.rows[0].id,
          action: 'Create',
          after: { job_no: mr.job_no, item: mr.item_name, store: parsed.data.store, qty: parsed.data.qty, cost_paise: costPaise, reason: parsed.data.reason || null },
        },
        client,
      );
      return {
        id: issIns.rows[0].id,
        toast: `Issued ${parsed.data.qty} ${mr.uom} of ${mr.item_name} to ${mr.job_no}.`,
        issued_qty: newIssued,
        on_hand: newOnHand,
      };
    });
    res.status(201).json(result);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 11.4 Return material (negative qty & cost, mandatory reason)
// ============================================================
const returnSchema = z.object({
  requirement_id: z.string().uuid(),
  store: z.string().trim().min(1).max(40),
  qty: z.number().positive(),
  reason: z.string().trim().min(3, 'Reason is required for a return.').max(200),
  note: z.string().trim().max(200).optional(),
});

materialsRouter.post('/materials/return', requireCapability('stock_adjust', 'edit'), async (req, res, next) => {
  try {
    const parsed = returnSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid return data.' } });
      return;
    }
    const result = await withTransaction(async (client) => {
      const mrRes = await client.query<{
        id: string; job_id: string; job_no: string; batch_id: string; step_code: string;
        rm_item_id: string; item_name: string; uom: string; issued_qty: string;
      }>(
        `SELECT mr.id, mr.job_id, j.job_no, mr.batch_id, mr.step_code, mr.rm_item_id,
                i.name AS item_name, i.uom, mr.issued_qty
           FROM material_requirements mr
           JOIN jobs j ON j.id = mr.job_id
           JOIN items i ON i.id = mr.rm_item_id
          WHERE mr.id = $1 AND mr.is_active = true
          FOR UPDATE OF mr`,
        [parsed.data.requirement_id],
      );
      const mr = mrRes.rows[0];
      if (!mr) throw new HttpError(404, 'not_found', 'Material requirement not found.');
      if (parsed.data.qty > Number(mr.issued_qty) + 1e-6) {
        throw new HttpError(422, 'invalid_qty', `Cannot return more than issued (${Number(mr.issued_qty)} ${mr.uom}).`);
      }

      const sbRes = await client.query<{ id: string; on_hand_qty: string; avg_cost_paise: string }>(
        `SELECT id, on_hand_qty, avg_cost_paise FROM stock_balances
          WHERE item_id = $1 AND UPPER(store) = UPPER($2) AND is_active = true
          FOR UPDATE`,
        [mr.rm_item_id, parsed.data.store],
      );
      const sb = sbRes.rows[0];
      const avgCost = Number(sb?.avg_cost_paise || 0);
      const negCost = -Math.round(parsed.data.qty * avgCost);

      if (sb) {
        await client.query(
          `UPDATE stock_balances SET on_hand_qty = on_hand_qty + $2, as_of = now(), updated_at = now(), updated_by = $3 WHERE id = $1`,
          [sb.id, parsed.data.qty, req.user!.id],
        );
      } else {
        await client.query(
          `INSERT INTO stock_balances (item_id, store, on_hand_qty, avg_cost_paise, as_of, created_by, updated_by)
           VALUES ($1, $2, $3, 0, now(), $4, $4)`,
          [mr.rm_item_id, parsed.data.store, parsed.data.qty, req.user!.id],
        );
      }

      const issIns = await client.query<{ id: string }>(
        `INSERT INTO material_issues (job_id, batch_id, rm_item_id, qty, issued_by, cost_paise, store, step_code, material_requirement_id, reason, note, is_return, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, true, $5, $5)
         RETURNING id`,
        [mr.job_id, mr.batch_id, mr.rm_item_id, -parsed.data.qty, req.user!.id, negCost, parsed.data.store, mr.step_code, mr.id, parsed.data.reason, parsed.data.note || null],
      );
      const newIssued = Math.max(0, Number(mr.issued_qty) - parsed.data.qty);
      await client.query(
        `UPDATE material_requirements SET issued_qty = $2, updated_at = now(), updated_by = $3 WHERE id = $1`,
        [mr.id, newIssued, req.user!.id],
      );
      await refreshTimePhasedMaterials(client, new Date(), true);
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'material_issue',
          entityId: issIns.rows[0].id,
          action: 'Create',
          after: { kind: 'return', job_no: mr.job_no, item: mr.item_name, store: parsed.data.store, qty: -parsed.data.qty, cost_paise: negCost, reason: parsed.data.reason },
        },
        client,
      );
      return { id: issIns.rows[0].id, toast: `Returned ${parsed.data.qty} ${mr.uom} of ${mr.item_name} from ${mr.job_no}.` };
    });
    res.status(201).json(result);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 11.5 Stock adjustments (Count correction or Receipt w/ weighted avg cost)
// ============================================================
const adjustmentSchema = z.object({
  item_id: z.string().uuid(),
  store: z.string().trim().min(1).max(40),
  type: z.enum(['Count correction', 'Receipt']),
  qty: z.number().min(0),
  unit_cost: z.number().min(0).optional(),
  reason: z.string().trim().min(3, 'Reason is mandatory.').max(200),
});

materialsRouter.post('/materials/adjustments', requireCapability('stock_adjust', 'edit'), async (req, res, next) => {
  try {
    const parsed = adjustmentSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid stock adjustment.' } });
      return;
    }
    if (parsed.data.type === 'Receipt') {
      if (parsed.data.qty <= 0) {
        res.status(422).json({ error: { code: 'validation_error', message: 'Receipt quantity must be greater than 0.' } });
        return;
      }
      if (parsed.data.unit_cost === undefined || parsed.data.unit_cost === null) {
        res.status(422).json({ error: { code: 'validation_error', message: 'Unit cost is required for a Receipt.' } });
        return;
      }
    }

    const out = await withTransaction(async (client) => {
      const existing = await client.query<{ id: string; on_hand_qty: string; avg_cost_paise: string }>(
        `SELECT id, on_hand_qty, avg_cost_paise FROM stock_balances
          WHERE item_id = $1 AND UPPER(store) = UPPER($2) AND is_active = true FOR UPDATE`,
        [parsed.data.item_id, parsed.data.store],
      );
      const oldQty = Number(existing.rows[0]?.on_hand_qty || 0);
      const oldAvg = Number(existing.rows[0]?.avg_cost_paise || 0);
      let newQty = parsed.data.qty;
      let newAvg = oldAvg;
      if (parsed.data.type === 'Receipt') {
        const rxCostPaise = Math.round((parsed.data.unit_cost || 0) * 100);
        newQty = oldQty + parsed.data.qty;
        newAvg = newQty > 0 ? Math.round((oldQty * oldAvg + parsed.data.qty * rxCostPaise) / newQty) : rxCostPaise;
      }

      let id: string;
      if (existing.rows[0]) {
        id = existing.rows[0].id;
        await client.query(
          `UPDATE stock_balances SET on_hand_qty = $2, avg_cost_paise = $3, as_of = now(), updated_at = now(), updated_by = $4 WHERE id = $1`,
          [id, newQty, newAvg, req.user!.id],
        );
      } else {
        const ins = await client.query<{ id: string }>(
          `INSERT INTO stock_balances (item_id, store, on_hand_qty, avg_cost_paise, as_of, created_by, updated_by)
           VALUES ($1, $2, $3, $4, now(), $5, $5) RETURNING id`,
          [parsed.data.item_id, parsed.data.store, newQty, newAvg, req.user!.id],
        );
        id = ins.rows[0].id;
      }
      await refreshTimePhasedMaterials(client, new Date(), true);
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'stock_balance',
          entityId: id,
          action: 'Update',
          before: { on_hand_qty: oldQty, avg_cost_paise: oldAvg },
          after: { on_hand_qty: newQty, avg_cost_paise: newAvg, type: parsed.data.type, reason: parsed.data.reason },
        },
        client,
      );
      return { id, on_hand_qty: newQty, avg_cost_paise: newAvg };
    });

    res.status(201).json({ ok: true, ...out });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 11.5 Stock & Receipts Excel template + import
// ============================================================
materialsRouter.get('/materials/import/template.xlsx', requireCapability('stock_adjust', 'edit'), async (_req, res, next) => {
  try {
    const wb = new ExcelJS.Workbook();
    const s1 = wb.addWorksheet('Stock');
    s1.addRow(['item_code', 'store', 'on_hand_qty', 'avg_cost']);
    const s2 = wb.addWorksheet('Receipts');
    s2.addRow(['item_code', 'po_no', 'supplier', 'qty', 'expected_date']);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="stock_import_template.xlsx"');
    res.send(buf);
  } catch (err) {
    sendErr(res, err, next);
  }
});

async function parseStockImportBuffer(buf: Buffer) {
  const itemsRes = await query<{ id: string; code: string }>(`SELECT id, code FROM items WHERE is_active = true`);
  const itemByCode = new Map(itemsRes.rows.map((i) => [i.code.toUpperCase(), i.id]));
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);

  const stockRows: Array<{ row: number; item_code: string; item_id?: string; store: string; on_hand_qty: number; avg_cost: number; error?: string }> = [];
  const wsStock = wb.getWorksheet('Stock') || wb.worksheets[0];
  if (wsStock) {
    wsStock.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const item_code = String(row.getCell(1).value ?? '').trim();
      const store = String(row.getCell(2).value ?? '').trim();
      const on_hand_qty = Number(row.getCell(3).value ?? 0);
      const avg_cost = Number(row.getCell(4).value ?? 0);
      if (!item_code && !store) return;
      const item_id = itemByCode.get(item_code.toUpperCase());
      let error: string | undefined;
      if (!item_id) error = `Unknown item ${item_code}`;
      else if (!store) error = 'Missing store';
      else if (!Number.isFinite(on_hand_qty) || on_hand_qty < 0) error = 'Negative quantity';
      stockRows.push({ row: rowNumber, item_code, item_id, store, on_hand_qty, avg_cost: Number.isFinite(avg_cost) && avg_cost >= 0 ? avg_cost : 0, error });
    });
  }
  const receiptRows: Array<{ row: number; item_code: string; item_id?: string; po_no: string; supplier: string; qty: number; expected_date: string; error?: string }> = [];
  const wsRcpt = wb.getWorksheet('Receipts');
  if (wsRcpt) {
    wsRcpt.eachRow((row, rowNumber) => {
      if (rowNumber === 1) return;
      const item_code = String(row.getCell(1).value ?? '').trim();
      const po_no = String(row.getCell(2).value ?? '').trim();
      const supplier = String(row.getCell(3).value ?? '').trim();
      const qty = Number(row.getCell(4).value ?? 0);
      const rawDate = row.getCell(5).value;
      const expected_date = rawDate instanceof Date ? rawDate.toISOString().slice(0, 10) : String(rawDate ?? '').trim().slice(0, 10);
      if (!item_code && !po_no) return;
      const item_id = itemByCode.get(item_code.toUpperCase());
      let error: string | undefined;
      if (!item_id) error = `Unknown item ${item_code}`;
      else if (!po_no) error = 'Missing PO number';
      else if (!Number.isFinite(qty) || qty <= 0) error = 'Quantity must be greater than 0';
      else if (!/^\d{4}-\d{2}-\d{2}$/.test(expected_date)) error = 'Invalid expected date (YYYY-MM-DD)';
      receiptRows.push({ row: rowNumber, item_code, item_id, po_no, supplier: supplier || 'Supplier', qty, expected_date, error });
    });
  }
  return { stockRows, receiptRows };
}

materialsRouter.post('/materials/import/check', requireCapability('stock_adjust', 'edit'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) { res.status(422).json({ error: { code: 'missing_file', message: 'Upload an .xlsx file.' } }); return; }
    const macroErr = await validateMaterialUpload(req.file);
    if (macroErr) {
      res.status(422).json({ error: { code: 'macro_refused', message: macroErr } });
      return;
    }
    const parsed = await parseStockImportBuffer(req.file.buffer);
    res.json({
      stock_rows: parsed.stockRows,
      receipt_rows: parsed.receiptRows,
      errors: [...parsed.stockRows.filter((r) => r.error), ...parsed.receiptRows.filter((r) => r.error)],
    });
  } catch (err) {
    sendErr(res, err, next);
  }
});

materialsRouter.post('/materials/import/commit', requireCapability('stock_adjust', 'edit'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) { res.status(422).json({ error: { code: 'missing_file', message: 'Upload an .xlsx file.' } }); return; }
    const macroErr = await validateMaterialUpload(req.file);
    if (macroErr) {
      res.status(422).json({ error: { code: 'macro_refused', message: macroErr } });
      return;
    }
    const parsed = await parseStockImportBuffer(req.file.buffer);
    const out = await withTransaction(async (client) => {
      let stockImported = 0;
      let receiptsImported = 0;
      for (const r of parsed.stockRows) {
        if (r.error || !r.item_id) continue;
        await client.query(
          `INSERT INTO stock_balances (item_id, store, on_hand_qty, avg_cost_paise, as_of, created_by, updated_by)
           VALUES ($1, $2, $3, $4, now(), $5, $5)
           ON CONFLICT (item_id, UPPER(store)) WHERE is_active = true
           DO UPDATE SET on_hand_qty = EXCLUDED.on_hand_qty, avg_cost_paise = EXCLUDED.avg_cost_paise, as_of = now(), updated_at = now(), updated_by = $5`,
          [r.item_id, r.store, r.on_hand_qty, Math.round(r.avg_cost * 100), req.user!.id],
        );
        stockImported += 1;
      }
      for (const r of parsed.receiptRows) {
        if (r.error || !r.item_id) continue;
        await client.query(
          `INSERT INTO purchase_receipts_expected (item_id, po_no, supplier, qty, expected_date, status, created_by, updated_by)
           VALUES ($1, $2, $3, $4, $5::date, 'Open', $6, $6)`,
          [r.item_id, r.po_no, r.supplier, r.qty, r.expected_date, req.user!.id],
        );
        receiptsImported += 1;
      }
      await refreshTimePhasedMaterials(client, new Date(), true);
      await writeAuditLog(
        { userId: req.user!.id, entity: 'stock_import', action: 'Create', after: { stockImported, receiptsImported } },
        client,
      );
      return { stock_imported: stockImported, receipts_imported: receiptsImported };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// 11.2 Edit expected purchase receipt (Section 11.2 & Appendix F)
// ============================================================
const updateReceiptSchema = z.object({
  qty: z.number().positive().optional(),
  expected_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  supplier: z.string().trim().min(1).max(100).optional(),
  po_no: z.string().trim().min(1).max(30).optional(),
  status: z.enum(['Open', 'Received', 'Cancelled']).optional(),
});

materialsRouter.patch('/materials/receipts/:id', requireCapability('purchase_process', 'edit'), async (req, res, next) => {
  try {
    const parsed = updateReceiptSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid receipt update.' } });
      return;
    }
    const updated = await withTransaction(async (client) => {
      const prevRes = await client.query<{
        id: string; item_id: string; po_no: string; supplier: string; qty: string; expected_date: Date | string; status: string;
      }>(
        `SELECT id, item_id, po_no, supplier, qty, expected_date, status
           FROM purchase_receipts_expected WHERE id = $1 AND is_active = true FOR UPDATE`,
        [req.params.id],
      );
      const prev = prevRes.rows[0];
      if (!prev) throw new HttpError(404, 'not_found', 'Expected receipt not found.');

      const nextQty = parsed.data.qty ?? Number(prev.qty);
      const nextDate = parsed.data.expected_date ?? (typeof prev.expected_date === 'string' ? prev.expected_date.slice(0, 10) : toIstDateOnly(prev.expected_date));
      const nextSupplier = parsed.data.supplier ?? prev.supplier;
      const nextPo = parsed.data.po_no ?? prev.po_no;
      const nextStatus = parsed.data.status ?? prev.status;

      const upd = await client.query(
        `UPDATE purchase_receipts_expected
            SET qty = $2, expected_date = $3::date, supplier = $4, po_no = $5, status = $6,
                updated_at = now(), updated_by = $7
          WHERE id = $1
          RETURNING id, item_id, po_no, supplier, qty, expected_date, status`,
        [prev.id, nextQty, nextDate, nextSupplier, nextPo, nextStatus, req.user!.id],
      );

      // Sync linked purchase request if one points to this expected receipt
      await client.query(
        `UPDATE purchase_requests
            SET po_no = $2, supplier = $3, ordered_qty = $4, expected_date = $5::date,
                updated_at = now(), updated_by = $6
          WHERE expected_receipt_id = $1 AND is_active = true`,
        [prev.id, nextPo, nextSupplier, nextQty, nextDate, req.user!.id],
      );

      await refreshTimePhasedMaterials(client, new Date(), true);
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'purchase_receipt',
          entityId: prev.id,
          action: 'Update',
          before: { po_no: prev.po_no, qty: Number(prev.qty), expected_date: prev.expected_date, status: prev.status },
          after: { po_no: nextPo, qty: nextQty, expected_date: nextDate, status: nextStatus },
        },
        client,
      );
      return upd.rows[0];
    });
    res.json({
      item: {
        ...updated,
        qty: Number(updated.qty),
        expected_date: typeof updated.expected_date === 'string' ? updated.expected_date.slice(0, 10) : toIstDateOnly(updated.expected_date),
      },
    });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// Appendix F top-level path aliases (same handlers, explicit auth + csrf)
// ============================================================
const guard = [requireAuth, requireCsrf] as const;

materialsRouter.post('/material-issues', ...guard, requireCapability('stock_adjust', 'edit'), async (req, res, next) => {
  try {
    const isReturn = req.body?.is_return === true || Number(req.body?.qty || 0) < 0;
    if (isReturn) {
      const normalized = {
        ...req.body,
        qty: Math.abs(Number(req.body?.qty || 0)),
      };
      const parsed = returnSchema.safeParse(normalized);
      if (!parsed.success) {
        res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid return data.' } });
        return;
      }
      req.body = normalized;
      // Forward internally via express handle
    }
    // Delegate via internal dispatch matching /materials/issue or /materials/return
    req.url = isReturn ? '/materials/return' : '/materials/issue';
    materialsRouter(req, res, next);
  } catch (err) {
    sendErr(res, err, next);
  }
});

materialsRouter.post('/stock-adjustments', ...guard, requireCapability('stock_adjust', 'edit'), (req, res, next) => {
  req.url = '/materials/adjustments';
  materialsRouter(req, res, next);
});

materialsRouter.get('/purchase-requests', ...guard, requireCapability('materials', 'view'), (req, res, next) => {
  req.url = '/materials/purchase-requests';
  materialsRouter(req, res, next);
});

materialsRouter.post('/purchase-requests', ...guard, requireCapability('purchase_request', 'edit'), (req, res, next) => {
  req.url = '/materials/purchase-requests';
  materialsRouter(req, res, next);
});

materialsRouter.post('/purchase-requests/:id/order', ...guard, requireCapability('purchase_process', 'edit'), (req, res, next) => {
  req.url = `/materials/purchase-requests/${req.params.id}/mark-ordered`;
  materialsRouter(req, res, next);
});

materialsRouter.post('/purchase-requests/:id/cancel', ...guard, requireCapability('purchase_request', 'edit'), (req, res, next) => {
  req.url = `/materials/purchase-requests/${req.params.id}/cancel`;
  materialsRouter(req, res, next);
});


// ============================================================
// 11.6 Purchase Requests
// ============================================================
materialsRouter.get('/materials/purchase-requests', requireCapability('materials', 'view'), async (_req, res, next) => {
  try {
    const r = await query(
      `SELECT pr.id, pr.request_no, pr.item_id, i.code AS item_code, i.name AS item_name, i.uom,
              pr.qty, pr.need_by, pr.reason, u.name AS requested_by_name,
              pr.status, pr.po_no, pr.supplier, pr.ordered_qty, pr.expected_date, pr.created_at
         FROM purchase_requests pr
         JOIN items i ON i.id = pr.item_id
         LEFT JOIN users u ON u.id = pr.requested_by
        WHERE pr.is_active = true
        ORDER BY pr.created_at DESC`,
    );
    res.json({
      items: r.rows.map((x) => ({
        ...x,
        qty: Number(x.qty),
        ordered_qty: x.ordered_qty !== null ? Number(x.ordered_qty) : null,
        need_by: typeof x.need_by === 'string' ? x.need_by.slice(0, 10) : toIstDateOnly(x.need_by),
        expected_date: x.expected_date ? (typeof x.expected_date === 'string' ? x.expected_date.slice(0, 10) : toIstDateOnly(x.expected_date)) : null,
      })),
    });
  } catch (err) {
    sendErr(res, err, next);
  }
});

const createPrSchema = z.object({
  item_id: z.string().uuid(),
  qty: z.number().positive(),
  need_by: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  reason: z.string().trim().max(200).optional(),
});

materialsRouter.post('/materials/purchase-requests', requireCapability('purchase_request', 'edit'), async (req, res, next) => {
  try {
    const parsed = createPrSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid purchase request fields.' } });
      return;
    }
    const created = await withTransaction(async (client) => {
      const year = new Date().getUTCFullYear();
      const requestNo = await generatePurchaseRequestNoTx(client, year);
      const ins = await client.query<{ id: string }>(
        `INSERT INTO purchase_requests (request_no, item_id, qty, need_by, reason, requested_by, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4::date, $5, $6, 'Open', $6, $6)
         RETURNING id`,
        [requestNo, parsed.data.item_id, parsed.data.qty, parsed.data.need_by, parsed.data.reason || null, req.user!.id],
      );
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'purchase_request',
          entityId: ins.rows[0].id,
          action: 'Create',
          after: { request_no: requestNo, item_id: parsed.data.item_id, qty: parsed.data.qty, need_by: parsed.data.need_by },
        },
        client,
      );
      return { id: ins.rows[0].id, request_no: requestNo };
    });
    res.status(201).json(created);
  } catch (err) {
    sendErr(res, err, next);
  }
});

materialsRouter.post('/materials/purchase-requests/bulk-shortages', requireCapability('purchase_request', 'edit'), async (req, res, next) => {
  try {
    const calc = await refreshTimePhasedMaterials({ query }, new Date(), true);
    const shortReqs = await query<{ id: string; rm_item_id: string; needed_by: Date | null; order_no: string }>(
      `SELECT mr.id, mr.rm_item_id, mr.needed_by, o.order_no
         FROM material_requirements mr
         JOIN jobs j ON j.id = mr.job_id
         JOIN order_lines ol ON ol.id = j.order_line_id
         JOIN orders o ON o.id = ol.order_id
        WHERE mr.is_active = true AND mr.status = 'Short'`,
    );
    const agg = new Map<string, { qty: number; minNeed: string; orders: Set<string> }>();
    for (const r of shortReqs.rows) {
      const sq = calc.resultsByReqId.get(r.id)?.short_qty || 0;
      if (sq <= 0) continue;
      const dt = r.needed_by ? toIstDateOnly(r.needed_by) : toIstDateOnly(new Date());
      const cur = agg.get(r.rm_item_id) || { qty: 0, minNeed: dt, orders: new Set<string>() };
      cur.qty = Math.round((cur.qty + sq) * 1000) / 1000;
      if (dt < cur.minNeed) cur.minNeed = dt;
      cur.orders.add(r.order_no);
      agg.set(r.rm_item_id, cur);
    }

    const created = await withTransaction(async (client) => {
      const out: Array<{ id: string; request_no: string; item_id: string; qty: number }> = [];
      const year = new Date().getUTCFullYear();
      for (const [itemId, data] of agg.entries()) {
        const requestNo = await generatePurchaseRequestNoTx(client, year);
        const reason = `Shortage for ${Array.from(data.orders).slice(0, 5).join(', ')}`.slice(0, 200);
        const ins = await client.query<{ id: string }>(
          `INSERT INTO purchase_requests (request_no, item_id, qty, need_by, reason, requested_by, status, created_by, updated_by)
           VALUES ($1, $2, $3, $4::date, $5, $6, 'Open', $6, $6) RETURNING id`,
          [requestNo, itemId, data.qty, data.minNeed, reason, req.user!.id],
        );
        await writeAuditLog(
          { userId: req.user!.id, entity: 'purchase_request', entityId: ins.rows[0].id, action: 'Create', after: { request_no: requestNo, item_id: itemId, qty: data.qty } },
          client,
        );
        out.push({ id: ins.rows[0].id, request_no: requestNo, item_id: itemId, qty: data.qty });
      }
      return out;
    });

    res.status(201).json({ count: created.length, items: created });
  } catch (err) {
    sendErr(res, err, next);
  }
});

const markOrderedSchema = z.object({
  po_no: z.string().trim().min(1, 'PO number is mandatory.').max(30),
  supplier: z.string().trim().min(1, 'Supplier is mandatory.').max(100),
  ordered_qty: z.number().positive(),
  expected_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

materialsRouter.post('/materials/purchase-requests/:id/mark-ordered', requireCapability('purchase_process', 'edit'), async (req, res, next) => {
  try {
    const parsed = markOrderedSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid PO details.' } });
      return;
    }
    const result = await withTransaction(async (client) => {
      const prRes = await client.query<{ id: string; request_no: string; item_id: string; need_by: Date | string; status: string }>(
        `SELECT id, request_no, item_id, need_by, status FROM purchase_requests WHERE id = $1 AND is_active = true FOR UPDATE`,
        [req.params.id],
      );
      const pr = prRes.rows[0];
      if (!pr) throw new HttpError(404, 'not_found', 'Purchase request not found.');
      if (pr.status !== 'Open') throw new HttpError(409, 'invalid_status', `Purchase request ${pr.request_no} is ${pr.status}.`);

      const rcptIns = await client.query<{ id: string }>(
        `INSERT INTO purchase_receipts_expected (item_id, po_no, supplier, qty, expected_date, status, created_by, updated_by)
         VALUES ($1, $2, $3, $4, $5::date, 'Open', $6, $6) RETURNING id`,
        [pr.item_id, parsed.data.po_no, parsed.data.supplier, parsed.data.ordered_qty, parsed.data.expected_date, req.user!.id],
      );
      await client.query(
        `UPDATE purchase_requests
            SET status = 'Ordered', po_no = $2, supplier = $3, ordered_qty = $4, expected_date = $5::date,
                expected_receipt_id = $6, updated_at = now(), updated_by = $7
          WHERE id = $1`,
        [pr.id, parsed.data.po_no, parsed.data.supplier, parsed.data.ordered_qty, parsed.data.expected_date, rcptIns.rows[0].id, req.user!.id],
      );
      await refreshTimePhasedMaterials(client, new Date(), true);
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'purchase_request',
          entityId: pr.id,
          action: 'Update',
          before: { status: 'Open' },
          after: { status: 'Ordered', po_no: parsed.data.po_no, supplier: parsed.data.supplier, expected_date: parsed.data.expected_date },
        },
        client,
      );
      const needByStr = typeof pr.need_by === 'string' ? pr.need_by.slice(0, 10) : toIstDateOnly(pr.need_by);
      const lateNote = parsed.data.expected_date > needByStr
        ? 'Expected after the date the plan needs it. The affected orders are still short.'
        : null;
      return { id: pr.id, status: 'Ordered', receipt_id: rcptIns.rows[0].id, note: lateNote };
    });
    res.json({ ok: true, ...result });
  } catch (err) {
    sendErr(res, err, next);
  }
});

materialsRouter.post('/materials/purchase-requests/:id/cancel', requireCapability('purchase_request', 'edit'), async (req, res, next) => {
  try {
    const out = await withTransaction(async (client) => {
      const r = await client.query<{ id: string; status: string }>(
        `SELECT id, status FROM purchase_requests WHERE id = $1 AND is_active = true FOR UPDATE`,
        [req.params.id],
      );
      const pr = r.rows[0];
      if (!pr) throw new HttpError(404, 'not_found', 'Purchase request not found.');
      if (pr.status !== 'Open') throw new HttpError(409, 'invalid_status', 'Only open purchase requests can be cancelled.');
      await client.query(
        `UPDATE purchase_requests SET status = 'Cancelled', updated_at = now(), updated_by = $2 WHERE id = $1`,
        [pr.id, req.user!.id],
      );
      await writeAuditLog(
        { userId: req.user!.id, entity: 'purchase_request', entityId: pr.id, action: 'Update', before: { status: 'Open' }, after: { status: 'Cancelled' } },
        client,
      );
      return { id: pr.id, status: 'Cancelled' };
    });
    res.json({ ok: true, ...out });
  } catch (err) {
    sendErr(res, err, next);
  }
});
