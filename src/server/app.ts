import express, { type Request, type Response, type NextFunction } from 'express';
import path from 'node:path';
import { checkDatabaseHealth } from './db/pool.js';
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
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  // Health endpoint (Section 19)
  app.get('/api/health', async (_req, res) => {
    const db = await checkDatabaseHealth();
    res.status(db.connected || !db.configured ? 200 : 503).json({
      ok: db.connected,
      database: db.configured ? (db.connected ? 'connected' : 'error') : 'not_configured',
      queue: db.connected ? 'database_ready' : 'unavailable',
      message: db.error || null,
    });
  });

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
    console.error(JSON.stringify({ level: 'error', msg: pgErr?.message || 'Unexpected error', at: new Date().toISOString() }));
    res.status(pgErr?.status || 500).json({
      error: { code: 'server_error', message: 'An unexpected server error occurred.' },
    });
  });

  return app;
}
