import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import ExcelJS from 'exceljs';
import { query } from '../src/server/db/pool.js';
import { createApiApp } from '../src/server/app.js';
import { hashPassword, hashToken } from '../src/server/auth/password.js';
import { SESSION_COOKIE_NAME, CSRF_COOKIE_NAME, CSRF_HEADER_NAME } from '../src/server/auth/cookies.js';
import { recoverStuckJobs, startPlanningJobWorker } from '../src/server/planning/queue.js';
import { closeTestDatabasePool, setupTestDatabase, type TestDbSession } from './helpers/cleanTestDb.js';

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

async function createTempUserSession(role: string, suffix: string, employeeId: string | null = null): Promise<SessionCreds> {
  const email = `smoke_${role.toLowerCase()}_${suffix}@example.test`;
  const pwHash = await hashPassword('SmokeTestPass9');
  const uRes = await query<{ id: string }>(
    `INSERT INTO users (name, email, password_hash, role, employee_id, status)
     VALUES ($1, $2, $3, $4, $5, 'Active')
     RETURNING id`,
    [`Smoke ${role}`, email, pwHash, role, employeeId],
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

describe('Stages 1–5 — Full API Smoke & End-to-End DB Test (requires TEST_DATABASE_URL)', { skip: !testDbUrl ? 'TEST_DATABASE_URL is not configured in Secrets.' : false }, () => {
  let dbSession: TestDbSession | null = null;
  let stopWorker: (() => Promise<void>) | null = null;
  let server: http.Server | null = null;
  let baseUrl = '';

  async function req(
    method: string,
    path: string,
    creds?: SessionCreds | null,
    body?: unknown,
    extraHeaders?: Record<string, string>,
  ): Promise<{ status: number; json: Record<string, unknown>; text: string }> {
    const headers: Record<string, string> = { ...(extraHeaders || {}) };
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
    | ((creds: SessionCreds | null, method: string, path: string, body?: unknown, expectedMaxStatus?: number, extraHeaders?: Record<string, string>) => Promise<{ status: number; json: Record<string, unknown>; text: string }>)
    | null = null;
  const checkRoute = (
    creds: SessionCreds | null,
    method: string,
    path: string,
    body?: unknown,
    expectedMaxStatus = 499,
    extraHeaders?: Record<string, string>,
  ) => activeCheckRoute!(creds, method, path, body, expectedMaxStatus, extraHeaders);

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
    } finally {
      try {
        if (dbSession) {
          await dbSession.end();
          dbSession = null;
        }
      } finally {
        await closeTestDatabasePool();
      }
    }
  });

  it('exercises every Stages 1–5 route with zero 500/SQL errors, Auto-plan queue, drag-drop moves, and all schedule views', async () => {
    dbSession = await setupTestDatabase({ cleanBefore: true });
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
    const empId2 = (await query<{ id: string }>(`INSERT INTO employees (code, name, division_id, department_id, calendar_id, status) VALUES ($1, $2, $3, $4, $5, 'Active') RETURNING id`, [`SMK-E2-${tag}`, `Smoke Emp 2 ${tag}`, divId, deptId, calId])).rows[0].id;
    await query(`INSERT INTO employee_skills (employee_id, skill_id, level) VALUES ($1, $2, 2)`, [empId2, skillId]);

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
      extraHeaders?: Record<string, string>,
    ) {
      calls += 1;
      const r = await req(method, path, creds, body, extraHeaders);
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
    assert.ok(Array.isArray(apResult.batch_releases), 'Auto-plan result must include DBR batch_releases');
    const apApply = await checkRoute(adminB, 'POST', `/api/jobs/${apJobId}/apply`, { scenario_id: liveScenId });
    assert.equal(apApply.status, 200);
    const conAfterApply = await checkRoute(adminB, 'GET', '/api/constraint/overview');
    assert.equal(conAfterApply.status, 200);
    const rqAfterApply = (conAfterApply.json.release_queue as Array<{ batch_id?: string; planned_release_date?: string | null }>) || [];
    assert.ok(
      rqAfterApply.some((r) => r.batch_id === batchId && r.planned_release_date !== null),
      'Constraint release queue must receive DBR planned_release_date after Auto-plan apply',
    );

    // 6. Drag-and-drop move: valid (respecting FS link op1 -> op2) + invalid (R5, R2, R18, R3, R1a successor)
    // Auto-plan placed op1 (Turn, 120m) before op2 (Finish Turn, 90m) on the same day.
    // First move op2 (no successor) to a later slot on mA2 so op1 has room to move without breaking FS link.
    const validSuccStart = `${workDay}T12:00:00+05:30`;
    const mvSuccValid = await checkRoute(adminC, 'PATCH', `/api/operations/${op2Id}/schedule`, {
      scenario_id: liveScenId,
      machine_id: mA2Id,
      planned_start: validSuccStart,
      override_frozen_reason: 'Smoke valid successor move approval',
    });
    assert.equal(mvSuccValid.status, 200, `Expected valid successor move 200, got ${mvSuccValid.status}: ${mvSuccValid.text}`);

    // Now move op1 (120m: 09:00–11:00) before op2 (12:00–13:30) — FS link holds!
    const validStart = `${workDay}T09:00:00+05:30`;
    const mvValid = await checkRoute(adminC, 'PATCH', `/api/operations/${op1Id}/schedule`, {
      scenario_id: liveScenId,
      machine_id: mA1Id,
      planned_start: validStart,
      override_frozen_reason: 'Smoke valid move approval',
    });
    assert.equal(mvValid.status, 200, `Expected valid move 200, got ${mvValid.status}: ${mvValid.text}`);

    // Explicit R1a successor refusal: moving op1 to 10:30–12:30 would finish after op2 starts at 12:00.
    const mvR1aSucc = await checkRoute(adminC, 'PATCH', `/api/operations/${op1Id}/schedule`, {
      scenario_id: liveScenId,
      machine_id: mA1Id,
      planned_start: `${workDay}T10:30:00+05:30`,
      override_frozen_reason: 'Smoke R1a successor refusal check',
    });
    assert.equal(mvR1aSucc.status, 409, `Moving predecessor past successor start must fail with 409 R1a, got ${mvR1aSucc.status}: ${mvR1aSucc.text}`);
    assert.equal((mvR1aSucc.json.error as { code?: string })?.code, 'R1a', `Expected R1a code, got ${mvR1aSucc.text}`);
    assert.match(String((mvR1aSucc.json.error as { message?: string })?.message || ''), /Finish Turn/);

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
      const dtDel = await checkRoute(adminC, 'DELETE', `/api/downtime/${dtId}`);
      assert.equal(dtDel.status, 204);
      assert.equal(dtDel.text, '');
    }

    // Saved views + session
    const svCreate = await checkRoute(adminC, 'POST', '/api/saved-views', { name: `Smoke ${tag}`, kind: 'schedule', definition: { days: 7 } });
    assert.equal(svCreate.status, 201);
    const svId = String((svCreate.json.item as { id?: string })?.id || '');
    const svListBefore = await checkRoute(adminC, 'GET', '/api/saved-views?kind=schedule');
    assert.equal(svListBefore.status, 200);
    if (svId) {
      const svDel = await checkRoute(adminC, 'DELETE', `/api/saved-views/${svId}`);
      assert.equal(svDel.status, 204);
      assert.equal(svDel.text, '');
      const svListAfter = await checkRoute(adminC, 'GET', '/api/saved-views?kind=schedule');
      assert.equal(svListAfter.status, 200);
      const remaining = (svListAfter.json.items as Array<{ id?: string }>) || [];
      assert.ok(!remaining.some((v) => v.id === svId), 'Deleted saved view must not appear after refresh');
    }
    await checkRoute(adminC, 'GET', '/api/planning/session');
    await checkRoute(adminC, 'PUT', '/api/planning/session', { scenario_id: liveScenId, marks: [{ machine_id: mA1Id, mark: 'skipped' }] });
    const sessReset = await checkRoute(adminC, 'POST', '/api/planning/session/reset', { scenario_id: liveScenId });
    assert.equal(sessReset.status, 204);
    assert.equal(sessReset.text, '');

    // Scenarios
    const scenCreate = await checkRoute(adminC, 'POST', '/api/scenarios', { name: `SmokeScen ${tag}`, based_on_scenario_id: liveScenId });
    const scenId = String((scenCreate.json.item as { id?: string })?.id || '');
    if (scenId) {
      await checkRoute(adminC, 'GET', `/api/scenarios/${scenId}/compare`);
      const scenDel = await checkRoute(adminC, 'DELETE', `/api/scenarios/${scenId}`);
      assert.equal(scenDel.status, 204);
      assert.equal(scenDel.text, '');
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

    // 8. Stage 5 route coverage: Materials, People, Constraint, Campaigns, Alerts
    // 8a. Materials
    const matOv = await checkRoute(adminC, 'GET', '/api/materials/overview');
    assert.equal(matOv.status, 200);
    await checkRoute(adminC, 'GET', '/api/materials/export.csv');
    await checkRoute(adminC, 'GET', `/api/materials/items/${rmId}`);
    await checkRoute(adminC, 'GET', '/api/materials/shortages');
    const iqRes = await checkRoute(adminC, 'GET', '/api/materials/issue-queue');
    assert.equal(iqRes.status, 200);
    await checkRoute(adminC, 'GET', '/api/materials/import/template.xlsx');
    // Exercise stock import check & commit with a real Excel workbook
    const impWb = new ExcelJS.Workbook();
    const impStock = impWb.addWorksheet('Stock');
    impStock.addRow(['item_code', 'store', 'on_hand_qty', 'avg_cost']);
    impStock.addRow([`SMK-RM-${tag}`, 'Main', 75, 110]);
    const impRcpt = impWb.addWorksheet('Receipts');
    impRcpt.addRow(['item_code', 'po_no', 'supplier', 'qty', 'expected_date']);
    impRcpt.addRow([`SMK-RM-${tag}`, `PO-IMP-${tag}`, 'Smoke Imp', 15, dueStr]);
    const impBuf = Buffer.from(await impWb.xlsx.writeBuffer());
    const uploadStock = async (endpoint: string) => {
      const fd = new FormData();
      fd.append('file', new Blob([impBuf], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }), 'stock.xlsx');
      const r = await fetch(`${baseUrl}${endpoint}`, {
        method: 'POST',
        headers: { cookie: adminC.cookie, [CSRF_HEADER_NAME]: adminC.csrf },
        body: fd,
      });
      calls += 1;
      const text = await r.text();
      let json: Record<string, unknown> = {};
      try { json = JSON.parse(text) as Record<string, unknown>; } catch { json = {}; }
      return { status: r.status, json, text };
    };
    const impCheck = await uploadStock('/api/materials/import/check');
    assert.equal(impCheck.status, 200, `import/check failed: ${impCheck.text}`);
    assert.equal((impCheck.json.stock_rows as unknown[])?.length, 1);
    assert.equal((impCheck.json.errors as unknown[])?.length, 0);
    const impCommit = await uploadStock('/api/materials/import/commit');
    assert.equal(impCommit.status, 200, `import/commit failed: ${impCommit.text}`);
    assert.equal(impCommit.json.stock_imported, 1);
    assert.equal(impCommit.json.receipts_imported, 1);

    const adjMat = await checkRoute(adminC, 'POST', '/api/materials/adjustments', {
      item_id: rmId,
      store: 'Main',
      type: 'Receipt',
      qty: 50,
      unit_cost: 120,
      reason: 'Smoke opening receipt',
    });
    assert.equal(adjMat.status, 201, `Expected stock adjustment 201, got ${adjMat.status}: ${adjMat.text}`);
    const prCreate = await checkRoute(adminC, 'POST', '/api/materials/purchase-requests', {
      item_id: rmId,
      qty: 10,
      need_by: dueStr,
      reason: 'Smoke PR',
    });
    assert.equal(prCreate.status, 201);
    const prId = String((prCreate.json.item as { id?: string })?.id || prCreate.json.id || '');
    assert.ok(prId, 'POST /api/materials/purchase-requests must return id');
    await checkRoute(adminC, 'GET', '/api/materials/purchase-requests');
    await checkRoute(adminC, 'POST', '/api/materials/purchase-requests/bulk-shortages', {});
    const prOrd = await checkRoute(adminC, 'POST', `/api/materials/purchase-requests/${prId}/mark-ordered`, {
      po_no: `PO-SMK-${tag}`,
      supplier: 'Smoke Supplier',
      ordered_qty: 10,
      expected_date: dueStr,
    });
    assert.equal(prOrd.status, 200, `mark-ordered failed: ${prOrd.text}`);
    const prCancel = await checkRoute(adminC, 'POST', '/api/materials/purchase-requests', {
      item_id: rmId,
      qty: 5,
      need_by: dueStr,
      reason: 'Smoke cancel PR',
    });
    const prCancelId = String((prCancel.json.item as { id?: string })?.id || prCancel.json.id || '');
    assert.ok(prCancelId, 'Second PR create must return id');
    const prCanRes = await checkRoute(adminC, 'POST', `/api/materials/purchase-requests/${prCancelId}/cancel`, {});
    assert.equal(prCanRes.status, 200, `PR cancel failed: ${prCanRes.text}`);

    // Ensure a material_requirement exists so issue/return smoke tests always run
    let matReqRow = (await query<{ id: string }>(
      `SELECT id FROM material_requirements WHERE batch_id = $1 AND is_active = true LIMIT 1`,
      [batchId],
    )).rows[0];
    if (!matReqRow) {
      matReqRow = (await query<{ id: string }>(
        `INSERT INTO material_requirements (job_id, batch_id, step_code, rm_item_id, required_qty, status, needed_by, created_by, updated_by)
         VALUES ($1, $2, 'OP10', $3, 10, 'Short', $4::timestamptz, $5, $5) RETURNING id`,
        [jobIdDb, batchId, rmId, `${workDay}T08:00:00+05:30`, adminC.userId],
      )).rows[0];
    }
    const issueRes = await checkRoute(adminC, 'POST', '/api/materials/issue', {
      requirement_id: matReqRow.id,
      store: 'Main',
      qty: 1,
      note: 'Smoke issue',
    });
    assert.equal(issueRes.status, 201, `Expected issue 201, got ${issueRes.status}: ${issueRes.text}`);
    const returnRes = await checkRoute(adminC, 'POST', '/api/materials/return', {
      requirement_id: matReqRow.id,
      store: 'Main',
      qty: 1,
      reason: 'Smoke return',
    });
    assert.equal(returnRes.status, 201, `Expected return 201, got ${returnRes.status}: ${returnRes.text}`);
    const overIssue = await checkRoute(adminC, 'POST', '/api/materials/issue', {
      requirement_id: matReqRow.id,
      store: 'Main',
      qty: 999999,
      reason: 'Excess stock validation check',
    });
    assert.equal(overIssue.status, 422);
    assert.equal((overIssue.json.error as { code?: string })?.code, 'stock_insufficient');
    assert.match((overIssue.json.error as { message?: string })?.message || '', /^Not enough stock in Main: .* available\.$/);

    // Stage 5 RBAC checks (Operator cannot adjust stock or pin constraint)
    const opAdj = await req('POST', '/api/materials/adjustments', opUser, {
      item_id: rmId, store: 'Main', type: 'Receipt', qty: 1, unit_cost: 10, reason: 'Denied',
    });
    assert.equal(opAdj.status, 403);
    const opPin = await req('POST', '/api/constraint/pin', opUser, { resource_key: `group:SMK-GA-${tag}` });
    assert.equal(opPin.status, 403);

    // 8b. People
    await checkRoute(adminC, 'GET', '/api/people/mode');
    await checkRoute(adminC, 'GET', '/api/people/roster');
    // Exercise roster/reassign (R7) on op2 (scheduled at workDay 12:00–13:30)
    const op2Assign = await checkRoute(adminC, 'POST', `/api/operations/${op2Id}/assignments`, {
      scenario_id: liveScenId,
      employee_id: empId,
      skill_id: skillId,
      role: 'Operator',
    });
    assert.equal(op2Assign.status, 201, `op2 assign failed: ${op2Assign.text}`);
    const op2AssignId = String((op2Assign.json.item as { id?: string })?.id || '');
    assert.ok(op2AssignId, 'op2 assignment id must exist');
    const reassignRes = await checkRoute(adminC, 'POST', '/api/people/roster/reassign', {
      assignment_id: op2AssignId,
      to_employee_id: empId2,
    });
    assert.equal(reassignRes.status, 200, `roster/reassign failed: ${reassignRes.text}`);
    assert.equal(reassignRes.json.employee_id, empId2);
    await checkRoute(adminC, 'DELETE', `/api/operations/${op2Id}/assignments/${op2AssignId}`);

    await checkRoute(adminC, 'GET', '/api/people/skills-matrix');
    await checkRoute(adminC, 'PUT', '/api/people/skills-matrix', { employee_id: empId, skill_id: skillId, level: 2 });
    await checkRoute(adminC, 'GET', '/api/people/skills-matrix/export.csv');
    await checkRoute(adminC, 'GET', '/api/people/load');
    await checkRoute(adminC, 'GET', '/api/people/pools');
    await checkRoute(adminC, 'PUT', '/api/people/pools/headcount', {
      calendar_id: calId,
      shift_code: 'A',
      skill_id: skillId,
      headcount: 3,
    });
    const adjCreate = await checkRoute(adminC, 'POST', '/api/people/pools/adjustments', {
      adj_date: workDay,
      shift_code: 'A',
      skill_id: skillId,
      reduce_by: 1,
      reason: 'Smoke training',
    });
    assert.equal(adjCreate.status, 201);
    const adjId = String(adjCreate.json.id || '');
    assert.ok(adjId, 'pool adjustment create must return id');
    const adjDel = await checkRoute(adminC, 'DELETE', `/api/people/pools/adjustments/${adjId}`);
    assert.equal(adjDel.status, 200);

    const lvCreate = await checkRoute(adminC, 'POST', '/api/people/leaves', {
      employee_id: empId,
      from_date: workDay,
      to_date: workDay,
      leave_type: 'Planned leave',
      note: 'Smoke leave',
    });
    assert.equal(lvCreate.status, 201);
    const lvId = String(lvCreate.json.id || '');
    assert.ok(lvId, 'leave create must return id');
    await checkRoute(adminC, 'GET', '/api/people/leaves');
    const lvPatch = await checkRoute(adminC, 'PATCH', `/api/people/leaves/${lvId}`, { note: 'Smoke leave updated' });
    assert.equal(lvPatch.status, 200);
    const lvFind = await checkRoute(adminC, 'POST', `/api/people/leaves/${lvId}/find-replacements`, {});
    assert.equal(lvFind.status, 200);
    const lvApply = await checkRoute(adminC, 'POST', `/api/people/leaves/${lvId}/apply-replacements`, { replacements: [] });
    assert.equal(lvApply.status, 200);
    const lvDel = await checkRoute(adminC, 'DELETE', `/api/people/leaves/${lvId}`);
    assert.equal(lvDel.status, 204);
    assert.equal(lvDel.text, '');

    // 8c. Constraint, Buffers, Rope & Campaigns
    const conOv = await checkRoute(adminC, 'GET', '/api/constraint/overview');
    assert.equal(conOv.status, 200);
    await checkRoute(adminC, 'POST', '/api/constraint/recheck', {});
    const conPin = await checkRoute(adminC, 'POST', '/api/constraint/pin', { resource_key: `group:SMK-GA-${tag}` });
    assert.equal(conPin.status, 200);
    const conUnpin = await checkRoute(adminC, 'POST', '/api/constraint/unpin', {});
    assert.equal(conUnpin.status, 200);
    const conReplan = await checkRoute(adminC, 'POST', '/api/constraint/replan', {});
    const conJobId = String(conReplan.json.id || conReplan.json.job_id || '');
    assert.ok(conJobId, 'constraint/replan must return job id');
    await checkRoute(adminC, 'POST', `/api/jobs/${conJobId}/cancel`, {});
    const extraRes = await checkRoute(adminC, 'POST', '/api/constraint/extra-time', {
      machine_group_id: mgAId,
      exception_date: dueStr,
      start_time: '18:00',
      end_time: '20:00',
      reason: 'Smoke extra time',
    });
    assert.equal(extraRes.status, 201);
    assert.equal(extraRes.json.toast, 'Extra time added: 2 hours. Re-plan to use it.');
    await checkRoute(adminC, 'GET', '/api/constraint/drum/export.csv');
    // Explicitly release a Planned batch via POST /api/constraint/batches/:batchId/release
    const relBatchRow = (await query<{ id: string }>(
      `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status, created_by, updated_by)
       VALUES ($1, 99, $2, 10, $3::date, 'Planned', $4, $4) RETURNING id`,
      [jobIdDb, `SMK-REL-${tag}`, dueStr, adminC.userId],
    )).rows[0];
    const relRes = await checkRoute(adminC, 'POST', `/api/constraint/batches/${relBatchRow.id}/release`, {});
    assert.equal(relRes.status, 200, `batch release failed: ${relRes.text}`);
    assert.equal(relRes.json.status, 'Released');
    await checkRoute(adminC, 'POST', '/api/constraint/batches/release-due', {});
    await checkRoute(adminC, 'GET', '/api/campaigns');
    const campRes = await checkRoute(adminC, 'PUT', '/api/campaigns/settings', { campaign_window_days: 3, w_setup: 10, machine_group_id: mgAId, setup_by_family: true });
    assert.equal(campRes.status, 200);

    // 8d. Alerts drawer API (seed active downtime so A05 alert is guaranteed)
    await query(
      `INSERT INTO machine_downtime (machine_id, start_at, end_at, reason, note)
       VALUES ($1, now() - interval '15 minutes', now() + interval '1 hour', 'Planned maintenance', 'Smoke alert check')`,
      [mA1Id],
    );
    await checkRoute(adminC, 'POST', '/api/alerts/evaluate', {});
    const alList = await checkRoute(adminC, 'GET', '/api/alerts?tab=open');
    assert.equal(alList.status, 200);
    const alItems = (alList.json.items as Array<{ id?: string; notified_roles?: string[] }>) || [];
    const firstAlertId = String(alItems[0]?.id || '');
    assert.ok(firstAlertId, 'Expected at least one open alert after evaluate');
    assert.ok(Array.isArray(alItems[0]?.notified_roles), 'Alerts must include notified_roles per Section 18.1');
    const snzRes = await checkRoute(adminC, 'POST', `/api/alerts/${firstAlertId}/snooze`, {});
    assert.equal(snzRes.status, 200);
    const ackRes = await checkRoute(adminC, 'POST', `/api/alerts/${firstAlertId}/acknowledge`, {});
    assert.equal(ackRes.status, 200);
    const ackAllRes = await checkRoute(adminC, 'POST', '/api/alerts/acknowledge-all', {});
    assert.equal(ackAllRes.status, 200);


    // Stuck-job recovery: pause worker briefly so this test deterministically verifies recoverStuckJobs(10)
    if (stopWorker) {
      await stopWorker();
      stopWorker = null;
    }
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
    const recovered = await recoverStuckJobs(10, { silent: true });
    assert.ok(recovered >= 1, 'Expected stale running job to be recovered');
    const staleRow = (await query<{ status: string; error_message: string | null }>(`SELECT status, error_message FROM jobs_queue WHERE id = $1`, [staleJob])).rows[0];
    assert.equal(staleRow.status, 'failed');
    assert.match(staleRow.error_message || '', /stopped making progress/i);
    const freshRow = (await query<{ status: string }>(`SELECT status FROM jobs_queue WHERE id = $1`, [freshJob])).rows[0];
    assert.equal(freshRow.status, 'running');
    await checkRoute(adminC, 'POST', `/api/jobs/${freshJob}/cancel`, {});
    stopWorker = startPlanningJobWorker(250);

    // 9. Stage 6 route coverage: Shop Floor, Receipts Edit, Despatch, Close Order, Dashboard, Capital, Metrics, Exports & Recompute History
    const linkedOp = await createTempUserSession('Operator', `L_${tag}`, empId);
    const salesUser = await createTempUserSession('Sales', `SL_${tag}`);
    const financeUser = await createTempUserSession('Finance', `FN_${tag}`);

    const mS6Id = (await query<{ id: string }>(
      `INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, status) VALUES ($1, $2, $3, $4, $5, 'Available') RETURNING id`,
      [`SMK-MS6-${tag}`, `Lathe S6 ${tag}`, mgAId, deptId, calId],
    )).rows[0].id;
    const ordS6No = `SMK-S6-${tag}`;
    const ordS6Id = (await query<{ id: string }>(
      `INSERT INTO orders (order_no, order_type, customer_id, division_id, order_date, priority, status, confirmed_at, advance_received_paise, created_by, updated_by)
       VALUES ($1, 'Regular', $2, $3, CURRENT_DATE, 'Normal', 'Released', now(), 50000, $4, $4) RETURNING id`,
      [ordS6No, custId, divId, adminC.userId],
    )).rows[0].id;
    const olS6Id = (await query<{ id: string }>(
      `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, unit_price_paise, created_by, updated_by)
       VALUES ($1, 1, $2, 10, 'nos', $3::date, 20000, $4, $4) RETURNING id`,
      [ordS6Id, fgId, dueStr, adminC.userId],
    )).rows[0].id;
    const jobS6Id = (await query<{ id: string }>(
      `INSERT INTO jobs (job_no, order_line_id, qty, due_date, status, released_at, created_by, updated_by)
       VALUES ($1, $2, 10, $3::date, 'Released', now(), $4, $4) RETURNING id`,
      [`SMK-S6J-${tag}`, olS6Id, dueStr, adminC.userId],
    )).rows[0].id;
    const batchS6Id = (await query<{ id: string }>(
      `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status, created_by, updated_by)
       VALUES ($1, 1, $2, 10, $3::date, 'Released', $4, $4) RETURNING id`,
      [jobS6Id, `SMK-S6B-${tag}`, dueStr, adminC.userId],
    )).rows[0].id;
    const opS6Id = (await query<{ id: string }>(
      `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, planned_minutes, input_qty, output_qty, status, created_by, updated_by)
       VALUES ($1, 'OP10', 10, 'Finish', $2, 60, 10, 10, 'Ready', $3, $3) RETURNING id`,
      [batchS6Id, mgAId, adminC.userId],
    )).rows[0].id;
    await query(
      `INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end)
       VALUES ($1, $2, $3, now(), now() + interval '1 hour')`,
      [opS6Id, liveScenId, mS6Id],
    );
    await query(
      `INSERT INTO assignments (operation_id, scenario_id, skill_id, employee_id, role, created_by, updated_by)
       VALUES ($1, $2, $3, $4, 'Operator', $5, $5)`,
      [opS6Id, liveScenId, skillId, empId, adminC.userId],
    );
    await query(
      `INSERT INTO material_issues (job_id, batch_id, rm_item_id, qty, issued_by, cost_paise, issued_at, created_by, updated_by)
       VALUES ($1, $2, $3, 5, $4, 60000, now(), $4, $4)`,
      [jobS6Id, batchS6Id, rmId, adminC.userId],
    );

    const floorToday = await checkRoute(linkedOp, 'GET', '/api/floor/my-jobs?range=today');
    assert.equal(floorToday.status, 200);
    await checkRoute(linkedOp, 'GET', '/api/floor/my-jobs?range=next_shift');
    const langUpd = await checkRoute(linkedOp, 'PUT', '/api/me/language', { language: 'hi' });
    assert.equal(langUpd.status, 200);
    await checkRoute(linkedOp, 'PUT', '/api/me/language', { language: 'en' });

    assert.equal((await checkRoute(linkedOp, 'POST', `/api/operations/${opS6Id}/start`, {})).status, 201);
    assert.equal((await checkRoute(linkedOp, 'POST', `/api/operations/${opS6Id}/pause`, { reason: 'Tool change' })).status, 201);
    assert.equal((await checkRoute(linkedOp, 'POST', `/api/operations/${opS6Id}/resume`, {})).status, 201);
    assert.equal((await checkRoute(linkedOp, 'POST', `/api/operations/${opS6Id}/progress`, { event: 'quantity_update', qty_done: 5, qty_scrap: 0 })).status, 201);
    assert.equal((await checkRoute(linkedOp, 'POST', `/api/operations/${opS6Id}/problem`, { type: 'Need help', note: 'Smoke check' })).status, 201);
    assert.equal((await checkRoute(linkedOp, 'POST', `/api/operations/${opS6Id}/complete`, { qty_done: 10, qty_scrap: 0 })).status, 201);

    const rcptS6Id = (await query<{ id: string }>(
      `INSERT INTO purchase_receipts_expected (item_id, po_no, supplier, qty, expected_date, status, created_by, updated_by)
       VALUES ($1, $2, 'Smoke Sup', 15, $3::date, 'Open', $4, $4) RETURNING id`,
      [rmId, `PO-S6-${tag}`, dueStr, adminC.userId],
    )).rows[0].id;
    const rcptPatch = await checkRoute(adminC, 'PATCH', `/api/materials/receipts/${rcptS6Id}`, { expected_date: dueStr, qty: 20 });
    assert.equal(rcptPatch.status, 200);

    await checkRoute(adminC, 'GET', '/api/despatches/due?within_days=7');
    await checkRoute(adminC, 'GET', `/api/orders/${ordS6No}/despatches`);
    const todayIst = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
    const dsp1 = await checkRoute(adminC, 'POST', `/api/orders/${ordS6No}/despatches`, {
      despatch_date: todayIst,
      vehicle_no: 'MH12S601',
      lines: [{ batch_id: batchS6Id, qty: 4 }],
    });
    assert.equal(dsp1.status, 201);
    const dsp1Id = String((dsp1.json.item as { id?: string })?.id || dsp1.json.id || '');
    assert.ok(dsp1Id);

    const dspPatch = await checkRoute(
      adminC,
      'PATCH',
      `/api/despatches/${dsp1Id}`,
      { vehicle_no: 'MH12S602', reason: 'Smoke edit', version: 1 },
      499,
      { 'If-Match': '1' },
    );
    assert.equal(dspPatch.status, 200);
    const dspDel = await checkRoute(
      adminC,
      'DELETE',
      `/api/despatches/${dsp1Id}`,
      { reason: 'Smoke reverse', version: 2 },
      499,
      { 'If-Match': '2' },
    );
    assert.equal(dspDel.status, 204);

    const overDesp = await req(
      'POST',
      `/api/orders/${ordS6No}/despatches`,
      adminC,
      { despatch_date: todayIst, lines: [{ batch_id: batchS6Id, qty: 25 }] },
    );
    assert.equal(overDesp.status, 422);

    const dspFull = await checkRoute(adminC, 'POST', `/api/orders/${ordS6No}/despatches`, {
      despatch_date: todayIst,
      lines: [{ batch_id: batchS6Id, qty: 10 }],
    });
    assert.equal(dspFull.status, 201);
    const closeRes = await checkRoute(adminC, 'POST', `/api/orders/${ordS6No}/close`, {});
    assert.equal(closeRes.status, 200);

    // Dashboard & Section 13 metrics + T16 capital RBAC
    const salesDash = await checkRoute(salesUser, 'GET', '/api/dashboard?period=30d');
    assert.equal(salesDash.status, 200);
    assert.equal((salesDash.json.tiles as { avg_capital_blocked_paise?: unknown })?.avg_capital_blocked_paise, null);
    const finDash = await checkRoute(financeUser, 'GET', '/api/dashboard?period=30d');
    assert.equal(finDash.status, 200);
    assert.equal(typeof (finDash.json.tiles as { avg_capital_blocked_paise?: unknown })?.avg_capital_blocked_paise, 'number');

    const salesCap = await req('GET', `/api/orders/${ordS6No}/capital`, salesUser);
    assert.equal(salesCap.status, 403);
    assert.equal((salesCap.json.error as { message?: string })?.message, 'You do not have access.');
    const salesCapCsv = await req('GET', `/api/orders/${ordS6No}/capital/export.csv`, salesUser);
    assert.equal(salesCapCsv.status, 403);
    assert.equal((await checkRoute(financeUser, 'GET', `/api/orders/${ordS6No}/capital`)).status, 200);
    assert.equal((await checkRoute(financeUser, 'GET', `/api/orders/${ordS6No}/capital/export.csv`)).status, 200);
    assert.equal((await req('GET', '/api/metrics/capital/export.csv?period=30d', salesUser)).status, 403);

    for (const mPath of [
      '/api/metrics/filters',
      '/api/metrics/lead-time?period=30d',
      '/api/metrics/capital?period=30d',
      '/api/metrics/delivery?period=30d',
      '/api/metrics/machines?period=30d',
      '/api/metrics/people?period=30d',
      '/api/metrics/materials?period=30d',
      '/api/metrics/constraint?period=30d',
      '/api/metrics/lead-time/export.csv?period=30d',
      '/api/metrics/capital/export.csv?period=30d&subtab=ageing',
      '/api/metrics/delivery/export.csv?period=30d',
      '/api/metrics/lead-time/export.pdf?period=30d',
    ]) {
      const mRes = await checkRoute(financeUser, 'GET', mPath);
      assert.equal(mRes.status, 200, `${mPath} failed: ${mRes.text}`);
    }

    // Section 16.1: Day plan and Shift plan are hidden (-) for Finance (403) and accessible for Planner (E), Mgmt (V), Store (V).
    const plannerUser = await createTempUserSession('Planner', `PL_${tag}`);
    const mgmtUser = await createTempUserSession('Mgmt', `MG_${tag}`);
    const planExportPaths = [
      `/api/schedule/day-plan?from=${workDay}&days=3&format=csv`,
      `/api/schedule/day-plan?from=${workDay}&days=3&format=pdf`,
      `/api/schedule/shift-plan?date=${workDay}&shift_code=A&format=csv`,
      `/api/schedule/shift-plan?date=${workDay}&shift_code=A&format=pdf`,
    ];
    for (const pPath of planExportPaths) {
      const finPlan = await req('GET', pPath, financeUser);
      assert.equal(finPlan.status, 403, `Finance must be denied (403) on ${pPath} per Section 16.1, got ${finPlan.status}`);
      const plPlan = await checkRoute(plannerUser, 'GET', pPath);
      assert.equal(plPlan.status, 200, `Planner must access ${pPath} per Section 16.1: ${plPlan.text}`);
      const mgPlan = await checkRoute(mgmtUser, 'GET', pPath);
      assert.equal(mgPlan.status, 200, `Mgmt must access ${pPath} per Section 16.1: ${mgPlan.text}`);
      const stPlan = await checkRoute(storeUser, 'GET', pPath);
      assert.equal(stPlan.status, 200, `Store must access ${pPath} per Section 16.1: ${stPlan.text}`);
    }
    const emailShift = await checkRoute(adminC, 'POST', '/api/schedule/shift-plan/email', { date: workDay, shift_code: 'A' });
    assert.equal(emailShift.status, 200);

    const recompStart = await checkRoute(adminC, 'POST', '/api/settings/recompute-history', {});
    assert.equal(recompStart.status, 202);
    const recompId = String(recompStart.json.id || recompStart.json.job_id || '');
    assert.ok(recompId);
    const recompDone = await waitForJobDone(adminC, recompId, 60_000);
    assert.equal(recompDone.json.status, 'succeeded', `Recompute job failed: ${recompDone.text}`);

    // Stage 7 routes: duration suggestions, apply-speed-factor, Ask panel, ERP status, protected internal scheduler jobs
    const durSug = await checkRoute(plannerUser, 'GET', `/api/machines/${mA1Id}/duration-suggestions`);
    assert.equal(durSug.status, 200, `duration-suggestions failed: ${durSug.text}`);
    assert.equal((await req('GET', `/api/machines/${mA1Id}/duration-suggestions`, salesUser)).status, 403);
    assert.equal((await req('GET', `/api/machines/${mA1Id}/duration-suggestions`, linkedOp)).status, 403);

    assert.equal((await req('POST', `/api/machines/${mA1Id}/apply-speed-factor`, salesUser, { suggestion_id: '00000000-0000-4000-8000-000000000001' })).status, 403);
    assert.equal((await req('POST', `/api/machines/${mA1Id}/apply-speed-factor`, plannerUser, {})).status, 422);
    assert.equal((await req('POST', `/api/machines/${mA1Id}/apply-speed-factor`, plannerUser, { suggestion_id: '00000000-0000-4000-8000-000000000001' })).status, 404);

    const askStatus = await checkRoute(plannerUser, 'GET', '/api/ask/status');
    assert.equal(askStatus.status, 200, `ask/status failed: ${askStatus.text}`);

    const askConv = await checkRoute(plannerUser, 'GET', '/api/ask/conversation');
    assert.equal(askConv.status, 200, `ask/conversation failed: ${askConv.text}`);

    // Empty question returns 422
    assert.equal((await req('POST', '/api/ask/message', plannerUser, { question: '' })).status, 422);

    // Unauthorized roles asking about capital are refused before Gemini call with 201 + refusal message
    for (const [roleName, sess] of [['Planner', plannerUser], ['Sales', salesUser], ['Operator', linkedOp]] as const) {
      const askCapRefuse = await checkRoute(sess, 'POST', '/api/ask/message', {
        question: 'What is our capital blocked in rupees?',
      });
      assert.equal(askCapRefuse.status, 201, `ask/message capital refusal failed for ${roleName}: ${askCapRefuse.text}`);
      assert.match(String((askCapRefuse.json as { assistant_message?: { content?: string } }).assistant_message?.content || ''), /do not have access to capital/i);
    }

    const askClear = await req('DELETE', '/api/ask/conversation', plannerUser);
    assert.equal(askClear.status, 204, `ask/conversation DELETE expected 204, got ${askClear.status}`);

    const erpStatus = await checkRoute(adminC, 'GET', '/api/erp/status');
    assert.equal(erpStatus.status, 200, `erp/status failed: ${erpStatus.text}`);
    assert.equal((await req('GET', '/api/erp/status', plannerUser)).status, 403);

    // Health endpoint check (database & queue status per Section 19)
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = await healthRes.json() as { database?: string; queue?: string; queue_counts?: { queued: number | null; running: number | null } };
    assert.equal(healthJson.database, 'connected');
    assert.equal(healthJson.queue, 'ok');
    assert.equal(typeof healthJson.queue_counts?.queued, 'number');

    // Internal scheduler endpoints refuse missing secret (401/503)
    const unauthJobsList = await fetch(`${baseUrl}/api/internal/jobs`);
    assert.ok([401, 503].includes(unauthJobsList.status), `Expected 401/503 on GET /api/internal/jobs without secret, got ${unauthJobsList.status}`);
    const unauthSched = await fetch(`${baseUrl}/api/internal/jobs/alert-digest`, { method: 'POST' });
    assert.ok([401, 503].includes(unauthSched.status), `Expected 401/503 without scheduler secret, got ${unauthSched.status}`);

    assert.ok(calls >= 90, `Expected >= 90 API calls, ran ${calls}`);
    assert.equal(errors.length, 0, `API smoke test found errors:\n${errors.join('\n')}`);
  });
});
