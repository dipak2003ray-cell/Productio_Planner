import pg from 'pg';

const { Pool } = pg;

let poolInstance: pg.Pool | null = null;

export function isDatabaseConfigured(): boolean {
  return Boolean(process.env.DATABASE_URL && process.env.DATABASE_URL.trim().length > 0);
}

export function getPool(): pg.Pool {
  if (!isDatabaseConfigured()) {
    throw new Error('DATABASE_URL is not configured. Add DATABASE_URL in Secrets.');
  }
  if (!poolInstance) {
    poolInstance = new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 15,
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 5_000,
    });
  }
  return poolInstance;
}

export async function closePool(): Promise<void> {
  if (poolInstance) {
    const p = poolInstance;
    poolInstance = null;
    await p.end();
  }
}

export async function checkDatabaseHealth(): Promise<{
  configured: boolean;
  connected: boolean;
  error?: string;
}> {
  if (!isDatabaseConfigured()) {
    return {
      configured: false,
      connected: false,
      error: 'DATABASE_URL is not set in environment secrets.',
    };
  }
  try {
    const client = await getPool().connect();
    try {
      await client.query('SELECT 1');
      return { configured: true, connected: true };
    } finally {
      client.release();
    }
  } catch (err) {
    return {
      configured: true,
      connected: false,
      error: err instanceof Error ? err.message : 'Unable to connect to PostgreSQL.',
    };
  }
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[],
): Promise<pg.QueryResult<T>> {
  return getPool().query<T>(text, params);
}

export async function withTransaction<T>(fn: (client: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

function normalizeDbIdentity(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    let host = parsed.hostname.toLowerCase();
    if (host === '127.0.0.1' || host === '::1' || host === '[::1]') {
      host = 'localhost';
    }
    const port = parsed.port || '5432';
    const dbName = decodeURIComponent(parsed.pathname || '').replace(/^\/+/, '');
    return `${host}:${port}/${dbName}`;
  } catch {
    return null;
  }
}

export function assertSeparateTestDatabase(): void {
  const dbUrl = (process.env.DATABASE_URL || '').trim();
  const testUrl = (process.env.TEST_DATABASE_URL || '').trim();
  if (!testUrl) {
    throw new Error('TEST_DATABASE_URL is not configured.');
  }
  if (dbUrl) {
    if (dbUrl === testUrl) {
      throw new Error('Refusing to run tests: DATABASE_URL and TEST_DATABASE_URL must be different.');
    }
    const dbId = normalizeDbIdentity(dbUrl);
    const testId = normalizeDbIdentity(testUrl);
    if (dbId && testId && dbId === testId) {
      throw new Error('Refusing to run tests: DATABASE_URL and TEST_DATABASE_URL point to the same database.');
    }
  }
}
