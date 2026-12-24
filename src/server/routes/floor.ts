import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { query, withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { writeAuditLog } from '../audit.js';
import { HttpError } from '../orders/service.js';
import {
  completeFloorOperationTx,
  getFloorMyJobs,
  pauseFloorOperationTx,
  reportFloorProblemTx,
  resumeFloorOperationTx,
  startFloorOperationTx,
  updateFloorQuantityTx,
} from '../stage6/service.js';
import { sendCriticalAlertEmailsForNewAlerts } from '../email/service.js';

export const floorRouter = Router();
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

// GET /api/floor/my-jobs?range=today|next_shift
floorRouter.get('/floor/my-jobs', ...guard, requireCapability('operator_floor', 'view'), async (req, res, next) => {
  try {
    const range = req.query.range === 'next_shift' ? 'next_shift' : 'today';
    const data = await getFloorMyJobs({
      userId: req.user!.id,
      employeeId: req.user!.employee_id,
      role: req.user!.role,
      range,
    });
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// POST /api/operations/:id/start
floorRouter.post('/operations/:id/start', ...guard, requireCapability('quantity_update', 'edit'), async (req, res, next) => {
  try {
    const at = typeof req.body?.actual_start === 'string' ? req.body.actual_start : undefined;
    const out = await withTransaction((client) =>
      startFloorOperationTx(client, String(req.params.id), req.user!, at),
    );
    res.status(201).json(out);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// POST /api/operations/:id/pause
floorRouter.post('/operations/:id/pause', ...guard, requireCapability('quantity_update', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      reason: z.string().trim().min(1, 'Reason is required to pause an operation.').max(120),
      note: z.string().trim().max(200).optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: { code: 'reason_required', message: parsed.error.issues[0]?.message || 'Reason is required.' },
      });
      return;
    }
    const out = await withTransaction((client) =>
      pauseFloorOperationTx(client, String(req.params.id), req.user!, parsed.data.reason, parsed.data.note),
    );
    res.status(201).json(out);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// POST /api/operations/:id/resume
floorRouter.post('/operations/:id/resume', ...guard, requireCapability('quantity_update', 'edit'), async (req, res, next) => {
  try {
    const out = await withTransaction((client) =>
      resumeFloorOperationTx(client, String(req.params.id), req.user!),
    );
    res.status(201).json(out);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// POST /api/operations/:id/progress (Appendix F.6 unified progress + quantity update endpoint)
floorRouter.post('/operations/:id/progress', ...guard, requireCapability('quantity_update', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      event: z.enum(['started', 'paused', 'resumed', 'quantity_update', 'completed', 'Started', 'Paused', 'Resumed', 'Quantity update', 'Completed']).default('quantity_update'),
      qty_done: z.number().min(0).optional(),
      qty_scrap: z.number().min(0).optional(),
      reason: z.string().trim().max(120).optional(),
      note: z.string().trim().max(200).optional(),
      close_short: z.boolean().optional(),
      actual_start: z.string().optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Invalid progress payload.' } });
      return;
    }
    const ev = parsed.data.event.toLowerCase().replace(' ', '_');
    const opId = String(req.params.id);

    const out = await withTransaction(async (client) => {
      if (ev === 'started') {
        return startFloorOperationTx(client, opId, req.user!, parsed.data.actual_start);
      }
      if (ev === 'paused') {
        if (!parsed.data.reason) {
          throw new HttpError(422, 'reason_required', 'Reason is required to pause an operation.');
        }
        return pauseFloorOperationTx(client, opId, req.user!, parsed.data.reason, parsed.data.note);
      }
      if (ev === 'resumed') {
        return resumeFloorOperationTx(client, opId, req.user!);
      }
      if (ev === 'completed') {
        if (parsed.data.qty_done === undefined) {
          throw new HttpError(422, 'invalid_qty', 'Quantity done is required to complete.');
        }
        return completeFloorOperationTx(client, opId, req.user!, {
          qty_done: parsed.data.qty_done,
          qty_scrap: parsed.data.qty_scrap ?? 0,
          note: parsed.data.note,
          close_short: parsed.data.close_short,
        });
      }
      if (parsed.data.qty_done === undefined) {
        throw new HttpError(422, 'invalid_qty', 'Quantity done is required.');
      }
      return updateFloorQuantityTx(client, opId, req.user!, {
        qty_done: parsed.data.qty_done,
        qty_scrap: parsed.data.qty_scrap,
        note: parsed.data.note,
      });
    });

    res.status(201).json(out);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// POST /api/operations/:id/complete
floorRouter.post('/operations/:id/complete', ...guard, requireCapability('quantity_update', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      qty_done: z.number().positive('Quantity done must be greater than 0.'),
      qty_scrap: z.number().min(0).default(0),
      note: z.string().trim().max(200).optional(),
      close_short: z.boolean().optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: { code: 'invalid_qty', message: parsed.error.issues[0]?.message || 'Enter a valid quantity.' },
      });
      return;
    }
    const out = await withTransaction((client) =>
      completeFloorOperationTx(client, String(req.params.id), req.user!, parsed.data),
    );
    res.status(201).json(out);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// POST /api/operations/:id/problem
floorRouter.post('/operations/:id/problem', ...guard, requireCapability('operator_floor', 'edit'), async (req, res, next) => {
  try {
    const parsed = z.object({
      type: z.enum([
        'Machine breakdown',
        'Material missing',
        'Quality issue',
        'Need help',
        'Material problem',
        'Tool problem',
        'Quality problem',
        'Other',
      ]),
      machine_stopped: z.boolean().optional(),
      note: z.string().trim().max(200).optional(),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: { code: 'validation_error', message: parsed.error.issues[0]?.message || 'Select a problem type.' },
      });
      return;
    }
    const out = await withTransaction((client) =>
      reportFloorProblemTx(client, String(req.params.id), req.user!, parsed.data),
    );
    if (parsed.data.type === 'Machine breakdown') {
      void sendCriticalAlertEmailsForNewAlerts().catch(() => {});
    }
    res.status(201).json(out);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// PUT /api/me/language (F.6 operator language persistence)
floorRouter.put('/me/language', ...guard, async (req, res, next) => {
  try {
    const parsed = z.object({
      language: z.enum(['en', 'hi', 'bn']),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Choose English, Hindi, or Bengali.' } });
      return;
    }
    const prevLang = req.user!.operator_language;
    await query(
      `UPDATE users SET operator_language = $2, updated_at = now(), updated_by = $1 WHERE id = $1`,
      [req.user!.id, parsed.data.language],
    );
    await writeAuditLog({
      userId: req.user!.id,
      entity: 'user',
      entityId: req.user!.id,
      action: 'Update',
      before: { operator_language: prevLang },
      after: { operator_language: parsed.data.language },
    });
    res.json({ language: parsed.data.language, operator_language: parsed.data.language });
  } catch (err) {
    sendErr(res, err, next);
  }
});
