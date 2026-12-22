import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { assertSeparateTestDatabase, getPool, isDatabaseConfigured, query } from '../src/server/db/pool.js';
import { runMigrations } from '../src/server/db/migrate.js';
import { hashPassword, verifyPassword } from '../src/server/auth/password.js';
import { cleanTestDatabase, restoreDatabaseUrlEnv } from './helpers/cleanTestDb.js';

const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
const requireDbTests = process.env.REQUIRE_DB_TESTS === '1';

if (requireDbTests && !testDbUrl) {
  throw new Error('REQUIRE_DB_TESTS=1 is set, but TEST_DATABASE_URL is missing. Refusing to skip database tests.');
}

describe('Stage 1 — Database Integration Tests (requires TEST_DATABASE_URL)', { skip: !testDbUrl ? 'TEST_DATABASE_URL is not configured in Secrets.' : false }, () => {
  const origDbUrl = process.env.DATABASE_URL;
  let dbVerified = false;

  after(async () => {
    try {
      if (testDbUrl && isDatabaseConfigured()) {
        await getPool().end().catch(() => {});
      }
      if (dbVerified) {
        await cleanTestDatabase(origDbUrl);
      }
    } finally {
      restoreDatabaseUrlEnv(origDbUrl);
    }
  });

  it('refuses to run against DATABASE_URL and runs idempotent migrations', async () => {
    assertSeparateTestDatabase();
    dbVerified = true;
    process.env.DATABASE_URL = testDbUrl;
    await runMigrations();
    await runMigrations();
    const res = await query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM schema_migrations`);
    assert.ok(Number(res.rows[0].cnt) >= 1);
  });

  it('starts completely empty of business records', async () => {
    for (const table of ['divisions', 'departments', 'customers', 'items', 'machines', 'employees', 'orders', 'stock_balances']) {
      const r = await query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM ${table}`);
      assert.equal(Number(r.rows[0].cnt), 0, `${table} must start empty`);
    }
    const solver = await query<{ value: boolean }>(`SELECT value FROM settings WHERE key = 'solver_enabled'`);
    assert.equal(solver.rows[0]?.value, false);
  });

  it('enforces append-only audit_logs trigger against UPDATE and DELETE', async () => {
    const ins = await query<{ id: string }>(
      `INSERT INTO audit_logs (entity, entity_id, action, after_json) VALUES ('test', '1', 'Create', '{}'::jsonb) RETURNING id`,
    );
    await assert.rejects(() => query(`UPDATE audit_logs SET action = 'Delete' WHERE id = $1`, [ins.rows[0].id]));
    await assert.rejects(() => query(`DELETE FROM audit_logs WHERE id = $1`, [ins.rows[0].id]));
  });

  it('stores Argon2id password hashes for users and enforces D9 minimum 10 characters', async () => {
    await assert.rejects(() => hashPassword('NineChar9'));
    const h = await hashPassword('AdminTestPass9');
    assert.equal(await verifyPassword('AdminTestPass9', h), true);
    assert.equal(await verifyPassword('WrongPass1', h), false);
  });
});
