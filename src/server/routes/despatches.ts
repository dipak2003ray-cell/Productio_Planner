import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { HttpError } from '../orders/service.js';
import {
  createDespatchTx,
  deleteDespatchTx,
  getDueForDespatchList,
  getOrderDespatchContext,
  updateDespatchTx,
} from '../stage6/service.js';

export const despatchesRouter = Router();
const guard = [requireAuth, requireCsrf] as const;

function sendErr(res: Response, err: unknown, next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({
      error: {
        code: err.code,
        message: err.message,
        ...(err.details && typeof err.details === 'object' ? { details: err.details } : {}),
      },
    });
    return;
  }
  next(err);
}

function parseIfMatchVersion(req: Request, bodyVersion?: unknown): number | null {
  const headerVal = req.headers['if-match'];
  if (typeof headerVal === 'string' && headerVal.trim()) {
    const cleaned = headerVal.trim().replace(/^W\//i, '').replace(/^"+|"+$/g, '');
    const n = Number(cleaned);
    if (Number.isInteger(n) && n > 0) return n;
  }
  if (typeof bodyVersion === 'number' && Number.isInteger(bodyVersion) && bodyVersion > 0) {
    return bodyVersion;
  }
  return null;
}

// GET /api/despatches/due?within_days=7
despatchesRouter.get('/despatches/due', ...guard, requireCapability('order_view', 'view'), async (req, res, next) => {
  try {
    const rawDays = req.query.within_days ? Number(req.query.within_days) : undefined;
    const withinDays = rawDays && Number.isFinite(rawDays) && rawDays > 0 ? Math.min(90, Math.round(rawDays)) : undefined;
    const items = await getDueForDespatchList(withinDays);
    res.json({ items });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// GET /api/orders/:orderNo/despatches
despatchesRouter.get('/orders/:orderNo/despatches', ...guard, requireCapability('order_view', 'view'), async (req, res, next) => {
  try {
    const ctx = await getOrderDespatchContext(String(req.params.orderNo));
    res.json(ctx);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// POST /api/orders/:orderNo/despatches -> 201
despatchesRouter.post('/orders/:orderNo/despatches', ...guard, requireCapability('record_despatch', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      despatch_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Valid despatch date (YYYY-MM-DD) is required.'),
      vehicle_no: z.string().trim().max(40).optional(),
      note: z.string().trim().max(300).optional(),
      lines: z.array(
        z.object({
          batch_id: z.string().uuid(),
          qty: z.number().min(0),
        }),
      ),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid despatch entry.' },
      });
      return;
    }

    const created = await withTransaction((client) =>
      createDespatchTx(client, String(req.params.orderNo), parsed.data, req.user!.id),
    );
    res.status(201).json({ item: created, ...created });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// PATCH /api/despatches/:id (Admin only, mandatory reason, If-Match optimistic locking)
despatchesRouter.patch('/despatches/:id', ...guard, async (req, res, next) => {
  try {
    if (req.user!.role !== 'Admin') {
      res.status(403).json({ error: { code: 'forbidden', message: 'You do not have access.' } });
      return;
    }
    const parsed = z.object({
      despatch_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
      vehicle_no: z.string().trim().max(40).optional(),
      note: z.string().trim().max(300).optional(),
      lines: z.array(
        z.object({
          batch_id: z.string().uuid(),
          qty: z.number().min(0),
        }),
      ).optional(),
      reason: z.string().trim().min(3, 'A reason is mandatory to edit a despatch.').max(200),
      version: z.number().int().positive().optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: { code: 'reason_required', message: parsed.error.issues[0]?.message || 'Reason is required.' },
      });
      return;
    }
    const expectedVersion = parseIfMatchVersion(req, parsed.data.version);
    const updated = await withTransaction((client) =>
      updateDespatchTx(client, String(req.params.id), expectedVersion, parsed.data, req.user!.id),
    );
    res.json({ item: updated, ...updated });
  } catch (err) {
    sendErr(res, err, next);
  }
});

// DELETE /api/despatches/:id (Admin only, mandatory reason, If-Match optimistic locking, returns 204)
despatchesRouter.delete('/despatches/:id', ...guard, async (req, res, next) => {
  try {
    if (req.user!.role !== 'Admin') {
      res.status(403).json({ error: { code: 'forbidden', message: 'You do not have access.' } });
      return;
    }
    const reason = String(req.body?.reason ?? req.query.reason ?? '').trim();
    if (reason.length < 3) {
      res.status(422).json({ error: { code: 'reason_required', message: 'A reason is mandatory to delete a despatch.' } });
      return;
    }
    const expectedVersion = parseIfMatchVersion(req, req.body?.version ?? (req.query.version ? Number(req.query.version) : undefined));
    await withTransaction((client) =>
      deleteDespatchTx(client, String(req.params.id), expectedVersion, reason, req.user!.id),
    );
    res.status(204).end();
  } catch (err) {
    sendErr(res, err, next);
  }
});
