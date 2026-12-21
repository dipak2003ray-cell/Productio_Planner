import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';

export const SESSION_COOKIE_NAME = 'pp_session';
export const CSRF_COOKIE_NAME = 'pp_csrf';
export const CSRF_HEADER_NAME = 'x-csrf-token';

export function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const key = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(rawVal);
    } catch {
      out[key] = rawVal;
    }
  }
  return out;
}

export function getSessionCookie(req: Request): string {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE_NAME] || '';
}

export function getCsrfCookie(req: Request): string {
  const cookies = parseCookies(req.headers.cookie);
  return cookies[CSRF_COOKIE_NAME] || '';
}

export function generateCsrfToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}

function buildCookieString(name: string, value: string, maxAgeSeconds: number, httpOnly: boolean): string {
  // Always Secure + SameSite=None + Partitioned so cookies work reliably inside
  // cross-origin HTTPS iframes (and browsers treat localhost as a secure context).
  const attrs = [
    `${name}=${encodeURIComponent(value)}`,
    'Path=/',
    `Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`,
    'Secure',
    'SameSite=None',
    'Partitioned',
  ];
  if (httpOnly) attrs.push('HttpOnly');
  return attrs.join('; ');
}

export function setSessionCookies(
  res: Response,
  rawSessionToken: string,
  csrfToken: string,
  timeoutHours: number,
): void {
  const maxAge = Math.max(60, Math.floor(timeoutHours * 3600));
  res.append('Set-Cookie', buildCookieString(SESSION_COOKIE_NAME, rawSessionToken, maxAge, true));
  res.append('Set-Cookie', buildCookieString(CSRF_COOKIE_NAME, csrfToken, maxAge, false));
}

export function refreshCsrfCookie(res: Response, csrfToken: string, timeoutHours: number): void {
  const maxAge = Math.max(60, Math.floor(timeoutHours * 3600));
  res.append('Set-Cookie', buildCookieString(CSRF_COOKIE_NAME, csrfToken, maxAge, false));
}

export function clearSessionCookies(res: Response): void {
  res.append('Set-Cookie', buildCookieString(SESSION_COOKIE_NAME, '', 0, true));
  res.append('Set-Cookie', buildCookieString(CSRF_COOKIE_NAME, '', 0, false));
}

function safeEqualStrings(a: string, b: string): boolean {
  const ab = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ab.length === 0 || ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

function extractRequestHost(req: Request): string {
  const fwd = req.headers['x-forwarded-host'];
  const raw = (Array.isArray(fwd) ? fwd[0] : fwd) || req.headers.host || '';
  // Take first host if comma-separated proxy list
  const first = raw.split(',')[0]?.trim().toLowerCase() || '';
  if (!first) return '';
  // Strip port safely (handle IPv6 bracket notation)
  if (first.startsWith('[')) {
    const end = first.indexOf(']');
    return end >= 0 ? first.slice(0, end + 1) : first;
  }
  return first.split(':')[0] || '';
}

export function verifyOrigin(req: Request): boolean {
  const origin = req.headers.origin;
  if (!origin) return true;
  if (origin === 'null') return false;
  let originHost = '';
  try {
    originHost = new URL(origin).hostname.toLowerCase();
  } catch {
    return false;
  }
  const expectedHost = extractRequestHost(req);
  if (!expectedHost) return false;
  return originHost === expectedHost;
}

export function verifyCsrfToken(req: Request): boolean {
  const cookieToken = getCsrfCookie(req);
  const headerVal = req.headers[CSRF_HEADER_NAME];
  const headerToken = Array.isArray(headerVal) ? headerVal[0] || '' : headerVal || '';
  if (!cookieToken || !headerToken) return false;
  return safeEqualStrings(cookieToken, headerToken);
}

export function requireSameOrigin(req: Request, res: Response, next: NextFunction): void {
  if (!verifyOrigin(req)) {
    res.status(403).json({
      error: {
        code: 'origin_mismatch',
        message: 'Request origin is not allowed.',
      },
    });
    return;
  }
  next();
}

export function requireCsrf(req: Request, res: Response, next: NextFunction): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    next();
    return;
  }
  if (!verifyOrigin(req)) {
    res.status(403).json({
      error: {
        code: 'origin_mismatch',
        message: 'Request origin is not allowed.',
      },
    });
    return;
  }
  if (!verifyCsrfToken(req)) {
    res.status(403).json({
      error: {
        code: 'csrf_invalid',
        message: 'Security verification failed. Reload the page and try again.',
      },
    });
    return;
  }
  next();
}
