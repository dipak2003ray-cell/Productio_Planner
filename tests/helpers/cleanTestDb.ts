import pg from 'pg';
import { assertSeparateTestDatabase } from '../../src/server/db/pool.js';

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
 */
export async function cleanTestDatabase(originalDatabaseUrl?: string | undefined): Promise<void> {
  const prevUrl = process.env.DATABASE_URL;
  if (arguments.length > 0) {
    restoreDatabaseUrlEnv(originalDatabaseUrl);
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
