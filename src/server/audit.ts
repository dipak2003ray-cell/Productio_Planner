import type pg from 'pg';
import { query } from './db/pool.js';

export type AuditAction = 'Create' | 'Update' | 'Delete' | 'Schedule' | 'Login' | 'Export';

export interface AuditEntryInput {
  userId?: string | null;
  entity: string;
  entityId?: string | null;
  action: AuditAction;
  before?: unknown;
  after?: unknown;
}

const REDACT_KEYS = new Set([
  'password',
  'password_hash',
  'invite_token_hash',
  'reset_token_hash',
  'token_hash',
  'gemini_api_key',
  'api_key',
  'apikey',
  'scheduler_secret',
  'mail_app_password',
  'smtp_password',
  'smtp_user',
  'token',
  'authorization',
  'x-scheduler-secret',
]);

function redact(value: unknown): unknown {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(redact);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (REDACT_KEYS.has(k.toLowerCase())) {
      out[k] = '[redacted]';
    } else {
      out[k] = redact(v);
    }
  }
  return out;
}

export async function writeAuditLog(
  entry: AuditEntryInput,
  client?: pg.PoolClient,
): Promise<void> {
  const sql = `
    INSERT INTO audit_logs (user_id, entity, entity_id, action, before_json, after_json, created_by, updated_by)
    VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $1, $1)
  `;
  const params = [
    entry.userId ?? null,
    entry.entity,
    entry.entityId ?? null,
    entry.action,
    entry.before !== undefined ? JSON.stringify(redact(entry.before)) : null,
    entry.after !== undefined ? JSON.stringify(redact(entry.after)) : null,
  ];
  if (client) {
    await client.query(sql, params);
  } else {
    await query(sql, params);
  }
}
