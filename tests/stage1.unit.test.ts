import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import JSZip from 'jszip';
import ExcelJS from 'exceljs';
import { hashPassword, verifyPassword, hashToken, generateOpaqueToken } from '../src/server/auth/password.js';
import { getEnvAdminBootstrapState } from '../src/server/auth/routes.js';
import { canEdit, canView, getAccess } from '../src/shared/rbac.js';
import { ROLES, SETTINGS_DEFINITIONS } from '../src/shared/constants.js';
import {
  computeShiftWorkingMinutes,
  parseTimeToMinutes,
  validateBom,
  validateRouting,
  validateShiftBreaks,
  type RoutingStepInput,
} from '../src/shared/validators.js';
import { generateBlankTemplateBuffer, IMPORT_TEMPLATES } from '../src/server/import/templates.js';
import { processGoLiveImport, scanWorkbookForMacros } from '../src/server/import/importer.js';

function makeValidStep(overrides: Partial<RoutingStepInput> = {}): RoutingStepInput {
  return {
    step_code: 'S10',
    seq: 10,
    name: 'Cutting',
    machine_group_id: 'mg-1',
    machine_group_name: 'Cutters',
    machine_group_available_count: 1,
    setup_min: 30,
    repeat_setup_min: 10,
    run_min_per_unit: 5,
    yield_pct: 98,
    crew: [{ skill_id: 'sk-1', skill_name: 'Cutting', role: 'Operator', count: 1, min_skill_level: 1 }],
    ...overrides,
  };
}

