import type { Request, Response, NextFunction } from 'express';
import { query, isDatabaseConfigured } from '../db/pool.js';
import { canEdit, canView, type Capability } from '../../shared/rbac.js';
import type { Role } from '../../shared/constants.js';
import { hashToken } from './password.js';
import {
  clearSessionCookies,
  generateCsrfToken,
  getCsrfCookie,
  getSessionCookie,
  requireCsrf,
  requireSameOrigin,
  setSessionCookies,
} from './cookies.js';

export { requireCsrf, requireSameOrigin };

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  role: Role;
  division_scope: string[];
  employee_id: string | null;
  operator_language: 'en' | 'hi' | 'bn';
  menu_collapsed: boolean;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthUser;
      sessionId?: string;
    }
  }
}

const DEFAULT_TIMEOUT_HOURS = 12;

export async function getSessionTimeoutHours(): Promise<number> {
  try {
    const res = await query<{ value: unknown }>(
      `SELECT value FROM settings WHERE key = 'session_timeout_hours' LIMIT 1`,
    );
    const num = Number(res.rows[0]?.value);
    return Number.isFinite(num) && num >= 1 && num <= 168 ? num : DEFAULT_TIMEOUT_HOURS;
  } catch {
    return DEFAULT_TIMEOUT_HOURS;
  }
}

export async function requireAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  if (!isDatabaseConfigured()) {
    res.status(503).json({
      error: {
        code: 'database_not_configured',
        message: 'Database is not configured. Set DATABASE_URL in Secrets.',
      },
    });
    return;
  }

  const token = getSessionCookie(req);
  if (!token) {
    res.status(401).json({ error: { code: 'unauthorized', message: 'Please sign in.' } });
    return;
  }

  try {
    const tokenHash = hashToken(token);
    const result = await query<AuthUser & {
      session_id: string;
      status: string;
      last_activity_at: Date;
      expires_at: Date;
    }>(
      `SELECT s.id AS session_id, s.last_activity_at, s.expires_at,
              u.id, u.name, u.email, u.role, u.division_scope, u.employee_id,
              u.operator_language, u.menu_collapsed, u.status
         FROM sessions s
         JOIN users u ON u.id = s.user_id
        WHERE s.token_hash = $1
          AND s.revoked_at IS NULL
          AND u.is_active = true
        LIMIT 1`,
      [tokenHash],
    );

    const row = result.rows[0];
    if (!row || row.status !== 'Active') {
      clearSessionCookies(res);
      res.status(401).json({ error: { code: 'unauthorized', message: 'Session is invalid or ended.' } });
      return;
    }

    const now = Date.now();
    const timeoutHours = await getSessionTimeoutHours();
    const idleCutoff = row.last_activity_at.getTime() + timeoutHours * 3600_000;
    if (now > idleCutoff || now > row.expires_at.getTime()) {
      await query(`UPDATE sessions SET revoked_at = now() WHERE id = $1`, [row.session_id]);
      clearSessionCookies(res);
      res.status(401).json({ error: { code: 'session_expired', message: 'Your session expired after inactivity. Please sign in again.' } });
      return;
    }

    // Slide activity window at most once per minute to avoid unnecessary DB writes
    if (now - row.last_activity_at.getTime() > 60_000) {
      await query(
        `UPDATE sessions SET last_activity_at = now(), expires_at = now() + ($2 || ' hours')::interval WHERE id = $1`,
        [row.session_id, String(timeoutHours)],
      );
      const csrfToken = getCsrfCookie(req) || generateCsrfToken();
      setSessionCookies(res, token, csrfToken, timeoutHours);
    }

    req.sessionId = row.session_id;
    req.user = {
      id: row.id,
      name: row.name,
      email: row.email,
      role: row.role,
      division_scope: row.division_scope || [],
      employee_id: row.employee_id,
      operator_language: row.operator_language,
      menu_collapsed: row.menu_collapsed,
    };
    next();
  } catch (err) {
    next(err);
  }
}

export function requireCapability(capability: Capability, mode: 'view' | 'edit') {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: { code: 'unauthorized', message: 'Please sign in.' } });
      return;
    }
    const allowed = mode === 'edit' ? canEdit(req.user.role, capability) : canView(req.user.role, capability);
    if (!allowed) {
      res.status(403).json({
        error: {
          code: 'forbidden',
          message: `Your role (${req.user.role}) does not have permission for this action.`,
        },
      });
      return;
    }
    next();
  };
}

// In-memory sliding window rate limiter: 120 requests per minute per session/user or IP (Section 19)
const buckets = new Map<string, number[]>();
const WINDOW_MS = 60_000;
const MAX_REQUESTS = 120;
let lastPruneAt = 0;

function pruneExpiredBuckets(now: number): void {
  if (now - lastPruneAt < WINDOW_MS && buckets.size < 2000) return;
  lastPruneAt = now;
  for (const [key, timestamps] of buckets.entries()) {
    const fresh = timestamps.filter((t) => now - t < WINDOW_MS);
    if (fresh.length === 0) buckets.delete(key);
    else if (fresh.length !== timestamps.length) buckets.set(key, fresh);
  }
}

export function rateLimitMiddleware(req: Request, res: Response, next: NextFunction): void {
  const sessionCookie = getSessionCookie(req);
  const key = req.user
    ? `u:${req.user.id}`
    : sessionCookie
      ? `s:${hashToken(sessionCookie).slice(0, 16)}`
      : `ip:${req.ip || 'unknown'}`;
  const now = Date.now();
  pruneExpiredBuckets(now);
  const hits = (buckets.get(key) || []).filter((t) => now - t < WINDOW_MS);
  if (hits.length >= MAX_REQUESTS) {
    res.status(429).json({
      error: {
        code: 'rate_limited',
        message: 'Too many requests. Please wait a minute and try again.',
      },
    });
    return;
  }
  hits.push(now);
  buckets.set(key, hits);
  next();
}
