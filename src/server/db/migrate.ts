import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type pg from 'pg';
import { getPool, isDatabaseConfigured } from './pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export async function runMigrations(clientOrPool?: pg.Pool | pg.PoolClient): Promise<string[]> {
  const db = clientOrPool ?? getPool();
  const migrationsDir = path.join(__dirname, 'migrations');
  const files = (await fs.readdir(migrationsDir))
    .filter((f) => f.endsWith('.sql'))
    .sort();

  const applied: string[] = [];
  for (const file of files) {
    const version = file.replace(/\.sql$/, '');
    const existsRes = await db
      .query('SELECT to_regclass(\'public.schema_migrations\') AS reg')
      .then(async (r) => {
        if (!r.rows[0]?.reg) return false;
        const m = await db.query('SELECT 1 FROM schema_migrations WHERE version = $1', [version]);
        return (m.rowCount ?? 0) > 0;
      });
    if (existsRes) continue;

    const sql = await fs.readFile(path.join(migrationsDir, file), 'utf8');
    await db.query('BEGIN');
    try {
      await db.query(sql);
      await db.query('COMMIT');
      applied.push(version);
    } catch (err) {
      await db.query('ROLLBACK');
      throw err;
    }
  }
  return applied;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectRun) {
  if (!isDatabaseConfigured()) {
    console.error('Cannot run migrations: DATABASE_URL is not configured.');
    process.exit(1);
  }
  runMigrations()
    .then((applied) => {
      console.log(
        applied.length > 0
          ? `Applied migrations: ${applied.join(', ')}`
          : 'Database schema is already up to date.',
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
