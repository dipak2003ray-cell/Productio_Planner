import pg from 'pg';
import { assertSeparateTestDatabase, getPool, isDatabaseConfigured } from '../../src/server/db/pool.js';
import { runMigrations } from '../../src/server/db/migrate.js';

const NON_SYSTEM_TABLES = [
  'audit_logs',
  'alert_snoozes',
  'alerts',
  'purchase_requests',
  'purchase_request_counters',
  'planning_saves',
  'proposal_items',
  'proposals',
  'planning_sessions',
  'saved_views',
  'plan_runs',
  'jobs_queue',
  'despatch_lines',
  'despatches',
  'progress_logs',
  'material_issues',
  'material_requirements',
  'assignments',
  'operation_links',
  'operation_schedules',
  'operations',
  'batches',
  'job_bom_snapshot',
  'job_routing_links_snapshot',
  'job_routing_steps_snapshot',
  'jobs',
  'order_flag_events',
  'order_lines',
  'orders',
  'order_number_counters',
  'purchase_receipts_expected',
  'stock_balances',
  'price_lists',
  'bom_lines',
  'step_crew',
  'routing_links',
  'routing_steps',
  'routing_templates',
  'calendar_exceptions',
  'committed_loads',
  'machine_downtime',
  'machines',
  'machine_groups',
  'pool_adjustments',
  'skill_pool_headcounts',
  'leaves',
  'employee_skills',
  'sessions',
  'users',
  'employees',
  'departments',
  'skills',
  'holidays',
  'shift_breaks',
  'shifts',
  'shift_calendars',
  'customers',
  'items',
  'divisions',
] as const;

let activeSessionOriginalDbUrl: string | undefined;
let activeSessionDepth = 0;

export function restoreDatabaseUrlEnv(originalDatabaseUrl: string | undefined): void {
  if (originalDatabaseUrl === undefined) {
    delete process.env.DATABASE_URL;
  } else {
    process.env.DATABASE_URL = originalDatabaseUrl;
  }
}

/**
 * Cleans all non-system tables in TEST_DATABASE_URL so DB tests leave no rows behind
 * even when an assertion fails midway. Always guarded by assertSeparateTestDatabase().
 * Preserves schema_migrations, settings defaults, and the single Live scenario row.
 *
 * When called inside setupTestDatabase() / withTestDatabase(), automatically uses the
 * session's saved original DATABASE_URL even if called with no arguments.
 */
export async function cleanTestDatabase(originalDatabaseUrl?: string | undefined): Promise<void> {
  const prevUrl = process.env.DATABASE_URL;
  if (arguments.length > 0) {
    restoreDatabaseUrlEnv(originalDatabaseUrl);
  } else if (activeSessionDepth > 0) {
    restoreDatabaseUrlEnv(activeSessionOriginalDbUrl);
  }
  try {
    assertSeparateTestDatabase();
    const testUrl = (process.env.TEST_DATABASE_URL || '').trim();
    const pool = new pg.Pool({ connectionString: testUrl });
    try {
      // TRUNCATE does not fire row-level BEFORE DELETE triggers on audit_logs,
      // while leaving the append-only trigger intact for all normal UPDATE/DELETE queries.
      await pool.query(`TRUNCATE TABLE ${NON_SYSTEM_TABLES.join(', ')} RESTART IDENTITY CASCADE`);
      await pool.query(`DELETE FROM scenarios WHERE is_live = false`);
      await pool.query(`
        INSERT INTO scenarios (name, is_live, note)
        SELECT 'Live', true, 'Live shop-floor schedule'
        WHERE NOT EXISTS (SELECT 1 FROM scenarios WHERE is_live = true AND is_active = true)
      `);
    } finally {
      await pool.end();
    }
  } finally {
    restoreDatabaseUrlEnv(prevUrl);
  }
}

export interface TestDbSession {
  testDbUrl: string;
  originalDatabaseUrl: string | undefined;
  clean: () => Promise<void>;
  end: (opts?: { clean?: boolean }) => Promise<void>;
}

/**
 * Shared DB test setup helper for all database test files:
 * 1. Guards that TEST_DATABASE_URL is configured and separate from DATABASE_URL.
 * 2. Saves original DATABASE_URL and points process.env.DATABASE_URL at TEST_DATABASE_URL.
 * 3. Runs idempotent migrations (and optionally cleans non-system tables before the test).
 * 4. Guarantees app pool teardown, table cleanup, and DATABASE_URL restoration via session.end().
 */
export async function setupTestDatabase(options?: { cleanBefore?: boolean }): Promise<TestDbSession> {
  const originalDatabaseUrl = activeSessionDepth > 0 ? activeSessionOriginalDbUrl : process.env.DATABASE_URL;
  if (activeSessionDepth === 0) {
    assertSeparateTestDatabase();
    activeSessionOriginalDbUrl = originalDatabaseUrl;
  }
  const testDbUrl = (process.env.TEST_DATABASE_URL || '').trim();
  if (!testDbUrl) {
    throw new Error('TEST_DATABASE_URL is not configured.');
  }
  activeSessionDepth += 1;
  let ended = false;

  const clean = async () => {
    await cleanTestDatabase(originalDatabaseUrl);
  };

  process.env.DATABASE_URL = testDbUrl;
  try {
    await runMigrations();
    if (options?.cleanBefore) {
      await clean();
    }
  } catch (err) {
    activeSessionDepth = Math.max(0, activeSessionDepth - 1);
    if (activeSessionDepth === 0) {
      activeSessionOriginalDbUrl = undefined;
    }
    if (isDatabaseConfigured()) {
      await getPool().end().catch(() => {});
    }
    restoreDatabaseUrlEnv(originalDatabaseUrl);
    throw err;
  }

  return {
    testDbUrl,
    originalDatabaseUrl,
    clean,
    async end(endOpts?: { clean?: boolean }) {
      if (ended) return;
      ended = true;
      try {
        if (isDatabaseConfigured()) {
          await getPool().end().catch(() => {});
        }
        if (endOpts?.clean !== false) {
          await clean();
        }
      } finally {
        activeSessionDepth = Math.max(0, activeSessionDepth - 1);
        if (activeSessionDepth === 0) {
          activeSessionOriginalDbUrl = undefined;
          restoreDatabaseUrlEnv(originalDatabaseUrl);
        }
      }
    },
  };
}

/**
 * Runs a test body against TEST_DATABASE_URL with guaranteed cleanup and DATABASE_URL restoration
 * even when assertions throw.
 */
export async function withTestDatabase<T>(
  fn: (session: TestDbSession) => Promise<T>,
  options?: { cleanBefore?: boolean; cleanAfter?: boolean },
): Promise<T> {
  const session = await setupTestDatabase({ cleanBefore: options?.cleanBefore });
  try {
    return await fn(session);
  } finally {
    await session.end({ clean: options?.cleanAfter !== false });
  }
}

/**
 * Runs a DB test body inside a rolled-back PostgreSQL transaction using the shared test DB session.
 */
export async function withTestDbTransaction<T>(
  fn: (client: pg.PoolClient, session: TestDbSession) => Promise<T>,
  options?: { cleanBefore?: boolean; cleanAfter?: boolean },
): Promise<T> {
  return withTestDatabase(async (session) => {
    const pool = new pg.Pool({ connectionString: session.testDbUrl });
    let client: pg.PoolClient | null = null;
    try {
      client = await pool.connect();
      await client.query('BEGIN');
      return await fn(client, session);
    } finally {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
      await pool.end().catch(() => {});
    }
  }, options);
}