describe('Stage 1 — Argon2id Password Hashing & Tokens', () => {
  it('hashes with pure-JS Argon2id and verifies correctly', async () => {
    const hash = await hashPassword('CorrectHorseBattery9');
    assert.match(hash, /^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    assert.equal(await verifyPassword('CorrectHorseBattery9', hash), true);
    assert.equal(await verifyPassword('WrongPassword1', hash), false);
  });

  it('rejects empty or short passwords (< 10 chars per D9)', async () => {
    await assert.rejects(() => hashPassword('short'), /at least 10 characters/i);
    await assert.rejects(() => hashPassword('NineChar9'), /at least 10 characters/i);
  });

  it('generates opaque tokens and deterministic SHA-256 hashes', () => {
    const t = generateOpaqueToken();
    assert.ok(t.length >= 40);
    assert.equal(hashToken(t), hashToken(t));
    assert.notEqual(hashToken(t), t);
  });

  it('validates ADMIN_PASSWORD length (>= 10 per D9) cleanly without locking first-run setup', () => {
    const origEmail = process.env.ADMIN_EMAIL;
    const origPw = process.env.ADMIN_PASSWORD;
    try {
      process.env.ADMIN_EMAIL = 'admin@example.com';
      process.env.ADMIN_PASSWORD = 'NineChar9';
      const invalid = getEnvAdminBootstrapState();
      assert.equal(invalid.configured, true);
      assert.equal(invalid.valid, false);
      assert.match(invalid.error || '', /at least 10 characters/i);

      process.env.ADMIN_PASSWORD = 'ValidPassword9';
      const valid = getEnvAdminBootstrapState();
      assert.equal(valid.configured, true);
      assert.equal(valid.valid, true);
      assert.equal(valid.error, undefined);
    } finally {
      if (origEmail === undefined) delete process.env.ADMIN_EMAIL; else process.env.ADMIN_EMAIL = origEmail;
      if (origPw === undefined) delete process.env.ADMIN_PASSWORD; else process.env.ADMIN_PASSWORD = origPw;
    }
  });
});

describe('Stage 1 — Section 16.1 RBAC Matrix (9 Fixed Roles)', () => {
  it('defines all 9 fixed roles', () => {
    assert.equal(ROLES.length, 9);
    assert.deepEqual([...ROLES], [
      'Admin', 'Planner', 'Supervisor', 'Operator', 'Store', 'Purchase', 'Sales', 'Finance', 'Mgmt',
    ]);
  });

  it('grants Admin edit on settings_users and view-only on audit_log', () => {
    assert.equal(getAccess('Admin', 'settings_users'), 'E');
    assert.equal(getAccess('Admin', 'audit_log'), 'V');
    assert.equal(canEdit('Admin', 'audit_log'), false);
  });

  it('enforces exact access boundaries for non-Admin roles', () => {
    assert.equal(canView('Planner', 'settings_users'), false);
    assert.equal(canEdit('Planner', 'masters_plant'), true);
    assert.equal(canEdit('Planner', 'orders_edit'), true);
    assert.equal(canView('Operator', 'masters_plant'), false);
    assert.equal(canEdit('Operator', 'operator_floor'), true);
    assert.equal(canEdit('Store', 'stock_adjust'), true);
    assert.equal(canEdit('Store', 'purchase_process'), false);
    assert.equal(canEdit('Purchase', 'purchase_process'), true);
    assert.equal(canEdit('Sales', 'orders_edit'), true);
    assert.equal(canEdit('Sales', 'schedule_board'), false);
    assert.equal(canEdit('Finance', 'close_order'), true);
    assert.equal(canView('Finance', 'audit_log'), true);
    assert.equal(canView('Mgmt', 'audit_log'), false);
    assert.equal(canEdit('Mgmt', 'masters_plant'), false);
    assert.equal(canEdit('Supervisor', 'machine_view'), true);
    assert.equal(canEdit('Supervisor', 'masters_plant'), false);
  });
});

describe('Stage 1 — Shift Calendars & Break Validation (T65, T66)', () => {
  it('T65: computes Shift A = 460 min and overnight Shift B = 430 min', () => {
    const shiftA = computeShiftWorkingMinutes(
      parseTimeToMinutes('06:00'),
      parseTimeToMinutes('14:30'),
      [
        { startMin: parseTimeToMinutes('09:00'), endMin: parseTimeToMinutes('09:15') },
        { startMin: parseTimeToMinutes('12:00'), endMin: parseTimeToMinutes('12:35') },
      ],
    );
    assert.equal(shiftA, 460);

    const shiftB = computeShiftWorkingMinutes(
      parseTimeToMinutes('18:00'),
      parseTimeToMinutes('02:00'),
      [
        { startMin: parseTimeToMinutes('21:00'), endMin: parseTimeToMinutes('21:35') },
        { startMin: parseTimeToMinutes('00:30'), endMin: parseTimeToMinutes('00:45') },
      ],
    );
    assert.equal(shiftB, 430);
  });

  it('T66: rejects break outside shift and overlapping breaks with exact messages', () => {
    const outside = validateShiftBreaks(
      parseTimeToMinutes('06:00'),
      parseTimeToMinutes('14:30'),
      [{ startMin: parseTimeToMinutes('14:00'), endMin: parseTimeToMinutes('14:45') }],
    );
    assert.deepEqual(outside, ['A break must be inside the shift.']);

    const overlap = validateShiftBreaks(
      parseTimeToMinutes('06:00'),
      parseTimeToMinutes('14:30'),
      [
        { startMin: parseTimeToMinutes('10:00'), endMin: parseTimeToMinutes('10:30') },
        { startMin: parseTimeToMinutes('10:15'), endMin: parseTimeToMinutes('10:45') },
      ],
    );
    assert.deepEqual(overlap, ['Breaks must not overlap.']);
  });
});

describe('Stage 1 — Routing Validations V1–V15 & BOM Validations (24.1)', () => {
  it('catches V1–V15 errors with specification messages', () => {
    assert.equal(validateRouting([], [])[0].code, 'V2');

    const v1 = validateRouting([makeValidStep(), makeValidStep()], []);
    assert.ok(v1.some((e) => e.code === 'V1'));

    const v3 = validateRouting(
      [makeValidStep({ step_code: 'S10' }), makeValidStep({ step_code: 'S20' })],
      [
        { predecessor_step: 'S10', successor_step: 'S20', link_type: 'FS', lag_min: 0, lag_basis: 'Working', qty_ratio: 1 },
        { predecessor_step: 'S20', successor_step: 'S10', link_type: 'FS', lag_min: 0, lag_basis: 'Working', qty_ratio: 1 },
      ],
    );
    assert.ok(v3.some((e) => e.code === 'V3'));

    const v4 = validateRouting([makeValidStep({ step_code: 'S10' }), makeValidStep({ step_code: 'S20' })], []);
    assert.ok(v4.some((e) => e.code === 'V4'));

    const v6 = validateRouting([makeValidStep({ machine_group_available_count: 0 })], []);
    assert.ok(v6.some((e) => e.code === 'V6'));

    const v8 = validateRouting(
      [makeValidStep({ step_code: 'S10' }), makeValidStep({ step_code: 'S20' })],
      [{ predecessor_step: 'S10', successor_step: 'S20', link_type: 'OVERLAP', lag_min: 0, lag_basis: 'Working', transfer_mode: 'After percent', transfer_pct: 100, qty_ratio: 1 }],
    );
    assert.ok(v8.some((e) => e.code === 'V8'));

    const v9 = validateRouting(
      [makeValidStep({ step_code: 'S10' }), makeValidStep({ step_code: 'S20' })],
      [
        { predecessor_step: 'S10', successor_step: 'S20', link_type: 'SS', lag_min: 0, lag_basis: 'Working', qty_ratio: 1 },
        { predecessor_step: 'S10', successor_step: 'S20', link_type: 'FF', lag_min: 0, lag_basis: 'Working', qty_ratio: 1 },
      ],
    );
    assert.ok(v9.some((e) => e.code === 'V9'));

    const v10 = validateRouting([makeValidStep({ yield_pct: 0 })], []);
    assert.ok(v10.some((e) => e.code === 'V10'));

    const v11 = validateRouting([makeValidStep({ setup_min: 10, repeat_setup_min: 20 })], []);
    assert.ok(v11.some((e) => e.code === 'V11'));

    const v12 = validateRouting(
      [makeValidStep({ step_code: 'S10' }), makeValidStep({ step_code: 'S20' })],
      [{ predecessor_step: 'S10', successor_step: 'S20', link_type: 'SS_FF', lag_min: 0, lag_basis: 'Working', qty_ratio: 1 }],
    );
    assert.ok(v12.some((e) => e.code === 'V12'));

    const v13 = validateRouting(
      [makeValidStep({ step_code: 'S10' }), makeValidStep({ step_code: 'S20' })],
      [{ predecessor_step: 'S10', successor_step: 'S20', link_type: 'FS', lag_min: 0, lag_basis: 'Working', release_set_qty: 0, qty_ratio: 1 }],
    );
    assert.ok(v13.some((e) => e.code === 'V13'));

    const v14 = validateRouting([makeValidStep({ crew: [] })], []);
    assert.ok(v14.some((e) => e.code === 'V14'));

    const v15 = validateRouting(
      [
        makeValidStep({
          crew: [
            { skill_id: 'sk-1', skill_name: 'Welding', role: 'Operator', count: 1 },
            { skill_id: 'sk-1', skill_name: 'Welding', role: 'Operator', count: 1 },
          ],
        }),
      ],
      [],
    );
    assert.ok(v15.some((e) => e.code === 'V15'));
  });

  it('validates BOM rules per Section 24.1', () => {
    const steps = [
      { step_code: 'S10', output_item_id: 'sfg-1' },
      { step_code: 'S20', output_item_id: null },
    ];
    const links = [{ predecessor_step: 'S10', successor_step: 'S20' }];

    const ok = validateBom(
      [{ step_code: 'S20', material_item_id: 'sfg-1', material_label: 'SFG-1', qty_per_unit: 1, scrap_pct: 0, supply: 'Earlier step', from_step_code: 'S10', issue_timing: 'At step start' }],
      steps,
      links,
    );
    assert.deepEqual(ok, []);

    const dup = validateBom(
      [
        { step_code: 'S10', material_item_id: 'rm-1', material_label: 'RM-1', qty_per_unit: 1, scrap_pct: 0, supply: 'Stock', issue_timing: 'At step start' },
        { step_code: 'S10', material_item_id: 'rm-1', material_label: 'RM-1', qty_per_unit: 2, scrap_pct: 0, supply: 'Stock', issue_timing: 'At step start' },
      ],
      steps,
      links,
    );
    assert.equal(dup[0], 'Material RM-1 is listed twice for step S10.');

    const wrongProducer = validateBom(
      [{ step_code: 'S20', material_item_id: 'rm-9', material_label: 'RM-9', qty_per_unit: 1, scrap_pct: 0, supply: 'Earlier step', from_step_code: 'S10', issue_timing: 'At step start' }],
      steps,
      links,
    );
    assert.equal(wrongProducer[0], 'Step S10 does not make RM-9.');
  });
});

describe('Stage 1 — Blank Templates (17.7), Macro Scan (19) & T86 Dry Run', () => {
  it('generates blank templates for all 9 levels with Column_Guide and zero sample rows', async () => {
    assert.equal(IMPORT_TEMPLATES.length, 9);
    for (const def of IMPORT_TEMPLATES) {
      const out = await generateBlankTemplateBuffer(def.id);
      assert.ok(out, `Template missing for ${def.id}`);
      const wb = new ExcelJS.Workbook();
      await wb.xlsx.load(out.buffer as unknown as ArrayBuffer);
      const guide = wb.getWorksheet('Column_Guide');
      assert.ok(guide, `Column_Guide missing for ${def.id}`);
      assert.ok(guide.rowCount > 1);
      for (const s of def.sheets) {
        const ws = wb.getWorksheet(s.name);
        assert.ok(ws, `Sheet ${s.name} missing`);
        assert.equal(ws.rowCount, 1, `Blank template sheet ${s.name} must contain only header row`);
      }
    }
  });

  it('rejects macro-enabled .xlsm and zip containing xl/vbaProject.bin', async () => {
    const extErr = await scanWorkbookForMacros(Buffer.from('not-a-zip'), 'bad.xlsm');
    assert.match(extErr || '', /Macro-enabled/i);

    const zip = new JSZip();
    zip.file('xl/vbaProject.bin', 'fake-macro');
    const buf = await zip.generateAsync({ type: 'nodebuffer' });
    const vbaErr = await scanWorkbookForMacros(buf, 'sneaky.xlsx');
    assert.match(vbaErr || '', /Macro-enabled/i);
  });

  it('T86: returns row-level validation errors and sets saved=false on invalid workbook', async () => {
    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet('Customers');
    ws.addRow(['Code', 'Name', 'City', 'Priority Class', 'Payment Terms Days']);
    ws.addRow(['bad code!', 'Test Co', 'Pune', 'Z', 999]);
    const buf = Buffer.from(await wb.xlsx.writeBuffer());

    const result = await processGoLiveImport({
      buffer: buf,
      filename: 'test.xlsx',
      userId: '00000000-0000-0000-0000-000000000000',
      dryRun: false,
    });
    assert.equal(result.ok, false);
    assert.equal(result.saved, false);
    assert.ok(result.errors.length >= 1);
    assert.equal(result.errors[0].sheet, 'Customers');
  });
});

describe('Stage 1 — Settings Override & Empty Initial Schema', () => {
  it('sets solver_enabled default to false (user override)', () => {
    const solver = SETTINGS_DEFINITIONS.find((s) => s.key === 'solver_enabled');
    assert.ok(solver);
    assert.equal(solver.defaultValue, false);
  });

  it('schema migration defines exclusion constraint, append-only audit trigger, jobs_queue, solver_enabled=false, and zero business seeds', () => {
    const sqlPath = path.resolve(process.cwd(), 'src/server/db/migrations/001_initial_schema.sql');
    const sql = fs.readFileSync(sqlPath, 'utf8');
    assert.match(sql, /ex_op_sched_no_machine_overlap/);
    assert.match(sql, /trg_audit_logs_no_update/);
    assert.match(sql, /CREATE TABLE IF NOT EXISTS jobs_queue/);
    assert.match(sql, /'solver_enabled',\s*'false'::jsonb/);
    assert.doesNotMatch(sql, /INSERT INTO customers/i);
    assert.doesNotMatch(sql, /INSERT INTO machines/i);
    assert.doesNotMatch(sql, /INSERT INTO items/i);
    assert.doesNotMatch(sql, /INSERT INTO orders/i);
    assert.doesNotMatch(sql, /INSERT INTO employees/i);
  });

  it('excludes /docs from container via .dockerignore and Vite fs.deny', () => {
    const dockerignore = fs.readFileSync(path.resolve(process.cwd(), '.dockerignore'), 'utf8');
    assert.match(dockerignore, /^docs\/$/m);
    const viteCfg = fs.readFileSync(path.resolve(process.cwd(), 'vite.config.ts'), 'utf8');
    assert.match(viteCfg, /deny:\s*\[.*docs/i);
  });
});

describe('Stage 1 — /docs Block, No Public Admin Setup, Cookie/CSRF & DB Separation', () => {
  it('blocks all /docs requests (direct, encoded, traversal, /@fs) and removes POST /api/auth/setup-admin', async () => {
    const { createApiApp } = await import('../src/server/app.js');
    const app = createApiApp();
    const server = await new Promise<import('node:http').Server>((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const addr = server.address() as import('node:net').AddressInfo;
    const base = `http://127.0.0.1:${addr.port}`;
    try {
      const blockedPaths = [
        '/docs',
        '/docs/07_Early_Interactive_UI_Prototype.html',
        '/docs/01_Specification_v1_3_text.md',
        '/docs/MASTER_PROMPT.md',
        '/%64ocs/01_Specification_v1_3_text.md',
        '/docs/../package.json',
        '/@fs/app/applet/docs/MASTER_PROMPT.md',
      ];
      for (const p of blockedPaths) {
        const res = await fetch(`${base}${p}`);
        assert.equal(res.status, 404, `Expected 404 for ${p}, got ${res.status}`);
        const text = await res.text();
        assert.doesNotMatch(text, /Production Planner Specification/i);
      }

      const setupAdminRes = await fetch(`${base}/api/auth/setup-admin`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'Evil', email: 'evil@example.com', password: 'Password123' }),
      });
      assert.equal(setupAdminRes.status, 404);

      const statusRes = await fetch(`${base}/api/auth/setup-status`);
      assert.equal(statusRes.status, 200);
      assert.equal(statusRes.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(statusRes.headers.get('referrer-policy'), 'same-origin');
      assert.equal(statusRes.headers.get('x-frame-options'), null);
      assert.equal(statusRes.headers.get('x-powered-by'), null);
      const statusBody = (await statusRes.json()) as Record<string, unknown>;
      assert.equal('needsFirstAdmin' in statusBody, false);
      assert.equal('hasActiveUsers' in statusBody, true);

      // Cross-origin login attempt must be blocked
      const crossLogin = await fetch(`${base}/api/auth/login`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://evil.example',
        },
        body: JSON.stringify({ email: 'a@b.com', password: 'Password123' }),
      });
      assert.equal(crossLogin.status, 403);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sets HttpOnly/Secure/SameSite=None/Partitioned session cookie and double-submit CSRF cookie', async () => {
    const { setSessionCookies, clearSessionCookies, requireCsrf } = await import('../src/server/auth/cookies.js');
    const cookies: string[] = [];
    const mockRes = {
      append(name: string, val: string) {
        if (name === 'Set-Cookie') cookies.push(val);
      },
      statusCode: 200,
      body: null as unknown,
      status(code: number) {
        this.statusCode = code;
        return this;
      },
      json(payload: unknown) {
        this.body = payload;
        return this;
      },
    };
    setSessionCookies(mockRes as unknown as import('express').Response, 'sess-123', 'csrf-456', 12);
    assert.equal(cookies.length, 2);
    assert.match(cookies[0], /^pp_session=sess-123;/);
    assert.match(cookies[0], /HttpOnly/);
    assert.match(cookies[0], /Secure/);
    assert.match(cookies[0], /SameSite=None/);
    assert.match(cookies[0], /Partitioned/);
    assert.match(cookies[0], /Max-Age=43200/);
    assert.match(cookies[1], /^pp_csrf=csrf-456;/);
    assert.doesNotMatch(cookies[1], /HttpOnly/);
    assert.match(cookies[1], /Secure/);
    assert.match(cookies[1], /SameSite=None/);
    assert.match(cookies[1], /Partitioned/);

    const cleared: string[] = [];
    clearSessionCookies({
      append(name: string, val: string) {
        if (name === 'Set-Cookie') cleared.push(val);
      },
    } as unknown as import('express').Response);
    assert.equal(cleared.length, 2);
    assert.match(cleared[0], /Max-Age=0/);
    assert.match(cleared[1], /Max-Age=0/);

    // Missing CSRF header rejected
    let called = false;
    mockRes.statusCode = 200;
    requireCsrf(
      { method: 'POST', headers: { cookie: 'pp_csrf=abc', host: 'app.local', origin: 'https://app.local' } } as unknown as import('express').Request,
      mockRes as unknown as import('express').Response,
      () => { called = true; },
    );
    assert.equal(called, false);
    assert.equal(mockRes.statusCode, 403);

    // Mismatched CSRF header rejected
    called = false;
    mockRes.statusCode = 200;
    requireCsrf(
      { method: 'POST', headers: { cookie: 'pp_csrf=abc', 'x-csrf-token': 'xyz', host: 'app.local', origin: 'https://app.local' } } as unknown as import('express').Request,
      mockRes as unknown as import('express').Response,
      () => { called = true; },
    );
    assert.equal(called, false);
    assert.equal(mockRes.statusCode, 403);

    // Mismatched Origin rejected even with matching CSRF token
    called = false;
    mockRes.statusCode = 200;
    requireCsrf(
      { method: 'POST', headers: { cookie: 'pp_csrf=abc', 'x-csrf-token': 'abc', host: 'app.local', origin: 'https://attacker.example' } } as unknown as import('express').Request,
      mockRes as unknown as import('express').Response,
      () => { called = true; },
    );
    assert.equal(called, false);
    assert.equal(mockRes.statusCode, 403);

    // Valid matching Origin (via X-Forwarded-Host) + matching CSRF token allowed
    called = false;
    mockRes.statusCode = 200;
    requireCsrf(
      { method: 'POST', headers: { cookie: 'pp_csrf=abc', 'x-csrf-token': 'abc', 'x-forwarded-host': 'preview.example', host: '127.0.0.1:3000', origin: 'https://preview.example' } } as unknown as import('express').Request,
      mockRes as unknown as import('express').Response,
      () => { called = true; },
    );
    assert.equal(called, true);
  });

  it('assertSeparateTestDatabase rejects identical and normalized-equivalent database URLs', async () => {
    const { assertSeparateTestDatabase } = await import('../src/server/db/pool.js');
    const origDb = process.env.DATABASE_URL;
    const origTest = process.env.TEST_DATABASE_URL;
    try {
      process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/planner';
      delete process.env.TEST_DATABASE_URL;
      assert.throws(() => assertSeparateTestDatabase(), /not configured/i);

      process.env.TEST_DATABASE_URL = 'postgresql://u:p@localhost:5432/planner';
      assert.throws(() => assertSeparateTestDatabase(), /must be different/i);

      process.env.TEST_DATABASE_URL = 'postgresql://other:p@127.0.0.1/planner?sslmode=disable';
      assert.throws(() => assertSeparateTestDatabase(), /same database/i);

      process.env.TEST_DATABASE_URL = 'postgresql://u:p@localhost:5432/planner_test';
      assert.doesNotThrow(() => assertSeparateTestDatabase());
    } finally {
      if (origDb === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = origDb;
      if (origTest === undefined) delete process.env.TEST_DATABASE_URL; else process.env.TEST_DATABASE_URL = origTest;
    }
  });

  it('keeps all MastersPages and CalendarsPage API calls prefixed with /api/masters/', () => {
    const mastersSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/MastersPages.tsx'), 'utf8');
    const calSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/CalendarsPage.tsx'), 'utf8');
    const re = /\/api\/(divisions|departments|customers|items|machine-groups|machines|committed-loads|downtime|calendars|calendar-exceptions|skills|pool-headcounts|employees|routing-templates|routings|boms|stock|purchase-receipts)(?=[/?'`])/g;
    assert.equal(mastersSrc.match(re), null, 'Found unprefixed master API calls in MastersPages.tsx');
    assert.equal(calSrc.match(re), null, 'Found unprefixed master API calls in CalendarsPage.tsx');
    assert.match(calSrc, /Calendar exceptions/);
    assert.match(calSrc, /\/api\/masters\/calendar-exceptions/);
  });

  it('wires AuditPage user filter and filtered server CSV export', () => {
    const adminUi = fs.readFileSync(path.resolve(process.cwd(), 'src/pages/AdminPages.tsx'), 'utf8');
    const adminApi = fs.readFileSync(path.resolve(process.cwd(), 'src/server/routes/admin.ts'), 'utf8');
    assert.match(adminUi, /user_id/);
    assert.match(adminUi, /\/api\/audit\/export\.csv\$\{qs/);
    assert.match(adminApi, /buildAuditFilterClause/);
  });

  it('includes a PostgreSQL 16 GitHub Actions workflow with no real secrets and strict DB skip failure', () => {
    const wfPath = path.resolve(process.cwd(), '.github/workflows/stage1-ci.yml');
    const wf = fs.readFileSync(wfPath, 'utf8');
    assert.match(wf, /postgres:16/);
    assert.match(wf, /planner_app/);
    assert.match(wf, /planner_test/);
    assert.match(wf, /REQUIRE_DB_TESTS:\s*"?1"?/);
    assert.doesNotMatch(wf, /\$\{\{\s*secrets\./);
    assert.match(wf, /# skipped/);
  });
});

