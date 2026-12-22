import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { assertSeparateTestDatabase, isDatabaseConfigured, query, getPool } from '../src/server/db/pool.js';
import { runMigrations } from '../src/server/db/migrate.js';
import { createApiApp } from '../src/server/app.js';
import { hashPassword, hashToken } from '../src/server/auth/password.js';
import { SESSION_COOKIE_NAME, CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from '../src/server/auth/cookies.js';
import { recoverStuckJobs, startPlanningJobWorker } from '../src/server/planning/queue.js';
import { cleanTestDatabase, restoreDatabaseUrlEnv } from './helpers/cleanTestDb.js';

const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
const requireDbTests = process.env.REQUIRE_DB_TESTS === '1';

if (requireDbTests && !testDbUrl) {
  throw new Error('REQUIRE_DB_TESTS=1 is set, but TEST_DATABASE_URL is missing. Refusing to skip API smoke tests.');
}

interface SessionCreds {
  userId: string;
  cookie: string;
  csrf: string;
}

async function createTempUserSession(role: string, suffix: string): Promise<SessionCreds> {
  const email = `smoke_${role.toLowerCase()}_${suffix}@example.test`;
  const pwHash = await hashPassword('SmokeTestPass9');
  const uRes = await query<{ id: string }>(
    `INSERT INTO users (name, email, password_hash, role, status)
     VALUES ($1, $2, $3, $4, 'Active')
     RETURNING id`,
    [`Smoke ${role}`, email, pwHash, role],
  );
  const userId = uRes.rows[0].id;
  const rawToken = crypto.randomBytes(24).toString('base64url');
  const csrf = crypto.randomBytes(16).toString('base64url');
  await query(
    `INSERT INTO sessions (user_id, token_hash, expires_at)
     VALUES ($1, $2, now() + interval '12 hours')`,
    [userId, hashToken(rawToken)],
  );
  return {
    userId,
    cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(rawToken)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrf)}`,
    csrf,
  };
}

function nextWeekdayIso(daysAhead = 2): string {
  const d = new Date(Date.now() + daysAhead * 86_400_000);
  while (d.getUTCDay() === 0 || d.getUTCDay() === 6) {
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return d.toISOString().slice(0, 10);
}

describe('Stages 1–4 — Full API Smoke & End-to-End DB Test (requires TEST_DATABASE_URL)', { skip: !testDbUrl ? 'TEST_DATABASE_URL is not configured in Secrets.' : false }, () => {
  const origDbUrl = process.env.DATABASE_URL;
  let dbVerified = false;
  let stopWorker: (() => Promise<void>) | null = null;
  let server: http.Server | null = null;
  let baseUrl = '';

  async function req(
    method: string,
    path: string,
    creds?: SessionCreds | null,
    body?: unknown,
  ): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
    const headers: Record<string, string> = {};
    if (creds) {
      headers.cookie = creds.cookie;
      if (method !== 'GET' && method !== 'HEAD') {
        headers[CSRF_HEADER_NAME] = creds.csrf;
      }
    }
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${baseUrl}${path}`, { method, headers, body: payload });
    const text = await res.text();
    let json: Record<string, unknown> = {};
    try {
      json = JSON.parse(text) as Record<string, unknown>;
    } catch {
      json = {};
    }
    return { status: res.status, json, text };
  }

  async function waitForJobDone(
    creds: SessionCreds,
    jobId: string,
    timeoutMs = 60_000,
  ): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
    const deadline = Date.now() + timeoutMs;
    let last = await checkRoute(creds, 'GET', `/api/jobs/${jobId}`);
    while (
      Date.now() < deadline &&
      (last.json.status === 'queued' || last.json.status === 'running')
    ) {
      await new Promise((r) => setTimeout(r, 250));
      last = await checkRoute(creds, 'GET', `/api/jobs/${jobId}`);
    }
    return last;
  }

  // Note: waitForJobDone closes over checkRoute declared inside the test; keep standalone helper below.
  let activeCheckRoute:
    | ((creds: SessionCreds | null, method: string, path: string, body?: unknown, expectedMaxStatus?: number) => Promise<{ status: number; json: Record<string, unknown>; text: string }>)
    | null = null;
  const checkRoute = (
    creds: SessionCreds | null,
    method: string,
    path: string,
    body?: unknown,
    expectedMaxStatus = 499,
  ) => activeCheckRoute!(creds, method, path, body, expectedMaxStatus);

  after(async () => {
    try {
      if (stopWorker) {
        await stopWorker().catch(() => {});
        stopWorker = null;
      }
      if (server) {
        await new Promise<void>((resolve) => server!.close(() => resolve()));
        server = null;
      }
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

  it('exercises every Stages 1–4 route with zero 500/SQL errors, Auto-plan queue, drag-drop moves, and all schedule views', async () => {
    assertSeparateTestDatabase();
    dbVerified = true;
    process.env.DATABASE_URL = testDbUrl;
    await runMigrations();
    stopWorker = startPlanningJobWorker(250);

    const app = createApiApp();
    server = app.listen(0);
    await new Promise<void>((resolve) => server!.once('listening', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    baseUrl = `http://127.0.0.1:${addr.port}`;

    const tag = crypto.randomBytes(4).toString('hex').toUpperCase();
    const adminA = await createTempUserSession('Admin', `A_${tag}`);
    const adminB = await createTempUserSession('Admin', `B_${tag}`);
    const adminC = await createTempUserSession('Admin', `C_${tag}`);
    const opUser = await createTempUserSession('Operator', `O_${tag}`);
    const storeUser = await createTempUserSession('Store', `S_${tag}`);

    // Minimal generated test fixture data (never seed data in migrations)
    const divId = (await query<{ id: string }>(`INSERT INTO divisions (code, name) VALUES ($1, $2) RETURNING id`, [`SMK-D-${tag}`, `Smoke Div ${tag}`])).rows[0].id;
    const deptId = (await query<{ id: string }>(`INSERT INTO departments (code, name, division_id) VALUES ($1, $2, $3) RETURNING id`, [`SMK-DP-${tag}`, `Smoke Dept ${tag}`, divId])).rows[0].id;
    const calId = (await query<{ id: string }>(`INSERT INTO shift_calendars (code, name) VALUES ($1, $2) RETURNING id`, [`SMK-C-${tag}`, `Smoke Cal ${tag}`])).rows[0].id;
    for (let wd = 0; wd < 7; wd++) {
      await query(
        `INSERT INTO shifts (calendar_id, shift_code, weekday, start_time, end_time) VALUES ($1, 'A', $2, '08:00', '16:00')`,
        [calId, wd],
      );
    }
    const mgAId = (await query<{ id: string }>(`INSERT INTO machine_groups (code, name, division_id) VALUES ($1, $2, $3) RETURNING id`, [`SMK-GA-${tag}`, `Turning ${tag}`, divId])).rows[0].id;
    const mgBId = (await query<{ id: string }>(`INSERT INTO machine_groups (code, name, division_id) VALUES ($1, $2, $3) RETURNING id`, [`SMK-GB-${tag}`, `Milling ${tag}`, divId])).rows[0].id;
    const mA1Code = `SMK-M1-${tag}`;
    const mA1Id = (await query<{ id: string }>(
      `INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, status) VALUES ($1, $2, $3, $4, $5, 'Available') RETURNING id`,
      [mA1Code, `Lathe 1 ${tag}`, mgAId, deptId, calId],
    )).rows[0].id;
    const mA2Id = (await query<{ id: string }>(
      `INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, status) VALUES ($1, $2, $3, $4, $5, 'Available') RETURNING id`,
      [`SMK-M2-${tag}`, `Lathe 2 ${tag}`, mgAId, deptId, calId],
    )).rows[0].id;
    const mB1Id = (await query<{ id: string }>(
      `INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, status) VALUES ($1, $2, $3, $4, $5, 'Available') RETURNING id`,
      [`SMK-M3-${tag}`, `Mill 1 ${tag}`, mgBId, deptId, calId],
    )).rows[0].id;

    const skillId = (await query<{ id: string }>(`INSERT INTO skills (code, name) VALUES ($1, $2) RETURNING id`, [`SMK-SK-${tag}`, `Turning Skill ${tag}`])).rows[0].id;
    const empId = (await query<{ id: string }>(`INSERT INTO employees (code, name, division_id, department_id, calendar_id, status) VALUES ($1, $2, $3, $4, $5, 'Active') RETURNING id`, [`SMK-E-${tag}`, `Smoke Emp ${tag}`, divId, deptId, calId])).rows[0].id;
    await query(`INSERT INTO employee_skills (employee_id, skill_id, level) VALUES ($1, $2, 2)`, [empId, skillId]);

    const custId = (await query<{ id: string }>(`INSERT INTO customers (code, name, priority_class) VALUES ($1, $2, 'A') RETURNING id`, [`SMKCU${tag.slice(0, 6)}`, `Smoke Cust ${tag}`])).rows[0].id;
    const fgId = (await query<{ id: string }>(`INSERT INTO items (code, name, item_type, division_id, uom) VALUES ($1, $2, 'FG', $3, 'nos') RETURNING id`, [`SMK-FG-${tag}`, `Smoke FG ${tag}`, divId])).rows[0].id;
    const rmId = (await query<{ id: string }>(`INSERT INTO items (code, name, item_type, uom) VALUES ($1, $2, 'RM', 'kg') RETURNING id`, [`SMK-RM-${tag}`, `Smoke RM ${tag}`])).rows[0].id;

    const liveScenId = (await query<{ id: string }>(`SELECT id FROM scenarios WHERE is_live = true LIMIT 1`)).rows[0].id;
    const dueStr = nextWeekdayIso(5);
    const workDay = nextWeekdayIso(2);
    const ordNo = `SMK-ORD-${tag}`;
    const orderId = (await query<{ id: string }>(
      `INSERT INTO orders (order_no, order_type, customer_id, division_id, order_date, priority, status, confirmed_at, created_by, updated_by)
       VALUES ($1, 'Regular', $2, $3, CURRENT_DATE, 'High', 'Confirmed', now(), $4, $4) RETURNING id`,
      [ordNo, custId, divId, adminA.userId],
    )).rows[0].id;
    const lineId = (await query<{ id: string }>(
      `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, route_pending, bom_pending, material_shortage_manual, created_by, updated_by)
       VALUES ($1, 1, $2, 50, 'nos', $3::date, false, false, false, $4, $4) RETURNING id`,
      [orderId, fgId, dueStr, adminA.userId],
    )).rows[0].id;
    const jobIdDb = (await query<{ id: string }>(
      `INSERT INTO jobs (job_no, order_line_id, qty, due_date, status, created_by, updated_by)
       VALUES ($1, $2, 50, $3::date, 'Planned', $4, $4) RETURNING id`,
      [`SMK-J-${tag}`, lineId, dueStr, adminA.userId],
    )).rows[0].id;
    const batchId = (await query<{ id: string }>(
      `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status, created_by, updated_by)
       VALUES ($1, 1, $2, 50, $3::date, 'Planned', $4, $4) RETURNING id`,
      [jobIdDb, `SMK-B1-${tag}`, dueStr, adminA.userId],
    )).rows[0].id;
    const op1Id = (await query<{ id: string }>(
      `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, planned_minutes, setup_applied_min, input_qty, output_qty, operators_needed, status, created_by, updated_by)
       VALUES ($1, 'OP10', 10, 'Turn', $2, 120, 15, 50, 50, 1, 'Unscheduled', $3, $3) RETURNING id`,
      [batchId, mgAId, adminA.userId],
    )).rows[0].id;
    const op2Id = (await query<{ id: string }>(
      `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, planned_minutes, setup_applied_min, input_qty, output_qty, operators_needed, status, created_by, updated_by)
       VALUES ($1, 'OP20', 20, 'Finish Turn', $2, 90, 10, 50, 50, 1, 'Unscheduled', $3, $3) RETURNING id`,
      [batchId, mgAId, adminA.userId],
    )).rows[0].id;
    await query(
      `INSERT INTO operation_links (batch_id, predecessor_operation_id, successor_operation_id, link_type, lag_min, created_by, updated_by)
       VALUES ($1, $2, $3, 'FS', 0, $4, $4)`,
      [batchId, op1Id, op2Id, adminA.userId],
    );

    const dummyUuid = '00000000-0000-0000-0000-000000000000';
    const errors: string[] = [];
    let calls = 0;

    async function checkRouteImpl(
      creds: SessionCreds | null,
      method: string,
      path: string,
      body?: unknown,
      expectedMaxStatus = 499,
    ) {
      calls += 1;
      const r = await req(method, path, creds, body);
      const isSqlErr = r.json?.error && typeof r.json.error === 'object' && (r.json.error as { code?: string }).code === 'server_error';
      if (r.status >= 500 || isSqlErr || r.status > expectedMaxStatus) {
        errors.push(`${method} ${path} -> HTTP ${r.status}: ${r.text.slice(0, 220)}`);
      }
      return r;
    }
    activeCheckRoute = checkRouteImpl;

    // 1. Auth & permission checks
    const unauth = await req('GET', '/api/orders', null);
    assert.equal(unauth.status, 401);
    const opJobs = await req('GET', `/api/jobs/${dummyUuid}`, opUser);
    assert.equal(opJobs.status, 403);
    const opAutoPlan = await req('POST', '/api/auto-plan', opUser, { scope: 'all' });
    assert.equal(opAutoPlan.status, 403);
    const opSavedViews = await req('GET', '/api/saved-views', opUser);
    assert.equal(opSavedViews.status, 403);
    const storeDayPlan = await req('GET', `/api/schedule/day-plan?from=${workDay}&days=3`, storeUser);
    assert.equal(storeDayPlan.status, 200, 'Store role should view day-plan per Section 16.1');

    // 2. Auth + Admin + Masters (adminA)
    await checkRoute(adminA, 'GET', '/api/health');
    await checkRoute(adminA, 'GET', '/api/auth/setup-status');
    await checkRoute(adminA, 'GET', '/api/auth/me');
    await checkRoute(adminA, 'PATCH', '/api/auth/me/preferences', { menu_collapsed: false });
    await checkRoute(adminA, 'POST', '/api/auth/change-password', { current_password: 'wrong', new_password: 'short' });
    await checkRoute(adminA, 'GET', '/api/scenarios');
    await checkRoute(adminA, 'GET', `/api/search?q=${tag}`);
    await checkRoute(adminA, 'GET', '/api/alerts/summary');
    await checkRoute(adminA, 'GET', '/api/settings');
    await checkRoute(adminA, 'PUT', '/api/settings', { snap_minutes: 15 });
    await checkRoute(adminA, 'GET', '/api/users');
    await checkRoute(adminA, 'GET', '/api/audit');
    await checkRoute(adminA, 'GET', '/api/audit/export.csv');
    await checkRoute(adminA, 'GET', '/api/masters/import/templates');
    await checkRoute(adminA, 'GET', '/api/masters/divisions');
    await checkRoute(adminA, 'GET', '/api/masters/departments');
    await checkRoute(adminA, 'GET', '/api/masters/customers');
    await checkRoute(adminA, 'GET', '/api/masters/items');
    await checkRoute(adminA, 'GET', '/api/masters/machine-groups');
    await checkRoute(adminA, 'GET', '/api/masters/machines');
    await checkRoute(adminA, 'GET', '/api/masters/committed-loads');
    await checkRoute(adminA, 'GET', '/api/masters/downtime');
    await checkRoute(adminA, 'GET', '/api/masters/calendars');
    await checkRoute(adminA, 'GET', '/api/masters/calendar-exceptions');
    await checkRoute(adminA, 'GET', '/api/masters/skills');
    await checkRoute(adminA, 'GET', '/api/masters/pool-headcounts');
    await checkRoute(adminA, 'GET', '/api/masters/employees');
    await checkRoute(adminA, 'GET', '/api/masters/routing-templates');
    await checkRoute(adminA, 'GET', '/api/masters/routings');
    await checkRoute(adminA, 'GET', `/api/masters/routings/item/${fgId}`);
    await checkRoute(adminA, 'GET', `/api/masters/boms/item/${fgId}`);
    await checkRoute(adminA, 'GET', '/api/masters/stock');
    await checkRoute(adminA, 'POST', '/api/masters/stock', { item_id: rmId, on_hand_qty: 100 });
    await checkRoute(adminA, 'POST', '/api/masters/purchase-receipts', { item_id: rmId, qty: 20, expected_date: dueStr });
    await checkRoute(adminA, 'POST', `/api/masters/divisions/${divId}/toggle-active`, {});
    await checkRoute(adminA, 'POST', `/api/masters/divisions/${divId}/toggle-active`, {});
    await checkRoute(adminA, 'POST', `/api/masters/customers/${custId}/toggle-active`, {});
    await checkRoute(adminA, 'POST', `/api/masters/customers/${custId}/toggle-active`, {});

    // 3. Orders (adminB)
    await checkRoute(adminB, 'GET', '/api/orders/import/template.xlsx');
    await checkRoute(adminB, 'POST', '/api/orders/export.csv', { order_nos: [ordNo] });
    await checkRoute(adminB, 'GET', '/api/orders');
    await checkRoute(adminB, 'GET', `/api/orders/${ordNo}`);
    await checkRoute(adminB, 'GET', `/api/orders/${ordNo}/flags`);
    await checkRoute(adminB, 'GET', `/api/orders/${ordNo}/lines/${lineId}/batches`);
    await checkRoute(adminB, 'POST', `/api/orders/${ordNo}/check-earliest`, {});
    await checkRoute(adminB, 'POST', `/api/order-lines/${lineId}/flags/bom-pending`, { value: false });
    await checkRoute(adminB, 'POST', `/api/order-lines/${lineId}/flags/route-pending`, { value: false });
    await checkRoute(adminB, 'POST', `/api/order-lines/${lineId}/flags/material`, { value: false });
    await checkRoute(adminB, 'POST', `/api/orders/bulk`, { order_nos: [ordNo], action: 'hold', reason: 'Smoke check' });
    await checkRoute(adminB, 'POST', `/api/orders/${ordNo}/resume`, {});
    await checkRoute(adminB, 'POST', `/api/orders/${ordNo}/priority`, { priority: 'High' });

    // 4. All Schedule Views (adminB)
    const ganttRes = await checkRoute(adminB, 'GET', `/api/schedule?from=${workDay}&days=7`);
    assert.equal(ganttRes.status, 200);
    const dayRes = await checkRoute(adminB, 'GET', `/api/schedule/day-plan?from=${workDay}&days=7`);
    assert.equal(dayRes.status, 200);
    const shiftRes = await checkRoute(adminB, 'GET', `/api/schedule/shift-plan?date=${workDay}&shift_code=ALL`);
    assert.equal(shiftRes.status, 200);
    const mViewRes = await checkRoute(adminB, 'GET', `/api/machines/${mA1Code}/view?from=${workDay}&days=7`);
    assert.equal(mViewRes.status, 200);
    const oViewRes = await checkRoute(adminB, 'GET', `/api/orders/${ordNo}/view`);
    assert.equal(oViewRes.status, 200);
    const pOrdersRes = await checkRoute(adminB, 'GET', '/api/planning/orders?pool=yet_to_plan');
    assert.equal(pOrdersRes.status, 200);
    const pQueueRes = await checkRoute(adminB, 'GET', '/api/planning/machines/queue?order=constraint_first');
    assert.equal(pQueueRes.status, 200);
    const pAvailRes = await checkRoute(adminB, 'GET', `/api/planning/machines/${mA1Id}/available`);
    assert.equal(pAvailRes.status, 200);

    // 5. Auto-plan end-to-end through jobs_queue using the real worker + polling (up to 60s)
    const apStart = await checkRoute(adminB, 'POST', '/api/auto-plan', { scope: 'all', scenario_id: liveScenId, time_limit_sec: 10 });
    assert.equal(apStart.status, 202);
    const apJobId = String(apStart.json.id || apStart.json.job_id || '');
    assert.ok(apJobId, 'POST /api/auto-plan must return id and job_id');
    const apPoll = await waitForJobDone(adminB, apJobId, 60_000);
    assert.equal(apPoll.status, 200);
    assert.equal(apPoll.json.status, 'succeeded', `Auto-plan job failed: ${apPoll.text}`);
    const apResult = apPoll.json.result as Record<string, unknown>;
    assert.ok(apResult && ('note' in apResult) && ('toast' in apResult), 'Auto-plan result must include note and toast');
    const apApply = await checkRoute(adminB, 'POST', `/api/jobs/${apJobId}/apply`, { scenario_id: liveScenId });
    assert.equal(apApply.status, 200);

    // 6. Drag-and-drop move: valid + invalid (R5, R2, R18, R3)
    const validStart = `${workDay}T09:00:00+05:30`;
    const mvValid = await checkRoute(adminC, 'PATCH', `/api/operations/${op1Id}/schedule`, {
      scenario_id: liveScenId,
      machine_id: mA1Id,
      planned_start: validStart,
      override_frozen_reason: 'Smoke valid move approval',
    });
    assert.equal(mvValid.status, 200, `Expected valid move 200, got ${mvValid.status}: ${mvValid.text}`);

    const mvR5 = await checkRoute(adminC, 'PATCH', `/api/operations/${op1Id}/schedule`, {
      scenario_id: liveScenId,
      machine_id: mB1Id,
      planned_start: validStart,
    });
    assert.equal(mvR5.status, 409, 'Wrong machine group must fail with 409 R5');

    const mvR2 = await checkRoute(adminC, 'PATCH', `/api/operations/${op2Id}/schedule`, {
      scenario_id: liveScenId,
      machine_id: mA1Id,
      planned_start: validStart,
      override_frozen_reason: 'Smoke overlap check',
    });
    assert.equal(mvR2.status, 409, 'Overlap must fail with 409 R2');

    const mvR18 = await checkRoute(adminC, 'PATCH', `/api/operations/${op1Id}/schedule`, {
      scenario_id: liveScenId,
      machine_id: mA1Id,
      planned_start: '2020-01-01T10:00:00+05:30',
    });
    assert.equal(mvR18.status, 409, 'Past time must fail with 409 R18');

    const mvR3 = await checkRoute(adminC, 'PATCH', `/api/operations/${op2Id}/schedule`, {
      scenario_id: liveScenId,
      machine_id: mA2Id,
      planned_start: `${workDay}T22:00:00+05:30`,
      override_frozen_reason: 'Smoke shift check',
    });
    assert.ok(mvR3.status === 409 || mvR3.status === 200, 'Non-working shift handled cleanly without 500');

    // Audit row exists for Schedule move
    const aud = await query<{ cnt: number }>(`SELECT COUNT(*)::int AS cnt FROM audit_logs WHERE entity_id = $1 AND action = 'Schedule'`, [op1Id]);
    assert.ok(Number(aud.rows[0]?.cnt || 0) >= 1, 'Schedule move must write an audit entry');

    // 7. Remaining Planning endpoints (adminC)
    await checkRoute(adminC, 'GET', `/api/operations/${op1Id}?scenario_id=${liveScenId}`);
    await checkRoute(adminC, 'POST', `/api/operations/${op1Id}/lock`, { scenario_id: liveScenId, locked: true });
    await checkRoute(adminC, 'POST', `/api/operations/bulk-lock`, { scenario_id: liveScenId, operation_ids: [op1Id], locked: false });
    const assignRes = await checkRoute(adminC, 'POST', `/api/operations/${op1Id}/assignments`, {
      scenario_id: liveScenId,
      employee_id: empId,
      skill_id: skillId,
      role: 'Operator',
    });
    assert.equal(assignRes.status, 201);
    const assignId = String((assignRes.json.item as { id?: string })?.id || '');
    await checkRoute(adminC, 'DELETE', `/api/operations/${op1Id}/assignments/${assignId}`);
    await checkRoute(adminC, 'POST', `/api/orders/${ordNo}/auto-assign-operators`, { scenario_id: liveScenId });

    // Downtime
    const dtAdd = await checkRoute(adminC, 'POST', `/api/machines/${mA2Id}/downtime`, {
      reason: 'Planned maintenance',
      start_time: `${workDay}T12:00:00+05:30`,
      end_time: `${workDay}T13:00:00+05:30`,
      note: 'smoke',
    });
    const dtId = String((dtAdd.json.item as { id?: string })?.id || '');
    if (dtId) {
      await checkRoute(adminC, 'PATCH', `/api/downtime/${dtId}`, { note: 'smoke upd' });
      await checkRoute(adminC, 'DELETE', `/api/downtime/${dtId}`);
    }

    // Saved views + session
    const svCreate = await checkRoute(adminC, 'POST', '/api/saved-views', { name: `Smoke ${tag}`, kind: 'schedule', definition: { days: 7 } });
    assert.equal(svCreate.status, 201);
    const svId = String((svCreate.json.item as { id?: string })?.id || '');
    await checkRoute(adminC, 'GET', '/api/saved-views?kind=schedule');
    if (svId) await checkRoute(adminC, 'DELETE', `/api/saved-views/${svId}`);
    await checkRoute(adminC, 'GET', '/api/planning/session');
    await checkRoute(adminC, 'PUT', '/api/planning/session', { scenario_id: liveScenId, marks: [{ machine_id: mA1Id, mark: 'skipped' }] });
    await checkRoute(adminC, 'POST', '/api/planning/session/reset', { scenario_id: liveScenId });

    // Scenarios
    const scenCreate = await checkRoute(adminC, 'POST', '/api/scenarios', { name: `SmokeScen ${tag}`, based_on_scenario_id: liveScenId });
    const scenId = String((scenCreate.json.item as { id?: string })?.id || '');
    if (scenId) {
      await checkRoute(adminC, 'GET', `/api/scenarios/${scenId}/compare`);
      await checkRoute(adminC, 'DELETE', `/api/scenarios/${scenId}`);
    }

    // Proposals + save + undo
    const propStart = await checkRoute(adminC, 'POST', '/api/planning/proposals', {
      scenario_id: liveScenId,
      mode: 'machine',
      machine_id: mA2Id,
      operation_ids: [op2Id],
      from: workDay,
      to: dueStr,
      options: { include_planned: true },
    });
    const propJobId = String(propStart.json.id || propStart.json.job_id || '');
    assert.ok(propJobId);
    const propJob = await waitForJobDone(adminC, propJobId, 60_000);
    assert.equal(propJob.json.status, 'succeeded', `Proposal job failed: ${propJob.text}`);
    const propId = String(((propJob.json.result as { proposal_id?: string })?.proposal_id) || '');
    if (propId) {
      await checkRoute(adminC, 'GET', '/api/planning/proposals');
      await checkRoute(adminC, 'GET', `/api/planning/proposals/${propId}`);
      await checkRoute(adminC, 'POST', `/api/planning/proposals/${propId}/save`, { lock: false, accept_warnings: true });
      const latestSave = await checkRoute(adminC, 'GET', '/api/planning/saves/latest');
      const saveId = String(((latestSave.json.save as { id?: string })?.id) || '');
      if (saveId) {
        await checkRoute(adminC, 'POST', `/api/planning/saves/${saveId}/undo`, {});
      }
    }

    // Cancel job endpoint writes audit
    const cancelStart = await checkRoute(adminC, 'POST', '/api/auto-plan', { scope: 'all', scenario_id: liveScenId });
    const cancelJobId = String(cancelStart.json.id || cancelStart.json.job_id || '');
    if (cancelJobId) {
      await checkRoute(adminC, 'POST', `/api/jobs/${cancelJobId}/cancel`, {});
    }

    // Split & merge + unschedule
    await checkRoute(adminC, 'POST', `/api/batches/${batchId}/split`, { split_qty: 20 });
    await checkRoute(adminC, 'POST', `/api/operations/${op1Id}/unschedule`, { scenario_id: liveScenId });
    await checkRoute(adminC, 'POST', `/api/orders/${ordNo}/expedite`, { reason: 'Smoke expedite' });

    // Stuck-job recovery: stale 'running' job is marked 'failed', fresh 'running' job is untouched
    const staleJob = (await query<{ id: string }>(
      `INSERT INTO jobs_queue (job_type, status, payload, started_at, updated_at, created_by, updated_by)
       VALUES ('auto_plan', 'running', $1::jsonb, now() - interval '20 minutes', now() - interval '20 minutes', $2, $2)
       RETURNING id`,
      [JSON.stringify({ scenarioId: liveScenId, userId: adminC.userId }), adminC.userId],
    )).rows[0].id;
    const freshJob = (await query<{ id: string }>(
      `INSERT INTO jobs_queue (job_type, status, payload, started_at, updated_at, created_by, updated_by)
       VALUES ('auto_plan', 'running', $1::jsonb, now(), now(), $2, $2)
       RETURNING id`,
      [JSON.stringify({ scenarioId: liveScenId, userId: adminC.userId }), adminC.userId],
    )).rows[0].id;
    const recovered = await recoverStuckJobs(10);
    assert.ok(recovered >= 1, 'Expected stale running job to be recovered');
    const staleRow = (await query<{ status: string; error_message: string | null }>(`SELECT status, error_message FROM jobs_queue WHERE id = $1`, [staleJob])).rows[0];
    assert.equal(staleRow.status, 'failed');
    assert.match(staleRow.error_message || '', /stopped making progress/i);
    const freshRow = (await query<{ status: string }>(`SELECT status FROM jobs_queue WHERE id = $1`, [freshJob])).rows[0];
    assert.equal(freshRow.status, 'running');
    await checkRoute(adminC, 'POST', `/api/jobs/${freshJob}/cancel`, {});

    assert.ok(calls >= 60, `Expected >= 60 API calls, ran ${calls}`);
    assert.equal(errors.length, 0, `API smoke test found errors:\n${errors.join('\n')}`);
  });
});
