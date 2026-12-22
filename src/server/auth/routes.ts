import { Router } from 'express';
import { z } from 'zod';
import { query, isDatabaseConfigured, withTransaction } from '../db/pool.js';
import { generateOpaqueToken, hashPassword, hashToken, verifyPassword } from './password.js';
import { getSessionTimeoutHours, requireAuth, requireCsrf, requireSameOrigin } from './middleware.js';
import {
  clearSessionCookies,
  generateCsrfToken,
  getCsrfCookie,
  refreshCsrfCookie,
  setSessionCookies,
} from './cookies.js';
import { writeAuditLog } from '../audit.js';
import { PERMISSION_MATRIX } from '../../shared/rbac.js';

export const authRouter = Router();

const MAX_FAILED_ATTEMPTS = 5;
const LOCK_MINUTES = 15;

export function getEnvAdminBootstrapState(): {
  configured: boolean;
  valid: boolean;
  email: string;
  password: string;
  error?: string;
} {
  const email = (process.env.ADMIN_EMAIL || '').trim().toLowerCase();
  const password = process.env.ADMIN_PASSWORD || '';
  if (!email || !password) {
    return { configured: false, valid: false, email, password };
  }
  if (password.length < 10) {
    return {
      configured: true,
      valid: false,
      email,
      password,
      error: 'ADMIN_PASSWORD in Secrets must be at least 10 characters long. Update it and restart the server.',
    };
  }
  return { configured: true, valid: true, email, password };
}

/**
 * Bootstraps the first Admin user ONLY from ADMIN_EMAIL and ADMIN_PASSWORD env vars.
 * Never invents passwords, never exposes public creation endpoints, and never seeds business data.
 */
export async function ensureEnvAdminUser(): Promise<void> {
  if (!isDatabaseConfigured()) return;
  const state = getEnvAdminBootstrapState();
  if (!state.configured) return;

  const existing = await query<{ id: string }>(
    `SELECT id FROM users WHERE LOWER(email) = $1 AND is_active = true LIMIT 1`,
    [state.email],
  );
  if ((existing.rowCount ?? 0) > 0) return;

  if (!state.valid) {
    console.warn(
      JSON.stringify({
        level: 'warn',
        msg: 'Skipped ADMIN_EMAIL/ADMIN_PASSWORD bootstrap',
        detail: 'ADMIN_PASSWORD must be at least 10 characters long. Update the secret and restart the server.',
      }),
    );
    return;
  }

  const pwHash = await hashPassword(state.password);
  await withTransaction(async (client) => {
    const ins = await client.query<{ id: string }>(
      `INSERT INTO users (name, email, password_hash, role, status, operator_language)
       VALUES ($1, $2, $3, 'Admin', 'Active', 'en')
       ON CONFLICT DO NOTHING
       RETURNING id`,
      ['Administrator', state.email, pwHash],
    );
    if (ins.rows[0]) {
      await writeAuditLog(
        {
          userId: ins.rows[0].id,
          entity: 'user',
          entityId: ins.rows[0].id,
          action: 'Create',
          after: { email: state.email, role: 'Admin', source: 'env_bootstrap' },
        },
        client,
      );
    }
  });
}

authRouter.get('/setup-status', async (_req, res) => {
  if (!isDatabaseConfigured()) {
    res.json({
      databaseConfigured: false,
      databaseConnected: false,
      hasActiveUsers: false,
      envAdminConfigured: false,
    });
    return;
  }
  const state = getEnvAdminBootstrapState();
  try {
    const countRes = await query<{ cnt: string }>(
      `SELECT COUNT(*)::text AS cnt FROM users WHERE is_active = true`,
    );
    const hasActiveUsers = Number(countRes.rows[0]?.cnt || '0') > 0;
    res.json({
      databaseConfigured: true,
      databaseConnected: true,
      hasActiveUsers,
      envAdminConfigured: state.valid,
      envAdminError: !hasActiveUsers && state.error ? state.error : undefined,
    });
  } catch {
    res.json({
      databaseConfigured: true,
      databaseConnected: false,
      hasActiveUsers: false,
      envAdminConfigured: state.valid,
      error: 'Could not connect to PostgreSQL using DATABASE_URL.',
    });
  }
});

const loginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().min(1),
});

