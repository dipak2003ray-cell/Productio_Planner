import express, { type Request, type Response, type NextFunction } from 'express';
import path from 'node:path';
import { checkDatabaseHealth, query } from './db/pool.js';
import { authRouter } from './auth/routes.js';
import { rateLimitMiddleware } from './auth/middleware.js';
import { adminRouter } from './routes/admin.js';
import { mastersRouter } from './routes/masters.js';
import { ordersRouter } from './routes/orders.js';
import { planningRouter } from './routes/planning.js';
import { materialsRouter } from './routes/materials.js';
import { peopleRouter } from './routes/people.js';
import { constraintRouter } from './routes/constraint.js';
import { floorRouter } from './routes/floor.js';
import { despatchesRouter } from './routes/despatches.js';
import { metricsRouter } from './routes/metrics.js';
import { stage7Router, internalJobsRouter } from './routes/stage7.js';

export function isBlockedDocsPath(rawUrl: string): boolean {
  const withoutQuery = rawUrl.split('?')[0]?.split('#')[0] || '';
  let decoded = withoutQuery;
  for (let i = 0; i < 3; i++) {
    try {
      const next = decodeURIComponent(decoded);
      if (next === decoded) break;
      decoded = next;
    } catch {
      return true;
    }
  }
  const normalizedSlashes = decoded.replace(/\\+/g, '/');
  const posixNormalized = path.posix.normalize(normalizedSlashes).toLowerCase();
  const rawLower = normalizedSlashes.toLowerCase();

  if (posixNormalized === '/docs' || posixNormalized.startsWith('/docs/')) {
    return true;
  }
  // Block Vite /@fs/ reads or traversal segments pointing into docs
  if (rawLower.includes('/docs/') || rawLower.endsWith('/docs')) {
    // Allow genuine API routes that merely contain "/docs" in the future? None exist, keep strict.
    return !rawLower.startsWith('/api/');
  }
  return false;
}

export function docsBlockerMiddleware(req: Request, res: Response, next: NextFunction): void {
  const target = req.originalUrl || req.url || '';
  if (isBlockedDocsPath(target)) {
    res.status(404).json({ error: { code: 'not_found', message: 'Not found.' } });
    return;
  }
  next();
}

export function createApiApp(): express.Express {
  const app = express();

  app.set('trust proxy', 1);
  app.disable('x-powered-by');

  // Block any request attempting to reach /docs in both development and production.
  app.use(docsBlockerMiddleware);

  // Baseline security headers (omit X-Frame-Options so the preview iframe works).
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'same-origin');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (process.env.NODE_ENV === 'production') {
      res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    }
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  // Health endpoints (Section 19: database and queue status)
  const healthHandler = async (_req: Request, res: Response) => {
    const db = await checkDatabaseHealth();
    let queueInfo: { status: string; queued: number | null; running: number | null } = {
      status: db.connected ? 'ok' : 'unavailable',
      queued: null,
      running: null,
    };
    if (db.connected) {
      try {
        const qRes = await query<{ queued: string; running: string }>(
          `SELECT COUNT(*) FILTER (WHERE status = 'queued')::text AS queued,
                  COUNT(*) FILTER (WHERE status = 'running')::text AS running
             FROM jobs_queue
            WHERE is_active = true`,
        );
        queueInfo = {
          status: 'ok',
          queued: Number(qRes.rows[0]?.queued ?? 0),
          running: Number(qRes.rows[0]?.running ?? 0),
        };
      } catch {
        queueInfo = { status: 'degraded', queued: null, running: null };
      }
    }
    res.status(db.connected || !db.configured ? 200 : 503).json({
      ok: db.connected,
      database: db.configured ? (db.connected ? 'connected' : 'error') : 'not_configured',
      queue: queueInfo.status,
      queue_counts: { queued: queueInfo.queued, running: queueInfo.running },
      message: db.error || null,
    });
  };
  app.get('/health', healthHandler);
  app.get('/api/health', healthHandler);

  // Rate limit API calls (120 req/min per session/user or IP, Section 19)
  app.use('/api', rateLimitMiddleware);

  // API routers
  app.use('/api/auth', authRouter);
  app.use('/api', adminRouter);
  app.use('/api/masters', mastersRouter);
  app.use('/api', ordersRouter);
  app.use('/api', planningRouter);
  app.use('/api', materialsRouter);
  app.use('/api', peopleRouter);
  app.use('/api', constraintRouter);
  app.use('/api', floorRouter);
  app.use('/api', despatchesRouter);
  app.use('/api', metricsRouter);
  app.use('/api', stage7Router);
  app.use('/api/internal', internalJobsRouter);

  // API 404
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: { code: 'not_found', message: 'API endpoint not found.' } });
  });

  // Structured API error handler (never expose raw stack traces or credentials)
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const pgErr = err as { code?: string; message?: string; status?: number };
    if (pgErr?.code === '23505') {
      res.status(409).json({
        error: { code: 'duplicate', message: 'A record with this code or value already exists.' },
      });
      return;
    }
    if (pgErr?.code === '23503') {
      res.status(422).json({
        error: { code: 'invalid_reference', message: 'A referenced record does not exist.' },
      });
      return;
    }
    if (pgErr?.code === '23P01') {
      res.status(409).json({
        error: { code: 'overlap', message: 'This operation overlaps an existing scheduled block on the machine.' },
      });
      return;
    }
    if (pgErr?.message?.includes('File too large')) {
      res.status(413).json({
        error: { code: 'file_too_large', message: 'File size exceeds the 5 MB limit.' },
      });
      return;
    }
    let safeErrMsg = String(pgErr?.message || 'Unexpected error');
    for (const secretKey of ['GEMINI_API_KEY', 'SCHEDULER_SECRET', 'DATABASE_URL', 'ADMIN_PASSWORD', 'MAIL_APP_PASSWORD', 'SMTP_PASSWORD']) {
      const secretVal = (process.env[secretKey] || '').trim();
      if (secretVal && secretVal.length >= 4) {
        safeErrMsg = safeErrMsg.split(secretVal).join('[redacted]');
        if (secretKey === 'MAIL_APP_PASSWORD') {
          const noSpaces = secretVal.replace(/ /g, '');
          if (noSpaces.length >= 4 && noSpaces !== secretVal) {
            safeErrMsg = safeErrMsg.split(noSpaces).join('[redacted]');
          }
        }
      }
    }
    console.error(JSON.stringify({ level: 'error', msg: safeErrMsg, at: new Date().toISOString() }));
    res.status(pgErr?.status || 500).json({
      error: { code: 'server_error', message: 'An unexpected server error occurred.' },
    });
  });

  return app;
}
