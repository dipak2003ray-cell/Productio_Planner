import { Router, type Request, type Response, type NextFunction } from 'express';
import { z } from 'zod';
import { withTransaction } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { HttpError } from '../orders/service.js';
import {
  applyMachineSpeedFactorTx,
  getMachineDurationSuggestions,
} from '../stage7/durationLearning.js';
import {
  askAssistant,
  clearUserAskConversation,
  getUserAskConversation,
  isAskConfigured,
} from '../stage7/askService.js';
import { getErpAdapterStatus } from '../stage7/erpAdapter.js';
import {
  executeScheduledJob,
  isValidScheduledJobName,
  SCHEDULED_JOB_NAMES,
  verifySchedulerSecret,
} from '../stage7/schedulerJobs.js';
import { canEdit } from '../../shared/rbac.js';

export const stage7Router = Router();
export const internalJobsRouter = Router();

function sendErr(res: Response, err: unknown, next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message, details: err.details } });
    return;
  }
  next(err);
}

// ============================================================
// Section 15.3 Duration learning suggestions (Machine View)
// ============================================================
stage7Router.get(
  '/machines/:id/duration-suggestions',
  requireAuth,
  requireCsrf,
  requireCapability('machine_view', 'view'),
  async (req, res, next) => {
    try {
      const machineId = String(req.params.id || '').trim();
      const data = await getMachineDurationSuggestions(machineId);
      // Apply button only visible/enabled for Planner and Admin (Section 15.3, 16.1).
      const canApply = canEdit(req.user!.role, 'planning_actions') && req.user!.role !== 'Supervisor';
      res.json({ ...data, can_apply: canApply });
    } catch (err) {
      sendErr(res, err, next);
    }
  },
);

const applySpeedSchema = z.object({
  suggestion_id: z.string().uuid(),
});

stage7Router.post(
  '/machines/:id/apply-speed-factor',
  requireAuth,
  requireCsrf,
  requireCapability('planning_actions', 'edit'),
  async (req, res, next) => {
    try {
      const parsed = applySpeedSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(422).json({ error: { code: 'invalid_input', message: 'Valid suggestion_id is required.' } });
        return;
      }
      const machineId = String(req.params.id || '').trim();
      const out = await withTransaction((client) =>
        applyMachineSpeedFactorTx(client, machineId, parsed.data.suggestion_id, req.user!.id),
      );
      res.json(out);
    } catch (err) {
      sendErr(res, err, next);
    }
  },
);

// ============================================================
// Section 15.5 Ask Assistant panel (authenticated, read-only)
// ============================================================
stage7Router.get('/ask/status', requireAuth, requireCsrf, (_req, res) => {
  res.json({ configured: isAskConfigured() });
});

stage7Router.get('/ask/conversation', requireAuth, requireCsrf, async (req, res, next) => {
  try {
    const data = await getUserAskConversation(req.user!.id);
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

const askMessageSchema = z.object({
  question: z.string().min(1).max(2000),
});

stage7Router.post('/ask/message', requireAuth, requireCsrf, async (req, res, next) => {
  try {
    const parsed = askMessageSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'invalid_input', message: 'Enter a question (up to 2000 characters).' } });
      return;
    }
    const out = await askAssistant(
      {
        id: req.user!.id,
        name: req.user!.name,
        role: req.user!.role,
        employee_id: req.user!.employee_id,
        division_scope: req.user!.division_scope,
      },
      parsed.data.question,
    );
    res.status(201).json(out);
  } catch (err) {
    sendErr(res, err, next);
  }
});

stage7Router.delete('/ask/conversation', requireAuth, requireCsrf, async (req, res, next) => {
  try {
    await clearUserAskConversation(req.user!.id);
    res.status(204).end();
  } catch (err) {
    sendErr(res, err, next);
  }
});

// ============================================================
// Section 17.6 ERP Adapter status (disabled stub)
// ============================================================
stage7Router.get(
  '/erp/status',
  requireAuth,
  requireCsrf,
  requireCapability('settings_users', 'view'),
  (_req, res) => {
    res.json(getErpAdapterStatus());
  },
);

// ============================================================
// Protected internal scheduler job endpoints (SCHEDULER_SECRET)
// ============================================================
function requireSchedulerSecret(req: Request, res: Response, next: NextFunction): void {
  const bearer = req.headers.authorization?.startsWith('Bearer ')
    ? req.headers.authorization.slice(7).trim()
    : undefined;
  const headerSecret = typeof req.headers['x-scheduler-secret'] === 'string'
    ? req.headers['x-scheduler-secret']
    : undefined;
  const check = verifySchedulerSecret(headerSecret || bearer);
  if (!check.ok) {
    res.status(check.status).json({ error: { code: 'scheduler_unauthorized', message: check.message } });
    return;
  }
  next();
}

internalJobsRouter.get('/jobs', requireSchedulerSecret, (_req, res) => {
  res.json({ jobs: [...SCHEDULED_JOB_NAMES] });
});

internalJobsRouter.post('/jobs/:name', requireSchedulerSecret, async (req, res, next) => {
  try {
    const jobName = String(req.params.name || '').trim();
    if (!isValidScheduledJobName(jobName)) {
      res.status(404).json({ error: { code: 'unknown_job', message: `Unknown scheduled job: ${jobName}.` } });
      return;
    }
    const result = await executeScheduledJob(jobName);
    res.json({ ok: true, job: jobName, result });
  } catch (err) {
    sendErr(res, err, next);
  }
});
