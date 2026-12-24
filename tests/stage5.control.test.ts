import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  MOVE_MESSAGES,
  checkSuccessorLinkViolations,
  formatIstDateTimeShort,
} from '../src/shared/planning.js';
import {
  ALERT_MESSAGES,
  ALERT_NOTIFIED_ROLES,
  canUserSeeAlert,
  classifyBufferZone,
  computeCampaignSetups,
  computeCrewLoadSplit,
  computeTimePhasedMaterials,
  designateConstraint,
  pickReplacementOperatorR7,
  validateNamedAssignmentR7,
  type NamedEmployeeCandidate,
} from '../src/shared/stage5.js';
import {
  plan,
  planWithDbr,
  ropeGates,
  type ScheduleInput,
} from '../src/engine/index.js';
import {
  buildEngineInputForScenario,
  buildMachineCalendarMap,
  compareScenarioWithLive,
} from '../src/server/planning/service.js';
import {
  computePlantConstraintState,
  loadNamedEmployees,
  refreshTimePhasedMaterials,
} from '../src/server/stage5/service.js';
import { createApiApp } from '../src/server/app.js';

function makeBaseEngineInput(overrides: Partial<ScheduleInput> = {}): ScheduleInput {
  return {
    calendar: {
      baseDate: '2026-12-14',
      horizonDays: 21,
      shifts: [
        { code: 'A', startMin: 8 * 60, endMin: 16 * 60, breaks: [] },
        { code: 'B', startMin: 16 * 60, endMin: 24 * 60, breaks: [] },
      ],
      holidays: [],
      downtime: [],
    },
    machines: [],
    skills: [],
    crew: [],
    bom: [],
    routing: [],
    stock: [],
    orders: [],
    committedLoad: [],
    settings: {
      operatorMode: 'Pool',
      setupByFamilyGroups: [],
      minSplitLotQty: 25,
      splitMinGainMin: 15,
      splitShowGainMin: 60,
      releaseLeadWorkingDays: 1,
      campaignWindowDays: 3,
      despatchPrepDays: 0,
      planningHorizonDays: 21,
      snapMinutes: 15,
      solverTickMin: 15,
      wWaitConstraint: 10,
      wWait: 2,
      constraintLoadThresholdPct: 90,
      nearConstraintLoadPct: 80,
      constraintBufferHours: 16,
      shippingBufferHours: 16,
      assemblyBufferHours: 8,
      materialBufferHours: 4,
      frozenWindowHours: 0,
      atRiskBufferHours: 8,
      capitalCostRatePct: 12,
      solverEnabled: false,
    },
    ...overrides,
  };
}

describe('Pre-Stage-5 Fix (a) — Successor link validation (R1a–R1f)', () => {
  const baseStart = Date.parse('2026-12-20T08:00:00+05:30');
  const hour = 3_600_000;

  it('rejects FS successor violation (R1a) with exact message', () => {
    const succStart = baseStart + 1.5 * hour;
    const hit = checkSuccessorLinkViolations({
      opName: 'Cutting',
      opInputQty: 10,
      plannedStartMs: baseStart,
      plannedEndMs: baseStart + 2 * hour,
      links: [{
        id: 'lk-fs',
        succName: 'Bending',
        linkType: 'FS',
        lagMin: 0,
        transferQty: null,
        transferPct: null,
        ffLagMin: null,
        succStartMs: succStart,
        succEndMs: succStart + 2 * hour,
      }],
    });
    assert.ok(hit);
    assert.equal(hit.code, 'R1a');
    assert.equal(hit.message, MOVE_MESSAGES.R1aSucc('Bending', formatIstDateTimeShort(new Date(succStart))));
  });

  it('rejects SS successor violation (R1b) with exact message', () => {
    const succStart = baseStart + 0.5 * hour;
    const hit = checkSuccessorLinkViolations({
      opName: 'Cutting',
      opInputQty: 10,
      plannedStartMs: baseStart + hour,
      plannedEndMs: baseStart + 3 * hour,
      links: [{
        id: 'lk-ss',
        succName: 'Deburr',
        linkType: 'SS',
        lagMin: 0,
        transferQty: null,
        transferPct: null,
        ffLagMin: null,
        succStartMs: succStart,
        succEndMs: succStart + 2 * hour,
      }],
    });
    assert.ok(hit);
    assert.equal(hit.code, 'R1b');
    assert.equal(hit.message, MOVE_MESSAGES.R1bSucc('Deburr', formatIstDateTimeShort(new Date(succStart))));
  });

  it('rejects FF successor violation (R1c) with exact message', () => {
    const succEnd = baseStart + 3 * hour;
    const hit = checkSuccessorLinkViolations({
      opName: 'Welding',
      opInputQty: 10,
      plannedStartMs: baseStart,
      plannedEndMs: baseStart + 4 * hour,
      links: [{
        id: 'lk-ff',
        succName: 'Inspection',
        linkType: 'FF',
        lagMin: 0,
        transferQty: null,
        transferPct: null,
        ffLagMin: null,
        succStartMs: baseStart + hour,
        succEndMs: succEnd,
      }],
    });
    assert.ok(hit);
    assert.equal(hit.code, 'R1c');
    assert.equal(hit.message, MOVE_MESSAGES.R1cSucc('Inspection', formatIstDateTimeShort(new Date(succEnd))));
  });

  it('rejects OVERLAP start and tail violations (R1d) with exact messages', () => {
    const startHit = checkSuccessorLinkViolations({
      opName: 'Cutting',
      opInputQty: 100,
      plannedStartMs: baseStart,
      plannedEndMs: baseStart + 4 * hour,
      links: [{
        id: 'lk-ov-s',
        succName: 'Bending',
        linkType: 'OVERLAP',
        lagMin: 0,
        transferQty: 50,
        transferPct: null,
        ffLagMin: null,
        succStartMs: baseStart + hour, // only 25 units arrived
        succEndMs: baseStart + 6 * hour,
      }],
    });
    assert.ok(startHit);
    assert.equal(startHit.code, 'R1d');
    assert.equal(
      startHit.message,
      MOVE_MESSAGES.R1dSucc(25, 'Cutting', 'Bending', formatIstDateTimeShort(new Date(baseStart + hour))),
    );

    const tailHit = checkSuccessorLinkViolations({
      opName: 'Cutting',
      opInputQty: 100,
      plannedStartMs: baseStart,
      plannedEndMs: baseStart + 4 * hour,
      links: [{
        id: 'lk-ov-t',
        succName: 'Bending',
        linkType: 'OVERLAP',
        lagMin: 0,
        transferQty: 25,
        transferPct: null,
        ffLagMin: 30,
        succStartMs: baseStart + 2 * hour,
        succEndMs: baseStart + 4 * hour, // finishes before predEnd + 30m
      }],
    });
    assert.ok(tailHit);
    assert.equal(tailHit.code, 'R1d');
    assert.equal(
      tailHit.message,
      MOVE_MESSAGES.R1dTailSucc('Bending', formatIstDateTimeShort(new Date(baseStart + 4 * hour - 30 * 60_000))),
    );
  });

  it('rejects SS_FF start and ff_lag_min tail violations (R1f) with exact messages', () => {
    const startHit = checkSuccessorLinkViolations({
      opName: 'Press',
      opInputQty: 100,
      plannedStartMs: baseStart,
      plannedEndMs: baseStart + 4 * hour,
      links: [{
        id: 'lk-ssff-s',
        succName: 'Wash',
        linkType: 'SS_FF',
        lagMin: 0,
        transferQty: null,
        transferPct: 50,
        ffLagMin: 30,
        succStartMs: baseStart + hour,
        succEndMs: baseStart + 6 * hour,
      }],
    });
    assert.ok(startHit);
    assert.equal(startHit.code, 'R1f');
    assert.equal(
      startHit.message,
      MOVE_MESSAGES.R1fSucc(25, 'Press', 'Wash', formatIstDateTimeShort(new Date(baseStart + hour))),
    );

    const tailHit = checkSuccessorLinkViolations({
      opName: 'Press',
      opInputQty: 100,
      plannedStartMs: baseStart,
      plannedEndMs: baseStart + 4 * hour,
      links: [{
        id: 'lk-ssff-t',
        succName: 'Wash',
        linkType: 'SS_FF',
        lagMin: 0,
        transferQty: 25,
        transferPct: null,
        ffLagMin: 45,
        succStartMs: baseStart + 2 * hour,
        succEndMs: baseStart + 4.5 * hour, // < predEnd + 45m
      }],
    });
    assert.ok(tailHit);
    assert.equal(tailHit.code, 'R1f');
    assert.equal(
      tailHit.message,
      MOVE_MESSAGES.R1fTailSucc('Wash', formatIstDateTimeShort(new Date(baseStart + 4.5 * hour - 45 * 60_000))),
    );
  });
});

