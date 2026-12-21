import crypto from 'node:crypto';
import { argon2idAsync } from '@noble/hashes/argon2.js';

// OWASP-aligned Argon2id parameters tuned for responsive pure-JS execution
const DEFAULT_M = 19456; // 19 MiB
const DEFAULT_T = 2;
const DEFAULT_P = 1;
const DK_LEN = 32;

export async function hashPassword(password: string): Promise<string> {
  if (!password || password.length < 10) {
    throw new Error('Password must be at least 10 characters long.');
  }
  const salt = crypto.randomBytes(16);
  const hash = await argon2idAsync(password, salt, {
    m: DEFAULT_M,
    t: DEFAULT_T,
    p: DEFAULT_P,
    dkLen: DK_LEN,
  });
  const saltB64 = Buffer.from(salt).toString('base64').replace(/=+$/, '');
  const hashB64 = Buffer.from(hash).toString('base64').replace(/=+$/, '');
  return `$argon2id$v=19$m=${DEFAULT_M},t=${DEFAULT_T},p=${DEFAULT_P}$${saltB64}$${hashB64}`;
}

export async function verifyPassword(password: string, encoded: string): Promise<boolean> {
  try {
    const parts = encoded.split('$');
    if (parts.length !== 6 || parts[1] !== 'argon2id') return false;
    const paramsPart = parts[3];
    const mMatch = /m=(\d+)/.exec(paramsPart);
    const tMatch = /t=(\d+)/.exec(paramsPart);
    const pMatch = /p=(\d+)/.exec(paramsPart);
    if (!mMatch || !tMatch || !pMatch) return false;

    const m = Number(mMatch[1]);
    const t = Number(tMatch[1]);
    const p = Number(pMatch[1]);
    const salt = Buffer.from(parts[4], 'base64');
    const expected = Buffer.from(parts[5], 'base64');

    const derived = await argon2idAsync(password, salt, {
      m,
      t,
      p,
      dkLen: expected.length,
    });
    const derivedBuf = Buffer.from(derived);
    if (derivedBuf.length !== expected.length) return false;
    return crypto.timingSafeEqual(derivedBuf, expected);
  } catch {
    return false;
  }
}

export function hashToken(rawToken: string): string {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

export function generateOpaqueToken(): string {
  return crypto.randomBytes(32).toString('base64url');
}