authRouter.post('/login', requireSameOrigin, async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({
        error: { code: 'validation_error', message: 'Enter a valid email and password.' },
      });
      return;
    }
    const email = parsed.data.email.toLowerCase();
    const userRes = await query<{
      id: string;
      name: string;
      email: string;
      password_hash: string | null;
      role: string;
      division_scope: string[];
      employee_id: string | null;
      operator_language: 'en' | 'hi' | 'bn';
      menu_collapsed: boolean;
      status: string;
      failed_login_attempts: number;
      locked_until: Date | null;
    }>(
      `SELECT id, name, email, password_hash, role, division_scope, employee_id,
              operator_language, menu_collapsed, status, failed_login_attempts, locked_until
         FROM users
        WHERE LOWER(email) = $1 AND is_active = true
        LIMIT 1`,
      [email],
    );

    const user = userRes.rows[0];
    if (!user || user.status !== 'Active' || !user.password_hash) {
      res.status(401).json({ error: { code: 'invalid_credentials', message: 'Incorrect email or password.' } });
      return;
    }

    if (user.locked_until && user.locked_until.getTime() > Date.now()) {
      const mins = Math.max(1, Math.ceil((user.locked_until.getTime() - Date.now()) / 60_000));
      res.status(423).json({
        error: {
          code: 'account_locked',
          message: `Account is locked after too many wrong passwords. Try again in ${mins} minute(s).`,
        },
      });
      return;
    }

    const valid = await verifyPassword(parsed.data.password, user.password_hash);
    if (!valid) {
      const attempts = user.failed_login_attempts + 1;
      const shouldLock = attempts >= MAX_FAILED_ATTEMPTS;
      await query(
        `UPDATE users
            SET failed_login_attempts = $2,
                locked_until = CASE WHEN $3 THEN now() + ($4 || ' minutes')::interval ELSE NULL END,
                updated_at = now()
          WHERE id = $1`,
        [user.id, attempts, shouldLock, String(LOCK_MINUTES)],
      );
      await writeAuditLog({
        userId: user.id,
        entity: 'auth',
        entityId: user.id,
        action: 'Login',
        after: { ok: false, attempts, locked: shouldLock },
      });
      res.status(shouldLock ? 423 : 401).json({
        error: {
          code: shouldLock ? 'account_locked' : 'invalid_credentials',
          message: shouldLock
            ? `Account locked for ${LOCK_MINUTES} minutes after 5 wrong passwords.`
            : 'Incorrect email or password.',
        },
      });
      return;
    }

    const rawToken = generateOpaqueToken();
    const csrfToken = generateCsrfToken();
    const tokenHash = hashToken(rawToken);
    const timeoutHours = await getSessionTimeoutHours();

    await withTransaction(async (client) => {
      await client.query(
        `UPDATE users
            SET failed_login_attempts = 0, locked_until = NULL, last_login_at = now(), updated_at = now()
          WHERE id = $1`,
        [user.id],
      );
      await client.query(
        `INSERT INTO sessions (user_id, token_hash, expires_at)
         VALUES ($1, $2, now() + ($3 || ' hours')::interval)`,
        [user.id, tokenHash, String(timeoutHours)],
      );
      await writeAuditLog(
        {
          userId: user.id,
          entity: 'auth',
          entityId: user.id,
          action: 'Login',
          after: { ok: true, email: user.email },
        },
        client,
      );
    });

    setSessionCookies(res, rawToken, csrfToken, timeoutHours);

    res.json({
      user: {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        division_scope: user.division_scope || [],
        employee_id: user.employee_id,
        operator_language: user.operator_language,
        menu_collapsed: user.menu_collapsed,
      },
      permissions: Object.fromEntries(
        Object.entries(PERMISSION_MATRIX).map(([cap, roles]) => [cap, roles[user.role as keyof typeof roles] ?? '-']),
      ),
    });
  } catch (err) {
    next(err);
  }
});

authRouter.post('/logout', requireAuth, requireCsrf, async (req, res, next) => {
  try {
    await query(`UPDATE sessions SET revoked_at = now() WHERE id = $1`, [req.sessionId]);
    clearSessionCookies(res);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

authRouter.get('/me', requireAuth, async (req, res) => {
  const user = req.user!;
  if (!getCsrfCookie(req)) {
    const timeoutHours = await getSessionTimeoutHours();
    refreshCsrfCookie(res, generateCsrfToken(), timeoutHours);
  }
  res.json({
    user,
    permissions: Object.fromEntries(
      Object.entries(PERMISSION_MATRIX).map(([cap, roles]) => [cap, roles[user.role] ?? '-']),
    ),
  });
});

const prefsSchema = z.object({
  menu_collapsed: z.boolean().optional(),
  operator_language: z.enum(['en', 'hi', 'bn']).optional(),
});

authRouter.patch('/me/preferences', requireAuth, requireCsrf, async (req, res, next) => {
  try {
    const parsed = prefsSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'Invalid preference.' } });
      return;
    }
    const u = req.user!;
    const collapsed = parsed.data.menu_collapsed ?? u.menu_collapsed;
    const lang = parsed.data.operator_language ?? u.operator_language;
    await query(
      `UPDATE users SET menu_collapsed = $2, operator_language = $3, updated_at = now(), updated_by = $1 WHERE id = $1`,
      [u.id, collapsed, lang],
    );
    res.json({ menu_collapsed: collapsed, operator_language: lang });
  } catch (err) {
    next(err);
  }
});

const changePasswordSchema = z.object({
  current_password: z.string().min(1),
  new_password: z.string().min(10).max(200),
});

authRouter.post('/change-password', requireAuth, requireCsrf, async (req, res, next) => {
  try {
    const parsed = changePasswordSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(422).json({ error: { code: 'validation_error', message: 'New password must be at least 10 characters.' } });
      return;
    }
    const resUser = await query<{ password_hash: string | null }>(
      `SELECT password_hash FROM users WHERE id = $1 LIMIT 1`,
      [req.user!.id],
    );
    const currentHash = resUser.rows[0]?.password_hash;
    if (!currentHash || !(await verifyPassword(parsed.data.current_password, currentHash))) {
      res.status(401).json({ error: { code: 'invalid_password', message: 'Current password is incorrect.' } });
      return;
    }
    const nextHash = await hashPassword(parsed.data.new_password);
    await withTransaction(async (client) => {
      await client.query(
        `UPDATE users SET password_hash = $2, updated_at = now(), updated_by = $1 WHERE id = $1`,
        [req.user!.id, nextHash],
      );
      await writeAuditLog(
        {
          userId: req.user!.id,
          entity: 'user',
          entityId: req.user!.id,
          action: 'Update',
          after: { password_changed: true },
        },
        client,
      );
    });
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});