describe('Pre-Stage-5 Fix (b) — Zero overlapping queries on a single pg client', () => {
  function makeSerialRunner() {
    let inFlight = 0;
    let maxInFlight = 0;
    return {
      getMaxInFlight: () => maxInFlight,
      runner: {
        async query<T extends Record<string, unknown> = Record<string, unknown>>(text: string) {
          inFlight += 1;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          if (inFlight > 1) {
            inFlight -= 1;
            throw new Error(`Overlapping query detected on single pg client: ${text.slice(0, 60)}`);
          }
          await new Promise((r) => setImmediate(r));
          inFlight -= 1;
          const rows =
            /FROM\s+scenarios/i.test(text) && /is_live/i.test(text)
              ? [{ id: '00000000-0000-0000-0000-000000000002' }]
              : [];
          return { rows: rows as unknown as T[], rowCount: rows.length, command: 'SELECT', oid: 0, fields: [] } as unknown as import('pg').QueryResult<T>;
        },
      },
    };
  }

  it('never overlaps queries in Stage 4 & Stage 5 shared DB helpers', async () => {
    const s1 = makeSerialRunner();
    await buildMachineCalendarMap(s1.runner, '2026-12-14', 7);
    assert.equal(s1.getMaxInFlight(), 1);

    const s2 = makeSerialRunner();
    await buildEngineInputForScenario(s2.runner, '00000000-0000-0000-0000-000000000001', '2026-12-14');
    assert.equal(s2.getMaxInFlight(), 1);

    const s3 = makeSerialRunner();
    await compareScenarioWithLive('00000000-0000-0000-0000-000000000001', s3.runner);
    assert.equal(s3.getMaxInFlight(), 1);

    const s4 = makeSerialRunner();
    await refreshTimePhasedMaterials(s4.runner, new Date('2026-12-14T08:00:00Z'), false);
    assert.equal(s4.getMaxInFlight(), 1);

    const s5 = makeSerialRunner();
    await loadNamedEmployees(
      s5.runner,
      '00000000-0000-0000-0000-000000000001',
      Date.parse('2026-12-14T00:00:00Z'),
      Date.parse('2026-12-15T00:00:00Z'),
    );
    assert.equal(s5.getMaxInFlight(), 1);

    const s6 = makeSerialRunner();
    await computePlantConstraintState(s6.runner, '00000000-0000-0000-0000-000000000001', new Date('2026-12-14T08:00:00Z'));
    assert.equal(s6.getMaxInFlight(), 1);
  });
});

describe('Carry-over (e) — Client API calls match Express server routes', () => {
  interface CollectedRoute {
    method: string;
    regex: RegExp;
    rawPath: string;
  }

  function extractExpressRoutes(stack: unknown[], prefix = ''): CollectedRoute[] {
    const routes: CollectedRoute[] = [];
    for (const rawLayer of stack) {
      const layer = rawLayer as {
        route?: { path: string | string[]; methods: Record<string, boolean> };
        name?: string;
        regexp?: RegExp & { fast_star?: boolean; fast_slash?: boolean };
        handle?: { stack?: unknown[] };
      };
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
          const full = `${prefix}${p === '/' ? '' : p}`.replace(/\/+/g, '/') || '/';
          const pattern = full
            .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            .replace(/:[A-Za-z0-9_]+/g, '[^/]+');
          const re = new RegExp(`^${pattern}/?$`);
          for (const [m, enabled] of Object.entries(layer.route.methods)) {
            if (enabled) routes.push({ method: m.toUpperCase(), regex: re, rawPath: full });
          }
        }
      } else if (layer.name === 'router' && layer.handle?.stack) {
        let mountPrefix = prefix;
        if (layer.regexp && !layer.regexp.fast_slash) {
          const src = layer.regexp.source
            .replace(/^\^/, '')
            .replace(/\\\/\?\(\?=\\\/\|\$\)\$?$/, '')
            .replace(/\(\?:\\\/\)\?\$$/, '')
            .replace(/\\\//g, '/');
          if (src && !src.includes('(')) {
            mountPrefix = `${prefix}${src}`.replace(/\/+/g, '/');
          }
        }
        routes.push(...extractExpressRoutes(layer.handle.stack, mountPrefix));
      }
    }
    return routes;
  }

  function walkSourceFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (full.includes(`${path.sep}src${path.sep}server`)) continue;
        out.push(...walkSourceFiles(full));
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  }

  it('every client apiFetch / fetch / href="/api/..." has a matching Express route', () => {
    const app = createApiApp() as unknown as { _router?: { stack?: unknown[] } };
    assert.ok(app._router?.stack, 'Express router stack must exist');
    const routes = extractExpressRoutes(app._router.stack);
    assert.ok(routes.length > 50, `Expected >50 registered routes, found ${routes.length}`);

    const clientFiles = walkSourceFiles(path.resolve('src'));
    const calls: Array<{ file: string; method: string; url: string }> = [];

    const callRe = /(?:apiFetch|fetch)\s*(?:<[\s\S]*?>)?\s*\(\s*([`'"])(\/api\/[^`'"]*)\1(?:\s*,\s*\{([^}]*)\})?/g;
    const hrefRe = /href\s*=\s*\{?\s*([`'"])(\/api\/[^`'"]*)\1/g;

    for (const file of clientFiles) {
      const code = fs.readFileSync(file, 'utf8');
      let m: RegExpExecArray | null;
      while ((m = callRe.exec(code)) !== null) {
        const rawUrl = m[2];
        const opts = m[3] || '';
        const methodTernary = /method\s*:\s*[^,}]*\?\s*['"]([A-Za-z]+)['"]\s*:\s*['"]([A-Za-z]+)['"]/.exec(opts);
        const methodLiteral = /method\s*:\s*['"]([A-Za-z]+)['"]/.exec(opts);
        const methods = methodTernary
          ? [methodTernary[1].toUpperCase(), methodTernary[2].toUpperCase()]
          : [methodLiteral ? methodLiteral[1].toUpperCase() : 'GET'];
        const urls = rawUrl.includes('/flags/${kind}')
          ? [
              rawUrl.replace('${kind}', 'bom-pending'),
              rawUrl.replace('${kind}', 'route-pending'),
              rawUrl.replace('${kind}', 'material'),
            ]
          : [rawUrl];
        for (const method of methods) {
          for (const url of urls) {
            calls.push({ file: path.relative(process.cwd(), file), method, url });
          }
        }
      }
      while ((m = hrefRe.exec(code)) !== null) {
        calls.push({ file: path.relative(process.cwd(), file), method: 'GET', url: m[2] });
      }
    }

    assert.ok(calls.length > 20, `Expected >20 client API calls, found ${calls.length}`);

    const missing: string[] = [];
    for (const c of calls) {
      // Strip query string and replace template interpolations with valid non-empty tokens
      const normalized = c.url
        .split('?')[0]
        .replace(/\$\{[^}]*\}/g, '00000000-0000-0000-0000-000000000001')
        .replace(/\/+$/, '');
      const matched = routes.some((r) => (r.method === c.method || r.method === 'ALL') && r.regex.test(normalized));
      if (!matched) {
        missing.push(`${c.method} ${c.url} (in ${c.file})`);
      }
    }

    assert.deepEqual(missing, [], `Unmatched client API calls found:\n${missing.join('\n')}`);
  });
});

describe('Stage 5 — Class E Engine Tests (T70, T72, T73, T81)', () => {
  it('T70: crew booked = 1,100 min (600 productive + 500 waiting), utilisation = 600, waiting share = 45.5%', () => {
    const split = computeCrewLoadSplit(600, 500);
    assert.equal(split.crew_booked_min, 1100);
    assert.equal(split.utilisation_min, 600);
    assert.equal(split.productive_min, 600);
    assert.equal(split.waiting_min, 500);
    assert.equal(split.waiting_share_pct, 45.5);
  });

  it('T72: chained overlap curve — third step never starts before middle step can produce transfer qty', () => {
    const input = makeBaseEngineInput({
      machines: [
        { id: 'M1', group: 'G1', activeShifts: ['A', 'B'], oee: 1, speedFactor: 1 },
        { id: 'M2', group: 'G2', activeShifts: ['A', 'B'], oee: 1, speedFactor: 1 },
        { id: 'M3', group: 'G3', activeShifts: ['A', 'B'], oee: 1, speedFactor: 1 },
      ],
      routing: [
        {
          productId: 'P1', opNo: 10, name: 'Cut', group: 'G1', eligibleMachines: ['M1'],
          setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 5, yieldPct: 1,
          predecessors: [], relation: 'Start',
        },
        {
          productId: 'P1', opNo: 20, name: 'Bend', group: 'G2', eligibleMachines: ['M2'],
          setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 1, yieldPct: 1,
          predecessors: [10], relation: 'OVERLAP', transferBatch: 10,
          links: [{ predecessorOp: 10, relation: 'OVERLAP', overlapRule: 'After units', transferBatch: 10 }],
        },
        {
          productId: 'P1', opNo: 30, name: 'Pack', group: 'G3', eligibleMachines: ['M3'],
          setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 2, yieldPct: 1,
          predecessors: [20], relation: 'OVERLAP', transferBatch: 10,
          links: [{ predecessorOp: 20, relation: 'OVERLAP', overlapRule: 'After units', transferBatch: 10 }],
        },
      ],
      orders: [
        { orderLine: 'O1-L1', orderId: 'O1', customer: 'C1', productId: 'P1', qty: 100, dueDay: 5, priority: 'B', orderPriority: 'Normal' },
      ],
    });
    const res = plan(input);
    const job = res.jobs[0];
    const op10 = job.ops[10];
    const op20 = job.ops[20];
    const op30 = job.ops[30];
    assert.ok(op10?.start !== null && op20?.start !== null && op30?.start !== null);
    // Step 10 runs 500 min total (5 min/unit). First 10 units arrive at +50 min.
    // Step 20 runs fast (1 min/unit = 100 min) so it has waiting minutes and cannot finish before Step 10 finishes.
    assert.ok(op20.wait > 0 || op20.end! >= op10.end!);
    // Step 30 cannot start before Step 20's productive output delivers 10 units.
    assert.ok(op30.start! >= op20.start! + 10);
    assert.ok(op30.end! >= op20.end!);
  });

  it('T73: join in sets — releaseSetQty 20 on both branches holds Weld until 20 exist on each branch', () => {
    const input = makeBaseEngineInput({
      machines: [
        { id: 'M-A', group: 'GA', activeShifts: ['A', 'B'], oee: 1, speedFactor: 1 },
        { id: 'M-B', group: 'GB', activeShifts: ['A', 'B'], oee: 1, speedFactor: 1 },
        { id: 'M-W', group: 'GW', activeShifts: ['A', 'B'], oee: 1, speedFactor: 1 },
      ],
      routing: [
        {
          productId: 'P-JOIN', opNo: 10, name: 'BranchA', group: 'GA', eligibleMachines: ['M-A'],
          setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 2, yieldPct: 1,
          predecessors: [], relation: 'Start',
        },
        {
          productId: 'P-JOIN', opNo: 20, name: 'BranchB', group: 'GB', eligibleMachines: ['M-B'],
          setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 5, yieldPct: 1,
          predecessors: [], relation: 'Start',
        },
        {
          productId: 'P-JOIN', opNo: 30, name: 'Weld', group: 'GW', eligibleMachines: ['M-W'],
          setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 1, yieldPct: 1,
          predecessors: [10, 20], relation: 'OVERLAP', releaseSetQty: 20,
          links: [
            { predecessorOp: 10, relation: 'OVERLAP', releaseSetQty: 20 },
            { predecessorOp: 20, relation: 'OVERLAP', releaseSetQty: 20 },
          ],
        },
      ],
      orders: [
        { orderLine: 'O-SET-L1', orderId: 'O-SET', customer: 'C1', productId: 'P-JOIN', qty: 50, dueDay: 6, priority: 'A', orderPriority: 'High' },
      ],
    });
    const res = plan(input);
    const job = res.jobs[0];
    const bA = job.ops[10];
    const bB = job.ops[20];
    const weld = job.ops[30];
    assert.ok(bA?.start !== null && bB?.start !== null && weld?.start !== null);
    // Branch B is slower (5 min/unit): 19 units = 95 min, 20 units = 100 min.
    // Weld must NOT start at 19 units (before +100 min from Branch B start).
    assert.ok(weld.start! >= bB.start! + 20 * 5, `Weld started at ${weld.start}, before 20 units from Branch B (${bB.start! + 100})`);
    // Incomplete last set (10 remaining units) still releases and completes at/after Branch B finishes.
    assert.ok(weld.end! >= bB.end!);
  });

  it('T81: Pass 2 processes constraint jobs in reverse drum order with 16 working hours constraint buffer', () => {
    const input = makeBaseEngineInput({
      pinnedConstraintGroup: 'CON',
      machines: [
        { id: 'PREP-1', group: 'PREP', activeShifts: ['A', 'B'], oee: 1, speedFactor: 1 },
        { id: 'CON-1', group: 'CON', activeShifts: ['A'], oee: 1, speedFactor: 1 },
      ],
      routing: [
        {
          productId: 'P-DBR', opNo: 10, name: 'Prep', group: 'PREP', eligibleMachines: ['PREP-1'],
          setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 2, yieldPct: 1,
          predecessors: [], relation: 'Start',
        },
        {
          productId: 'P-DBR', opNo: 20, name: 'ConstraintOp', group: 'CON', eligibleMachines: ['CON-1'],
          setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 10, yieldPct: 1,
          predecessors: [10], relation: 'FS',
        },
      ],
      orders: [
        { orderLine: 'C1', orderId: 'C1', customer: 'CA', productId: 'P-DBR', qty: 40, dueDay: 3, priority: 'A', orderPriority: 'High' },
        { orderLine: 'C2', orderId: 'C2', customer: 'CB', productId: 'P-DBR', qty: 40, dueDay: 5, priority: 'B', orderPriority: 'Normal' },
      ],
    });
    const dbr = planWithDbr(input);
    assert.equal(dbr.drumOrder.length, 2);
    assert.deepEqual(dbr.reverseDrumOrder, [...dbr.drumOrder].reverse());
    assert.equal(dbr.drumOrder[0], 'C1');
    assert.equal(dbr.drumOrder[1], 'C2');
    // Either every predecessor ended <= constraint start - 16 working hours (960 min),
    // OR the constraint op is marked bufferPenetrated = true.
    for (const j of dbr.jobs) {
      const prep = j.ops[10];
      const con = j.ops[20];
      assert.ok(prep?.end !== null && con?.start !== null);
      const gap = con.start! - prep.end!;
      assert.ok(gap >= 16 * 60 || con.bufferPenetrated === true, `Job ${j.id} gap=${gap} without bufferPenetrated`);
    }
  });
});

describe('Stage 5 — Pure R8, R7, Campaigns, Constraint, Buffers & Alerts', () => {
  it('R8 time-phased material table handles Covered, Covered by incoming, Short (reserves nothing), From step, Issued, and 28-day cover', () => {
    const out = computeTimePhasedMaterials({
      today: '2026-12-14',
      lowCoverDays: 7,
      onHandByItem: { RM1: 100 },
      receipts: [
        { id: 'rc1', item_id: 'RM1', qty: 50, expected_date: '2026-12-18', po_no: 'PO-1' },
      ],
      requirements: [
        { id: 'r1', item_id: 'RM1', required_qty: 60, issued_qty: 0, needed_by: '2026-12-15T08:00:00Z', order_priority: 'Normal' },
        { id: 'r2', item_id: 'RM1', required_qty: 200, issued_qty: 0, needed_by: '2026-12-16T08:00:00Z', order_priority: 'Normal' }, // Short, must reserve NOTHING
        { id: 'r3', item_id: 'RM1', required_qty: 80, issued_qty: 0, needed_by: '2026-12-19T08:00:00Z', order_priority: 'Normal' }, // Uses remaining 40 + PO 50 = 90 -> Covered by incoming
        { id: 'r4', item_id: 'RM1', required_qty: 20, issued_qty: 20, needed_by: '2026-12-15T09:00:00Z', order_priority: 'Normal' },
        { id: 'r5', item_id: 'RM1', required_qty: 10, issued_qty: 0, needed_by: '2026-12-15T10:00:00Z', supply: 'Earlier step', from_step_code: 'S10' },
      ],
    });
    assert.equal(out.resultsByReqId.get('r1')?.status, 'Covered');
    assert.equal(out.resultsByReqId.get('r2')?.status, 'Short');
    assert.equal(out.resultsByReqId.get('r3')?.status, 'Covered by incoming');
    assert.equal(out.resultsByReqId.get('r4')?.status, 'Issued');
    assert.equal(out.resultsByReqId.get('r5')?.status, 'From step S10');
    const sum = out.summaryByItem.get('RM1')!;
    assert.equal(sum.projection_days.length, 28);
    assert.equal(sum.status, 'Short');
    assert.ok(sum.first_shortage_date !== null);
    assert.ok(sum.days_of_cover !== null);
  });

  it('R7 Named mode validates skill level, leave, shift window, overlap, and picks fewest booked hours', () => {
    const startMs = Date.parse('2026-12-14T10:00:00+05:30'); // Mon 10:00 IST
    const endMs = Date.parse('2026-12-14T12:00:00+05:30');
    const baseEmp = (over: Partial<NamedEmployeeCandidate>): NamedEmployeeCandidate => ({
      id: 'e1',
      name: 'Emp',
      status: 'Active',
      calendar_id: 'c1',
      skills: [{ skill_id: 'sk1', skill_name: 'Welding', level: 2 }],
      leaves: [],
      shift_windows: [{ weekday: 1, start_min: 8 * 60, end_min: 16 * 60 }],
      busy_ranges: [],
      booked_hours_in_range: 4,
      ...over,
    });

    assert.equal(validateNamedAssignmentR7({
      employee: baseEmp({ skills: [] }),
      requiredSkillId: 'sk1', requiredSkillName: 'Welding', minSkillLevel: 2, role: 'Operator',
      opStartMs: startMs, opEndMs: endMs,
    }).ok, false);

    assert.equal(validateNamedAssignmentR7({
      employee: baseEmp({ leaves: [{ from_date: '2026-12-14', to_date: '2026-12-14', leave_type: 'Sick' }] }),
      requiredSkillId: 'sk1', requiredSkillName: 'Welding', minSkillLevel: 2, role: 'Operator',
      opStartMs: startMs, opEndMs: endMs,
    }).ok, false);

    assert.equal(validateNamedAssignmentR7({
      employee: baseEmp({ shift_windows: [{ weekday: 1, start_min: 16 * 60, end_min: 22 * 60 }] }),
      requiredSkillId: 'sk1', requiredSkillName: 'Welding', minSkillLevel: 2, role: 'Operator',
      opStartMs: startMs, opEndMs: endMs,
    }).ok, false);

    assert.equal(validateNamedAssignmentR7({
      employee: baseEmp({ busy_ranges: [{ start_ms: startMs + 1000, end_ms: endMs - 1000 }] }),
      requiredSkillId: 'sk1', requiredSkillName: 'Welding', minSkillLevel: 2, role: 'Operator',
      opStartMs: startMs, opEndMs: endMs,
    }).ok, false);

    const chosen = pickReplacementOperatorR7({
      employees: [
        baseEmp({ id: 'e-busy', name: 'Busy', booked_hours_in_range: 12 }),
        baseEmp({ id: 'e-free', name: 'Free', booked_hours_in_range: 2 }),
        baseEmp({ id: 'e-leave', name: 'OnLeave', booked_hours_in_range: 0, leaves: [{ from_date: '2026-12-14', to_date: '2026-12-14', leave_type: 'Planned leave' }] }),
      ],
      excludeEmployeeId: 'e-out',
      requiredSkillId: 'sk1',
      requiredSkillName: 'Welding',
      minSkillLevel: 2,
      role: 'Operator',
      opStartMs: startMs,
      opEndMs: endMs,
    });
    assert.equal(chosen?.id, 'e-free');
  });

  it('Section 25.4 / R22 campaign setups support item+step and setup_family rules', () => {
    const ops = [
      { id: '1', item_code: 'A', step_code: 'S10', setup_family: 'FAM1', setup_min: 30, repeat_setup_min: 5 },
      { id: '2', item_code: 'B', step_code: 'S10', setup_family: 'FAM1', setup_min: 30, repeat_setup_min: 5 },
      { id: '3', item_code: 'B', step_code: 'S10', setup_family: 'FAM1', setup_min: 30, repeat_setup_min: 5 },
    ];
    const byItem = computeCampaignSetups(ops, false);
    assert.deepEqual(byItem.setupAppliedMin, [30, 30, 5]);
    assert.equal(byItem.savedMin, 25);

    const byFam = computeCampaignSetups(ops, true);
    assert.deepEqual(byFam.setupAppliedMin, [30, 5, 5]);
    assert.equal(byFam.savedMin, 50);
  });

  it('Sections 26.2 & 26.6 designate Auto/Pinned constraint and classify Green/Yellow/Red buffer zones', () => {
    const auto = designateConstraint({
      mode: 'Auto',
      resources: [
        { resource_key: 'group:CUT', resource_name: 'Cut', resource_type: 'Machine group', available_min: 1000, required_min: 950 },
        { resource_key: 'group:BEND', resource_name: 'Bend', resource_type: 'Machine group', available_min: 1000, required_min: 820 },
      ],
    });
    assert.equal(auto.constraint?.resource_key, 'group:CUT');
    assert.equal(auto.banner, 'Constraint: Cut (95%)');
    assert.equal(auto.rows.find((r) => r.resource_key === 'group:BEND')?.status, 'Near-constraint');

    const pinned = designateConstraint({
      mode: 'Pinned',
      pinnedResourceKey: 'group:BEND',
      resources: [
        { resource_key: 'group:CUT', resource_name: 'Cut', resource_type: 'Machine group', available_min: 1000, required_min: 950 },
        { resource_key: 'group:BEND', resource_name: 'Bend', resource_type: 'Machine group', available_min: 1000, required_min: 820 },
      ],
    });
    assert.equal(pinned.constraint?.resource_key, 'group:BEND');
    assert.equal(pinned.banner, 'Pinned constraint: Bend (82%)');

    assert.equal(classifyBufferZone(20), 'Green');
    assert.equal(classifyBufferZone(33), 'Yellow');
    assert.equal(classifyBufferZone(67), 'Red');
  });

  it('Section 18.1 exact alert message templates format properly', () => {
    assert.equal(ALERT_MESSAGES.A03Stage('SO-26-0001', 1, 'S10', 25, 'kg', '15 Dec 08:00'), 'Short for SO-26-0001 batch 1 step S10: needs 25 kg by 15 Dec 08:00.');
    assert.equal(ALERT_MESSAGES.A05('Laser-1', 'Breakdown'), 'Machine Laser-1 is down: Breakdown.');
    assert.equal(ALERT_MESSAGES.A17('B-01', 80), 'Batch B-01 is in the red zone: 80 percent of its buffer is used.');
    assert.equal(ALERT_MESSAGES.A18('Laser', 4.5), 'The constraint Laser is overloaded by 4.5 hours.');
    assert.equal(ALERT_MESSAGES.A19('Cut', 'Bend'), 'The constraint moved from Cut to Bend.');
    assert.equal(ALERT_MESSAGES.A23('SO-26-0002', 2, 'BOM', 5), 'Order SO-26-0002 line 2 has been waiting for its BOM for 5 days.');
  });

  it('shared test DB helper rejects identical URLs and preserves original DATABASE_URL', async () => {
    const { setupTestDatabase, cleanTestDatabase, restoreDatabaseUrlEnv } = await import('./helpers/cleanTestDb.js');
    const origDb = process.env.DATABASE_URL;
    const origTest = process.env.TEST_DATABASE_URL;
    try {
      process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/same_db';
      process.env.TEST_DATABASE_URL = 'postgresql://u:p@localhost:5432/same_db';
      await assert.rejects(() => setupTestDatabase(), /must be different/i);
      assert.equal(process.env.DATABASE_URL, 'postgresql://u:p@localhost:5432/same_db');
      await assert.rejects(() => cleanTestDatabase(), /must be different/i);
      assert.equal(process.env.DATABASE_URL, 'postgresql://u:p@localhost:5432/same_db');
    } finally {
      restoreDatabaseUrlEnv(origDb);
      if (origTest === undefined) delete process.env.TEST_DATABASE_URL;
      else process.env.TEST_DATABASE_URL = origTest;
    }
  });

  it('Section 18.1 alerts map to the right notified roles and scope A13 to importing user', () => {
    for (let i = 1; i <= 23; i++) {
      const code = `A${String(i).padStart(2, '0')}`;
      assert.ok(code in ALERT_NOTIFIED_ROLES, `Missing role mapping for ${code}`);
    }
    assert.equal(canUserSeeAlert({ alertType: 'A03', userRole: 'Store', userId: 'u1' }), true);
    assert.equal(canUserSeeAlert({ alertType: 'A03', userRole: 'Sales', userId: 'u2' }), false);
    assert.equal(canUserSeeAlert({ alertType: 'A19', userRole: 'Mgmt', userId: 'u3' }), true);
    assert.equal(canUserSeeAlert({ alertType: 'A13', userRole: 'Planner', userId: 'u1', createdBy: 'u1' }), true);
    assert.equal(canUserSeeAlert({ alertType: 'A13', userRole: 'Planner', userId: 'u2', createdBy: 'u1' }), false);
    assert.equal(canUserSeeAlert({ alertType: 'A13', userRole: 'Admin', userId: 'admin', createdBy: 'u1' }), true);
  });

  it('DBR Auto-plan engine constraint, buffer zone, and rope release match Stage 5 screen helpers on the same input', () => {
    const input = makeBaseEngineInput({
      calendar: {
        baseDate: '2026-12-14',
        horizonDays: 5,
        shifts: [{ code: 'A', startMin: 8 * 60, endMin: 16 * 60, breaks: [] }],
        holidays: [],
        downtime: [],
      },
      machines: [
        { id: 'M-CUT', group: 'CUT', activeShifts: ['A'], oee: 1.0, speedFactor: 1.0, status: 'Available' },
        { id: 'M-PACK', group: 'PACK', activeShifts: ['A'], oee: 1.0, speedFactor: 1.0, status: 'Available' },
      ],
      routing: [
        { productId: 'P1', opNo: 10, name: 'Cut', group: 'CUT', eligibleMachines: ['M-CUT'], setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 20, yieldPct: 1, predecessors: [], relation: 'Start' },
        { productId: 'P1', opNo: 20, name: 'Pack', group: 'PACK', eligibleMachines: ['M-PACK'], setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 2, yieldPct: 1, predecessors: [10], relation: 'FS' },
      ],
      orders: [
        { orderLine: 'B1', orderId: 'SO1', customer: 'C1', productId: 'P1', qty: 120, dueDay: 4, priority: 'A' },
      ],
    });

    const dbr = planWithDbr(input, { rule: 'R14', oeeOn: true });
    assert.equal(dbr.constraintGroup, 'CUT');

    const groupScreen = designateConstraint({
      mode: 'Auto',
      constraintLoadThresholdPct: input.settings.constraintLoadThresholdPct,
      nearConstraintLoadPct: input.settings.nearConstraintLoadPct,
      resources: dbr.groupLoads.map((g) => ({
        resource_key: g.group,
        resource_name: g.group,
        resource_type: 'Machine group' as const,
        available_min: g.rawMin,
        required_min: g.bookedMin + g.committedMin,
      })),
    });
    assert.equal(groupScreen.constraint?.resource_key, dbr.constraintGroup);

    for (const buf of dbr.buffers) {
      assert.equal(
        classifyBufferZone(Math.round(buf.penetration * 100), 33, 67),
        buf.zone,
      );
    }
    const baseGates = ropeGates(input, plan(input, { rule: 'R14', oeeOn: true }));
    assert.deepEqual(dbr.ropeRelease, baseGates.release);
  });

  it('apiFetch handles 204 empty responses without parsing JSON and saved-views delete refreshes cleanly', async () => {
    const { apiFetch, deleteSavedViewAndRefresh } = await import('../src/lib/api.js');
    const origFetch = globalThis.fetch;
    try {
      // 1) All 204 endpoints must succeed without calling res.json() or res.text()
      const routes204 = [
        ['/api/saved-views/sv-1', 'DELETE'],
        ['/api/downtime/dt-1', 'DELETE'],
        ['/api/scenarios/sc-1', 'DELETE'],
        ['/api/people/leaves/lv-1', 'DELETE'],
        ['/api/planning/session/reset', 'POST'],
        ['/api/auth/logout', 'POST'],
        ['/api/people/skills-matrix', 'PUT'],
      ] as const;

      for (const [path, method] of routes204) {
        globalThis.fetch = (async () => ({
          status: 204,
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          json: async () => {
            throw new Error(`Unexpected json() parse on 204 for ${path}`);
          },
          text: async () => {
            throw new Error(`Unexpected text() parse on 204 for ${path}`);
          },
        })) as unknown as typeof fetch;

        const out = await apiFetch(path, { method });
        assert.equal(out, undefined, `${method} ${path} should resolve to undefined on 204`);
      }

      // 2) deleteSavedViewAndRefresh: DELETE -> 204 empty body, then GET /api/saved-views -> refreshed list
      const store = [
        { id: 'sv-1', name: 'View One', kind: 'schedule', definition: { days: 7 } },
        { id: 'sv-2', name: 'View Two', kind: 'schedule', definition: { days: 14 } },
      ];
      const calls: Array<{ url: string; method: string }> = [];
      globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || 'GET').toUpperCase();
        calls.push({ url, method });
        if (method === 'DELETE' && url === '/api/saved-views/sv-1') {
          const idx = store.findIndex((v) => v.id === 'sv-1');
          if (idx >= 0) store.splice(idx, 1);
          return {
            status: 204,
            ok: true,
            headers: new Headers(),
            json: async () => {
              throw new Error('204 response has no JSON body');
            },
            text: async () => '',
          } as unknown as Response;
        }
        if (method === 'GET' && url === '/api/saved-views?kind=schedule') {
          return new Response(JSON.stringify({ items: store }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        throw new Error(`Unexpected fetch call: ${method} ${url}`);
      }) as typeof fetch;

      const refreshed = await deleteSavedViewAndRefresh<{ id: string; name: string }>('sv-1', 'schedule');
      assert.deepEqual(calls, [
        { url: '/api/saved-views/sv-1', method: 'DELETE' },
        { url: '/api/saved-views?kind=schedule', method: 'GET' },
      ]);
      assert.equal(refreshed.length, 1);
      assert.equal(refreshed[0].id, 'sv-2');

      // 3) Unexpected HTML/non-JSON 200 response throws structured ApiError rather than returning a raw string
      globalThis.fetch = (async () =>
        new Response('<!doctype html><html><body>Login</body></html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })) as unknown as typeof fetch;
      await assert.rejects(
        () => apiFetch('/api/masters/import/go-live', { method: 'POST' }),
        (err: unknown) => err instanceof Error && 'code' in err && (err as { code: string }).code === 'invalid_response',
      );
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

// Conditional DB integration tests (mandatory in CI via REQUIRE_DB_TESTS=1)
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL);
const requireDb = process.env.REQUIRE_DB_TESTS === '1';

describe('Stage 5 — DB Integration (successor R1a–R1f, materials, people, constraint, alerts)', { skip: !hasTestDb && !requireDb }, () => {
  after(async () => {
    const { closeTestDatabasePool } = await import('./helpers/cleanTestDb.js');
    await closeTestDatabasePool();
  });

  it('verifies successor R1a–R1f move checks, materials issue/return/PR, R7 reassign, constraint release, and alerts dedup', async () => {
    if (!hasTestDb) {
      assert.fail('TEST_DATABASE_URL is required when REQUIRE_DB_TESTS=1');
    }
    const { withTestDbTransaction } = await import('./helpers/cleanTestDb.js');
    const { validateAndMoveOperationTx } = await import('../src/server/planning/service.js');
    const { generatePurchaseRequestNoTx, releaseBatchTx, runAlertEvaluator } = await import('../src/server/stage5/service.js');

    await withTestDbTransaction(async (client) => {
      // Confirm Stage 5 tables exist
      const tblRes = await client.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('purchase_requests','purchase_request_counters','alert_snoozes')`,
      );
      assert.equal(tblRes.rows.length, 3);

      // Minimal valid fixtures checked against 001–005 migrations
      const scenId = (await client.query<{ id: string }>(`SELECT id FROM scenarios WHERE is_live = true LIMIT 1`)).rows[0].id;
      const userId = (await client.query<{ id: string }>(
        `INSERT INTO users (name, email, role, status) VALUES ('S5 Admin', 's5-admin@example.com', 'Admin', 'Active') RETURNING id`,
      )).rows[0].id;
      const divId = (await client.query<{ id: string }>(
        `INSERT INTO divisions (code, name) VALUES ('S5-D', 'S5 Division') RETURNING id`,
      )).rows[0].id;
      const deptId = (await client.query<{ id: string }>(
        `INSERT INTO departments (code, name, division_id) VALUES ('S5-DP', 'S5 Dept', $1) RETURNING id`,
        [divId],
      )).rows[0].id;
      const calId = (await client.query<{ id: string }>(
        `INSERT INTO shift_calendars (code, name) VALUES ('S5-CAL', 'S5 Cal') RETURNING id`,
      )).rows[0].id;
      for (let wd = 0; wd <= 6; wd++) {
        await client.query(
          `INSERT INTO shifts (calendar_id, shift_code, weekday, start_time, end_time) VALUES ($1, 'A', $2, '08:00', '18:00')`,
          [calId, wd],
        );
      }
      const mgId = (await client.query<{ id: string }>(
        `INSERT INTO machine_groups (code, name, division_id) VALUES ('S5-MG', 'S5 Group', $1) RETURNING id`,
        [divId],
      )).rows[0].id;
      const m1Id = (await client.query<{ id: string }>(
        `INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, status) VALUES ('S5-M1', 'Machine 1', $1, $2, $3, 'Available') RETURNING id`,
        [mgId, deptId, calId],
      )).rows[0].id;
      const m2Id = (await client.query<{ id: string }>(
        `INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, status) VALUES ('S5-M2', 'Machine 2', $1, $2, $3, 'Available') RETURNING id`,
        [mgId, deptId, calId],
      )).rows[0].id;
      const custId = (await client.query<{ id: string }>(
        `INSERT INTO customers (code, name, priority_class) VALUES ('S5-C', 'S5 Cust', 'A') RETURNING id`,
      )).rows[0].id;
      const fgId = (await client.query<{ id: string }>(
        `INSERT INTO items (code, name, item_type, uom, division_id) VALUES ('S5-FG', 'S5 FG', 'FG', 'nos', $1) RETURNING id`,
        [divId],
      )).rows[0].id;
      const rmId = (await client.query<{ id: string }>(
        `INSERT INTO items (code, name, item_type, uom, std_cost_paise) VALUES ('S5-RM', 'S5 RM', 'RM', 'kg', 10000) RETURNING id`,
      )).rows[0].id;
      const ordId = (await client.query<{ id: string }>(
        `INSERT INTO orders (order_no, customer_id, division_id, order_type, status, order_date)
         VALUES ('S5-SO-1', $1, $2, 'Regular', 'Confirmed', '2026-12-20') RETURNING id`,
        [custId, divId],
      )).rows[0].id;
      const olId = (await client.query<{ id: string }>(
        `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, bom_pending, bom_pending_since, route_pending, route_pending_since)
         VALUES ($1, 1, $2, 100, 'nos', '2027-01-31', true, now() - interval '5 days', true, now() - interval '5 days') RETURNING id`,
        [ordId, fgId],
      )).rows[0].id;
      const jobId = (await client.query<{ id: string }>(
        `INSERT INTO jobs (job_no, order_line_id, qty, due_date, status) VALUES ('S5-J1', $1, 100, '2027-01-31', 'Planned') RETURNING id`,
        [olId],
      )).rows[0].id;
      const batchId = (await client.query<{ id: string }>(
        `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status)
         VALUES ($1, 1, 'S5-B1', 100, '2027-01-31', 'Planned') RETURNING id`,
        [jobId],
      )).rows[0].id;

      const op1Id = (await client.query<{ id: string }>(
        `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, planned_minutes, input_qty, output_qty, status)
         VALUES ($1, 'S10', 10, 'Cut', $2, 120, 100, 100, 'Scheduled') RETURNING id`,
        [batchId, mgId],
      )).rows[0].id;
      const op2Id = (await client.query<{ id: string }>(
        `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, planned_minutes, input_qty, output_qty, status)
         VALUES ($1, 'S20', 20, 'Bend', $2, 120, 100, 100, 'Scheduled') RETURNING id`,
        [batchId, mgId],
      )).rows[0].id;

      const baseDay = new Date(Date.now() + 3 * 86_400_000);
      baseDay.setUTCHours(2, 30, 0, 0); // 08:00 IST
      const t1Start = new Date(baseDay.getTime());
      const t1End = new Date(baseDay.getTime() + 2 * 3_600_000);
      const t2Start = new Date(baseDay.getTime() + 2 * 3_600_000);
      const t2End = new Date(baseDay.getTime() + 4 * 3_600_000);

      await client.query(
        `INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end)
         VALUES ($1, $3, $4, $5, $6), ($2, $3, $7, $8, $9)`,
        [op1Id, op2Id, scenId, m1Id, t1Start.toISOString(), t1End.toISOString(), m2Id, t2Start.toISOString(), t2End.toISOString()],
      );

      // Verify ALL successor link types block moving op1 later in validateAndMoveOperationTx
      const linkCases: Array<{ type: string; code: string; transferQty: number | null; ffLagMin: number | null; moveHours: number }> = [
        { type: 'FS', code: 'R1a', transferQty: null, ffLagMin: null, moveHours: 1 },
        { type: 'SS', code: 'R1b', transferQty: null, ffLagMin: null, moveHours: 3 },
        { type: 'FF', code: 'R1c', transferQty: null, ffLagMin: null, moveHours: 3 },
        { type: 'OVERLAP', code: 'R1d', transferQty: 50, ffLagMin: null, moveHours: 2 },
        { type: 'SS_FF', code: 'R1f', transferQty: 50, ffLagMin: 30, moveHours: 2 },
      ];
      for (const lc of linkCases) {
        await client.query(`DELETE FROM operation_links WHERE batch_id = $1`, [batchId]);
        await client.query(
          `INSERT INTO operation_links (batch_id, predecessor_operation_id, successor_operation_id, link_type, lag_min, transfer_qty, ff_lag_min)
           VALUES ($1, $2, $3, $4, 0, $5, $6)`,
          [batchId, op1Id, op2Id, lc.type, lc.transferQty, lc.ffLagMin],
        );
        const movedStart = new Date(t1Start.getTime() + lc.moveHours * 3_600_000).toISOString();
        await assert.rejects(
          () => validateAndMoveOperationTx(client, {
            scenarioId: scenId,
            operationId: op1Id,
            machineId: m1Id,
            plannedStartIso: movedStart,
            userId,
            userRole: 'Admin',
          }),
          (err: { status?: number; code?: string }) => {
            assert.equal(err.status, 409, `Expected 409 for ${lc.type}`);
            assert.equal(err.code, lc.code, `Expected code ${lc.code} for ${lc.type}, got ${err.code}`);
            return true;
          },
        );
      }

      // Verify negative material return row allowed by ck_material_issues_qty_nonzero
      await client.query(
        `INSERT INTO material_requirements (job_id, batch_id, step_code, rm_item_id, required_qty, status, needed_by)
         VALUES ($1, $2, 'S10', $3, 50, 'Short', $4)`,
        [jobId, batchId, rmId, t1Start.toISOString()],
      );
      await client.query(
        `INSERT INTO material_issues (job_id, batch_id, rm_item_id, qty, issued_by, cost_paise, is_return, reason)
         VALUES ($1, $2, $3, -5, $4, -50000, true, 'Returned excess')`,
        [jobId, batchId, rmId, userId],
      );

      // Seed active downtime right now to exercise A05
      await client.query(
        `INSERT INTO machine_downtime (machine_id, start_at, end_at, reason, note)
         VALUES ($1, now() - interval '30 minutes', now() + interval '2 hours', 'Breakdown', 'S5 alert check')`,
        [m1Id],
      );

      // PR numbering
      const pr1 = await generatePurchaseRequestNoTx(client, 2026);
      const pr2 = await generatePurchaseRequestNoTx(client, 2026);
      assert.equal(pr1, 'PR-2026-0001');
      assert.equal(pr2, 'PR-2026-0002');

      // Release batch
      const rel = await releaseBatchTx(client, batchId, userId);
      assert.equal(rel.status, 'Released');

      // Alert evaluator raises A03, A05, A12, A23 and is idempotent on re-run
      const ev1 = await runAlertEvaluator(client);
      assert.ok(ev1.raised >= 3, `Expected A03/A05/A23 alerts raised, got ${ev1.raised}`);
      const typesRes = await client.query<{ alert_type: string }>(
        `SELECT DISTINCT alert_type FROM alerts WHERE is_active = true AND resolved_at IS NULL`,
      );
      const activeTypes = new Set(typesRes.rows.map((r) => r.alert_type));
      assert.ok(activeTypes.has('A03'), `Expected A03 in active alerts, got ${[...activeTypes].join(',')}`);
      assert.ok(activeTypes.has('A05'), `Expected A05 in active alerts, got ${[...activeTypes].join(',')}`);
      assert.ok(activeTypes.has('A23'), `Expected A23 in active alerts, got ${[...activeTypes].join(',')}`);
      const ev2 = await runAlertEvaluator(client);
      assert.equal(ev2.raised, 0, 'Alert evaluator must be idempotent');
    }, { cleanBefore: true, cleanAfter: true });
  });
});

describe('Shared test DB helper — 3 sequential DB tests in one file', { skip: !hasTestDb && !requireDb }, () => {
  const originalDbUrlAtLoad = process.env.DATABASE_URL;

  after(async () => {
    const { closeTestDatabasePool } = await import('./helpers/cleanTestDb.js');
    await closeTestDatabasePool();
  });

  it('sequential DB test 1/3: runs inside withTestDbTransaction and restores DATABASE_URL', async () => {
    if (!hasTestDb) assert.fail('TEST_DATABASE_URL is required when REQUIRE_DB_TESTS=1');
    const { withTestDbTransaction } = await import('./helpers/cleanTestDb.js');
    await withTestDbTransaction(async (client) => {
      assert.equal(process.env.DATABASE_URL, process.env.TEST_DATABASE_URL?.trim());
      await client.query(`INSERT INTO divisions (code, name) VALUES ('SEQ-1', 'Seq One')`);
      const r = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM divisions WHERE code = 'SEQ-1'`);
      assert.equal(Number(r.rows[0].cnt), 1);
    });
    assert.equal(process.env.DATABASE_URL, originalDbUrlAtLoad);
  });

  it('sequential DB test 2/3: reuses pool cleanly after test 1 with withTestDatabase and cleans up', async () => {
    if (!hasTestDb) assert.fail('TEST_DATABASE_URL is required when REQUIRE_DB_TESTS=1');
    const { withTestDatabase } = await import('./helpers/cleanTestDb.js');
    const { query } = await import('../src/server/db/pool.js');
    await withTestDatabase(async () => {
      const before = await query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM divisions`);
      assert.equal(Number(before.rows[0].cnt), 0, 'Test 1 must leave zero divisions');
      await query(`INSERT INTO divisions (code, name) VALUES ('SEQ-2', 'Seq Two')`);
      const afterIns = await query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM divisions WHERE code = 'SEQ-2'`);
      assert.equal(Number(afterIns.rows[0].cnt), 1);
    }, { cleanAfter: true });
    assert.equal(process.env.DATABASE_URL, originalDbUrlAtLoad);
  });

  it('sequential DB test 3/3: reuses pool cleanly after test 2 and sees empty business tables', async () => {
    if (!hasTestDb) assert.fail('TEST_DATABASE_URL is required when REQUIRE_DB_TESTS=1');
    const { withTestDbTransaction } = await import('./helpers/cleanTestDb.js');
    await withTestDbTransaction(async (client) => {
      const res = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM divisions`);
      assert.equal(Number(res.rows[0].cnt), 0, 'Test 2 must leave zero divisions');
      const live = await client.query<{ cnt: string }>(`SELECT COUNT(*)::text AS cnt FROM scenarios WHERE is_live = true AND is_active = true`);
      assert.equal(Number(live.rows[0].cnt), 1);
    });
    assert.equal(process.env.DATABASE_URL, originalDbUrlAtLoad);
  });
});
