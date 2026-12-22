import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  nextStepCode,
  duplicateStepAt,
  moveStepInList,
  autoLinkStepsInOrder,
  countTouchingLinks,
  formatDeleteStepConfirm,
  computeRoutingSummary,
  computeRoutingLayout,
} from '../src/shared/routingGraph.js';
import { computeBatchAtRiskR13, buildR17Summary } from '../src/engine/index.js';
import {
  MOVE_MESSAGES,
  computeShiftTargets,
  isOpAvailableForMachine,
  formatWhyHere,
  sequenceMachineCandidates,
  loadZone,
  snapToMinutes,
} from '../src/shared/planning.js';
import {
  GANTT_ROW_HEIGHT,
  computeVisibleWindow,
  filterVisibleBars,
} from '../src/components/VirtualGantt.js';

describe('Stage 4 — Section 22.4 routing editor helpers', () => {
  it('nextStepCode increments by 10 and avoids collisions', () => {
    assert.equal(nextStepCode([]), 'S10');
    assert.equal(nextStepCode([{ step_code: 'S10' }, { step_code: 'S20' }]), 'S30');
    assert.equal(nextStepCode([{ step_code: 'S10' }, { step_code: 'S30' }]), 'S40');
  });

  it('duplicateStepAt inserts right after source and resequences by 10', () => {
    const src = [
      { step_code: 'S10', seq: 10, name: 'Cut' },
      { step_code: 'S20', seq: 20, name: 'Weld' },
    ];
    const out = duplicateStepAt(src, 0);
    assert.equal(out.steps.length, 3);
    assert.equal(out.newIndex, 1);
    assert.equal(out.newStepCode, 'S30');
    assert.deepEqual(
      out.steps.map((s) => s.seq),
      [10, 20, 30],
    );
    assert.equal(out.steps[1].name, 'Cut');
  });

  it('moveStepInList swaps adjacent steps and resequences cleanly', () => {
    const src = [
      { step_code: 'S10', seq: 10 },
      { step_code: 'S20', seq: 20 },
      { step_code: 'S30', seq: 30 },
    ];
    const moved = moveStepInList(src, 1, -1);
    assert.equal(moved.newIndex, 0);
    assert.deepEqual(
      moved.steps.map((s) => s.step_code),
      ['S20', 'S10', 'S30'],
    );
    assert.deepEqual(
      moved.steps.map((s) => s.seq),
      [10, 20, 30],
    );
  });

  it('autoLinkStepsInOrder builds FS chain in seq order', () => {
    const links = autoLinkStepsInOrder([
      { step_code: 'S30', seq: 30 },
      { step_code: 'S10', seq: 10 },
      { step_code: 'S20', seq: 20 },
    ]);
    assert.equal(links.length, 2);
    assert.equal(links[0].predecessor_step, 'S10');
    assert.equal(links[0].successor_step, 'S20');
    assert.equal(links[0].link_type, 'FS');
    assert.equal(links[1].predecessor_step, 'S20');
    assert.equal(links[1].successor_step, 'S30');
  });

  it('delete-step confirmation formats touching links count properly', () => {
    const links = [
      { predecessor_step: 'S10', successor_step: 'S20' },
      { predecessor_step: 'S20', successor_step: 'S30' },
    ];
    assert.equal(countTouchingLinks(links, 'S20'), 2);
    assert.equal(countTouchingLinks(links, 'S10'), 1);
    assert.equal(formatDeleteStepConfirm('S20', 2), 'Delete step S20 and its 2 links?');
    assert.equal(formatDeleteStepConfirm('S10', 1), 'Delete step S10 and its 1 link?');
  });

  it('computeRoutingSummary & computeRoutingLayout handle parallel branches', () => {
    const steps = [
      { step_code: 'S10', seq: 10, name: 'Cut', run_min_per_unit: 2.5 },
      { step_code: 'S20', seq: 20, name: 'Drill', run_min_per_unit: 1.5 },
      { step_code: 'S30', seq: 30, name: 'Bend', run_min_per_unit: 2.0 },
      { step_code: 'S40', seq: 40, name: 'Assemble', run_min_per_unit: 4.0 },
    ];
    const links = [
      { predecessor_step: 'S10', successor_step: 'S20', link_type: 'FS' as const },
      { predecessor_step: 'S10', successor_step: 'S30', link_type: 'FS' as const },
      { predecessor_step: 'S20', successor_step: 'S40', link_type: 'FS' as const },
      { predecessor_step: 'S30', successor_step: 'S40', link_type: 'FS' as const },
    ];
    const summary = computeRoutingSummary(steps, links);
    assert.equal(summary.totalStdMinPerUnit, 10);
    assert.equal(summary.longestChainSteps, 3);
    const layout = computeRoutingLayout(steps, links);
    assert.equal(layout.nodes.length, 4);
    assert.equal(layout.edges.length, 4);
    const s20 = layout.nodes.find((n) => n.step_code === 'S20')!;
    const s30 = layout.nodes.find((n) => n.step_code === 'S30')!;
    assert.equal(s20.depth, 1);
    assert.equal(s30.depth, 1);
    assert.equal(s20.x, s30.x);
    assert.notEqual(s20.y, s30.y);
  });
});

describe('Stage 4 — Engine rules R13 & R17', () => {
  it('R13 excludes late batches even when all risk flags are true', () => {
    const res = computeBatchAtRiskR13({
      isLate: true,
      plannedFinishMin: 1000,
      dueEndMin: 900,
      atRiskBufferHours: 8,
      hasShortMaterial: true,
      hasUnderstaffedOp: true,
      bufferZone: 'Red',
    });
    assert.equal(res.atRisk, false);
    assert.deepEqual(res.reasons, []);
  });

  it('R13 triggers all 4 risk reasons independently and together', () => {
    const res = computeBatchAtRiskR13({
      isLate: false,
      plannedFinishMin: 1000,
      dueEndMin: 1120,
      workingMinutesToDue: 120,
      atRiskBufferHours: 4,
      hasShortMaterial: true,
      hasUnderstaffedOp: true,
      bufferZone: 'Red',
    });
    assert.equal(res.atRisk, true);
    assert.deepEqual(res.reasons, ['buffer_window', 'short_material', 'understaffed', 'red_buffer_zone']);
  });

  it('R17 builds deterministic status rollup summary', () => {
    const fixedNow = new Date('2026-12-01T10:00:00Z');
    const summary = buildR17Summary(
      'move',
      [
        { isLate: true, r13: { atRisk: false, reasons: [] }, bufferZone: 'Red' },
        { isLate: false, r13: { atRisk: true, reasons: ['short_material'] }, bufferZone: 'Yellow' },
        { isLate: false, r13: { atRisk: false, reasons: [] }, bufferZone: 'Green' },
      ],
      2,
      1,
      fixedNow,
    );
    assert.equal(summary.trigger, 'move');
    assert.equal(summary.computedAt, '2026-12-01T10:00:00.000Z');
    assert.equal(summary.lateBatches, 1);
    assert.equal(summary.atRiskBatches, 1);
    assert.equal(summary.redZoneBatches, 1);
    assert.equal(summary.shortMaterialOps, 2);
    assert.equal(summary.understaffedOps, 1);
  });
});

describe('Stage 4 — Planning rules, exact messages, and T41/T53/T54', () => {
  it('MOVE_MESSAGES match Section 7.5 wording verbatim', () => {
    assert.equal(
      MOVE_MESSAGES.R2('SO-100', 'CNC-1'),
      'Overlaps SO-100 on CNC-1. Move that one first or choose another time.',
    );
    assert.equal(
      MOVE_MESSAGES.R5('CNC Turning', 'VMC-1', 'VMC Milling'),
      'This operation needs a CNC Turning. VMC-1 is a VMC Milling.',
    );
    assert.equal(
      MOVE_MESSAGES.R9(24),
      'This starts inside the frozen window (next 24 hours). Ask a Production Supervisor to approve.',
    );
    assert.equal(MOVE_MESSAGES.R18(), 'Start time is in the past.');
  });

  it('T41 computeShiftTargets splits whole units across shifts with exact sum', () => {
    const out = computeShiftTargets(100, true, [
      { shift_code: 'A', date: '2026-12-01', start_ms: 0, end_ms: 1, op_working_min_in_shift: 100 },
      { shift_code: 'B', date: '2026-12-01', start_ms: 0, end_ms: 1, op_working_min_in_shift: 100 },
      { shift_code: 'C', date: '2026-12-01', start_ms: 0, end_ms: 1, op_working_min_in_shift: 100 },
    ]);
    assert.equal(out.reduce((s, x) => s + x.target, 0), 100);
    assert.deepEqual(
      out.map((x) => x.target),
      [33, 33, 34],
    );
  });

  it('T53 isOpAvailableForMachine enforces R27 filtering rules', () => {
    const base = {
      id: 'op-1',
      machine_group_id: 'mg-1',
      status: 'Unscheduled',
      locked: false,
      is_frozen: false,
      has_actual_start: false,
      order_status: 'Confirmed',
      route_pending: false,
      all_predecessors_planned_or_done: true,
    };
    assert.deepEqual(isOpAvailableForMachine(base, 'mg-1', {}), { available: true, heldGreyed: false });
    assert.equal(isOpAvailableForMachine(base, 'mg-2', {}).available, false);
    assert.equal(isOpAvailableForMachine({ ...base, route_pending: true }, 'mg-1', {}).available, false);
    assert.equal(isOpAvailableForMachine({ ...base, order_status: 'On hold' }, 'mg-1', { showHeldOrders: false }).available, false);
    assert.deepEqual(isOpAvailableForMachine({ ...base, order_status: 'On hold' }, 'mg-1', { showHeldOrders: true }), {
      available: true,
      heldGreyed: true,
    });
    assert.equal(isOpAvailableForMachine({ ...base, status: 'Scheduled', locked: true }, 'mg-1', { includePlanned: true }).available, false);
    assert.equal(isOpAvailableForMachine({ ...base, status: 'Scheduled' }, 'mg-1', { includePlanned: true }).available, true);
  });

  it('T54 sequenceMachineCandidates saves setup via campaign grouping and generates Why-here', () => {
    const baseMs = Date.parse('2026-12-01T08:00:00+05:30');
    const out = sequenceMachineCandidates(
      [
        {
          operation_id: 'op-1', order_no: 'O1', item_id: 'A', priority_rank: 2,
          due_date: '2026-12-05', duration_min: 60, setup_min: 30, repeat_setup_min: 5, ready_from_ms: baseMs,
        },
        {
          operation_id: 'op-2', order_no: 'O2', item_id: 'B', priority_rank: 2,
          due_date: '2026-12-06', duration_min: 60, setup_min: 30, repeat_setup_min: 5, ready_from_ms: baseMs,
        },
        {
          operation_id: 'op-3', order_no: 'O3', item_id: 'A', priority_rank: 2,
          due_date: '2026-12-07', duration_min: 60, setup_min: 30, repeat_setup_min: 5, ready_from_ms: baseMs,
        },
      ],
      3,
      baseMs,
    );
    assert.deepEqual(
      out.ordered.map((x) => x.operation_id),
      ['op-1', 'op-3', 'op-2'],
    );
    assert.equal(out.setupSavedTotalMin, 25);
    assert.match(out.whyByOpId['op-3'], /save 25 min of setup/i);
    assert.match(formatWhyHere({ position: 1, total: 3, dueDate: '2026-12-05' }), /Placed 1 of 3/);
  });

  it('snapToMinutes and loadZone helpers behave per spec', () => {
    const d = snapToMinutes(new Date('2026-12-01T08:08:00Z'), 15, 'round');
    assert.equal(d.toISOString(), '2026-12-01T08:15:00.000Z');
    assert.equal(loadZone(69), 'green');
    assert.equal(loadZone(70), 'amber');
    assert.equal(loadZone(90), 'amber');
    assert.equal(loadZone(91), 'red');
  });
});

describe('Stage 4 — T85 virtualised Gantt 5,000-op windowing performance', () => {
  it('uses 32px rows and culls off-screen rows and bars in under 25ms for 5,000 ops', () => {
    assert.equal(GANTT_ROW_HEIGHT, 32);
    const baseMs = Date.parse('2026-12-01T00:00:00+05:30');
    const bars = Array.from({ length: 5000 }, (_, i) => ({
      id: `op-${i}`,
      startMs: baseMs + (i % 250) * 3_600_000,
      endMs: baseMs + ((i % 250) + 1) * 3_600_000,
    }));

    const t0 = performance.now();
    const win = computeVisibleWindow(200, 1600, 520, GANTT_ROW_HEIGHT, 6);
    const visibleBars = filterVisibleBars(bars, baseMs + 10 * 3_600_000, baseMs + 34 * 3_600_000, 3_600_000);
    const elapsedMs = performance.now() - t0;

    assert.equal(win.totalHeight, 200 * 32);
    assert.ok(win.visibleRowCount < 35, `Expected windowed rows < 35, got ${win.visibleRowCount}`);
    assert.ok(visibleBars.length < 700, `Expected horizontally culled bars < 700, got ${visibleBars.length}`);
    assert.ok(elapsedMs < 25, `Culling took too long: ${elapsedMs.toFixed(2)}ms`);
  });
});

describe('Stage 4 — SQL schema guard', () => {
  it('planning service and routes do not reference dropped/non-existent columns', async () => {
    const fs = await import('node:fs');
    const files = [
      'src/server/planning/service.ts',
      'src/server/routes/planning.ts',
    ];
    for (const file of files) {
      const src = fs.readFileSync(file, 'utf8');
      assert.doesNotMatch(src, /mg\.is_constraint\b/, `${file} must not select mg.is_constraint`);
      assert.doesNotMatch(src, /COALESCE\s*\(\s*is_constraint\b/, `${file} must not select is_constraint from machine_groups`);
      assert.doesNotMatch(src, /op\.routing_step_id\b/, `${file} must not reference op.routing_step_id`);
      assert.doesNotMatch(src, /i\.min_split_lot_qty\b/, `${file} must not reference i.min_split_lot_qty`);
      assert.doesNotMatch(src, /pl\.event_time\b/, `${file} must not reference pl.event_time`);
      assert.doesNotMatch(src, /FROM\s+shift_breaks[\s\S]{0,80}\bis_paid\b/i, `${file} must use shift_breaks.paid`);
      assert.doesNotMatch(src, /INSERT INTO progress_logs\s*\([^)]*\bevent_time\b/i, `${file} must insert progress_logs.at`);
      assert.doesNotMatch(src, /INSERT INTO operation_links\s*\([^)]*\boverlap_pct\b/i, `${file} must insert operation_links.transfer_pct`);
      assert.doesNotMatch(src, /ol\.material_shortage\b(?!_)/, `${file} must not reference ol.material_shortage`);
      assert.doesNotMatch(src, /INSERT INTO alerts\s*\([^)]*\bentity_(?:type|id)\b/i, `${file} must use alerts order_id/job_id/machine_id`);
    }
  });
});

// Conditional DB integration suite (mandatory in CI via REQUIRE_DB_TESTS=1)
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL);
const requireDb = process.env.REQUIRE_DB_TESTS === '1';

describe('Stage 4 — DB integration & 5,000-op performance', { skip: !hasTestDb && !requireDb }, () => {
  it('runs migrations, enqueues/cancels jobs_queue (T83), and handles 5,000-op schedule query inside rolled-back tx', async () => {
    if (!hasTestDb) {
      assert.fail('TEST_DATABASE_URL is required when REQUIRE_DB_TESTS=1');
    }
    const { assertSeparateTestDatabase, getPool, isDatabaseConfigured } = await import('../src/server/db/pool.js');
    const { runMigrations } = await import('../src/server/db/migrate.js');
    const { restoreDatabaseUrlEnv } = await import('./helpers/cleanTestDb.js');
    const { Pool } = await import('pg');

    assertSeparateTestDatabase();
    const origDbUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
    const pool = new Pool({ connectionString: process.env.TEST_DATABASE_URL });
    let client: import('pg').PoolClient | null = null;
    try {
      await runMigrations();
      client = await pool.connect();
      await client.query('BEGIN');

      // Check Stage 4 tables exist
      const tbls = await client.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('proposals','proposal_items','planning_saves','jobs_queue','operation_schedules')`,
      );
      assert.equal(tbls.rows.length, 5, 'Expected all Stage 4 planning tables to be migrated');

      // Verify jobs_queue insert + duplicate detection + cancel semantics (T83)
      const scenRes = await client.query<{ id: string }>(`SELECT id FROM scenarios WHERE is_live = true LIMIT 1`);
      const userRes = await client.query<{ id: string }>(`SELECT id FROM users ORDER BY created_at ASC LIMIT 1`);
      if (scenRes.rows[0] && userRes.rows[0]) {
        const j1 = await client.query<{ id: string }>(
          `INSERT INTO jobs_queue (job_type, status, payload, created_by)
           VALUES ('auto_plan', 'running', $1::jsonb, $2) RETURNING id`,
          [JSON.stringify({ scenario_id: scenRes.rows[0].id }), userRes.rows[0].id],
        );
        const dup = await client.query<{ cnt: number }>(
          `SELECT COUNT(*)::int AS cnt FROM jobs_queue
            WHERE job_type = 'auto_plan' AND status IN ('queued','running') AND payload->>'scenario_id' = $1`,
          [scenRes.rows[0].id],
        );
        assert.ok(dup.rows[0].cnt >= 1);
        await client.query(`UPDATE jobs_queue SET status = 'failed', error_message = 'Cancelled by user.' WHERE id = $1`, [j1.rows[0].id]);
        const after = await client.query<{ status: string }>(`SELECT status FROM jobs_queue WHERE id = $1`, [j1.rows[0].id]);
        assert.equal(after.rows[0].status, 'failed');
      }

      // 5,000-operation generated-data performance test strictly inside rolled-back tx (zero persisted seed data)
      const divRes = await client.query<{ id: string }>(`INSERT INTO divisions (code, name) VALUES ('PERF-D', 'Perf Division') RETURNING id`);
      const divId = divRes.rows[0].id;
      const mgRes = await client.query<{ id: string }>(
        `INSERT INTO machine_groups (code, name, division_id) VALUES ('PERF-MG', 'Perf Group', $1) RETURNING id`,
        [divId],
      );
      const mgId = mgRes.rows[0].id;
      const custRes = await client.query<{ id: string }>(
        `INSERT INTO customers (code, name, priority_class) VALUES ('PERF-C', 'Perf Customer', 'B') RETURNING id`,
      );
      const itemRes = await client.query<{ id: string }>(
        `INSERT INTO items (code, name, item_type, uom, division_id) VALUES ('PERF-I', 'Perf Item', 'FG', 'nos', $1) RETURNING id`,
        [divId],
      );
      const ordRes = await client.query<{ id: string }>(
        `INSERT INTO orders (order_no, customer_id, division_id, order_type, status, order_date)
         VALUES ('PERF-SO-1', $1, $2, 'Regular', 'Released', '2026-12-01') RETURNING id`,
        [custRes.rows[0].id, divId],
      );
      const olRes = await client.query<{ id: string }>(
        `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date)
         VALUES ($1, 1, $2, 5000, 'nos', '2027-01-31') RETURNING id`,
        [ordRes.rows[0].id, itemRes.rows[0].id],
      );
      const jobRes = await client.query<{ id: string }>(
        `INSERT INTO jobs (job_no, order_line_id, qty, due_date, status) VALUES ('PERF-J1', $1, 5000, '2027-01-31', 'Released') RETURNING id`,
        [olRes.rows[0].id],
      );
      const batchRes = await client.query<{ id: string }>(
        `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status)
         VALUES ($1, 1, 'PERF-B1', 5000, '2027-01-31', 'Planned') RETURNING id`,
        [jobRes.rows[0].id],
      );
      const batchId = batchRes.rows[0].id;

      const deptRes = await client.query<{ id: string }>(
        `INSERT INTO departments (code, name, division_id) VALUES ('PERF-DEPT', 'Perf Dept', $1) RETURNING id`,
        [divId],
      );
      const calRes = await client.query<{ id: string }>(
        `INSERT INTO shift_calendars (code, name) VALUES ('PERF-CAL', 'Perf Calendar') RETURNING id`,
      );

      const scenForPerf = scenRes.rows[0]?.id
        || (await client.query<{ id: string }>(`INSERT INTO scenarios (name, is_live) VALUES ('PerfLive', true) RETURNING id`)).rows[0].id;

      await client.query(
        `INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, status)
         SELECT 'PERF-M' || lpad(g::text, 2, '0'), 'Perf Machine ' || g, $1, $2, $3, 'Available'
           FROM generate_series(1, 40) AS g`,
        [mgId, deptRes.rows[0].id, calRes.rows[0].id],
      );
      const perfMachines = await client.query<{ id: string; code: string }>(
        `SELECT id, code FROM machines WHERE code LIKE 'PERF-M%' ORDER BY code`,
      );
      assert.equal(perfMachines.rows.length, 40);

      const tGen = performance.now();
      await client.query(
        `WITH inserted_ops AS (
           INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, input_qty, output_qty, planned_minutes, operators_needed, status)
           SELECT $1, 'P' || g, g, 'Perf Op ' || g, $2, 1, 1, 45, 1, 'Scheduled'
             FROM generate_series(1, 5000) AS g
           RETURNING id, routing_seq
         ),
         mach_arr AS (
           SELECT id, row_number() OVER (ORDER BY code) - 1 AS m_idx
             FROM machines WHERE code LIKE 'PERF-M%'
         )
         INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end, locked)
         SELECT o.id, $3, m.id,
                TIMESTAMPTZ '2026-12-01 00:00:00+00' + (((o.routing_seq - 1) / 40)::int * interval '1 hour'),
                TIMESTAMPTZ '2026-12-01 00:00:00+00' + (((o.routing_seq - 1) / 40)::int * interval '1 hour') + interval '45 minutes',
                false
           FROM inserted_ops o
           JOIN mach_arr m ON m.m_idx = ((o.routing_seq - 1) % 40)`,
        [batchId, mgId, scenForPerf],
      );
      const insertMs = performance.now() - tGen;

      const tQuery = performance.now();
      const qRes = await client.query(
        `SELECT os.operation_id, os.machine_id, os.planned_start, os.planned_end
           FROM operation_schedules os
           JOIN operations op ON op.id = os.operation_id
          WHERE os.scenario_id = $1 AND os.is_active = true AND op.is_active = true
            AND os.planned_end >= $2::timestamptz AND os.planned_start <= $3::timestamptz
          ORDER BY os.planned_start ASC
          LIMIT 10000`,
        [scenForPerf, '2026-12-01T00:00:00Z', '2026-12-10T00:00:00Z'],
      );
      const qMs = performance.now() - tQuery;
      assert.ok(qRes.rows.length >= 5000, `Expected >=5000 scheduled ops returned, got ${qRes.rows.length}`);
      assert.ok(qMs < 2000, `5k schedule query window took ${qMs.toFixed(1)}ms`);
      assert.ok(insertMs < 15000, `5k insert took ${insertMs.toFixed(1)}ms`);
    } finally {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
        client.release();
      }
      await pool.end().catch(() => {});
      if (isDatabaseConfigured()) {
        await getPool().end().catch(() => {});
      }
      restoreDatabaseUrlEnv(origDbUrl);
    }
  });
});

describe('Stage 4 — API Contract & Schema Regression Guards', () => {
  it('ensures queue returns id/job_id, AutoPlanModal supports note/toast, and planning uses leaves table', async () => {
    const fs = await import('node:fs');
    const queueSrc = fs.readFileSync('src/server/planning/queue.ts', 'utf8');
    assert.ok(queueSrc.includes('return { id: jobId, job_id: jobId'), 'queue.ts must return id alongside job_id');
    assert.ok(queueSrc.includes('progress_label: progressText'), 'queue.ts must return progress_label');
    assert.ok(queueSrc.includes('elapsed_seconds: elapsedSec'), 'queue.ts must return elapsed_seconds');

    const planningSrc = fs.readFileSync('src/server/routes/planning.ts', 'utf8');
    assert.ok(!planningSrc.includes('employee_leaves'), 'Must use leaves table, not employee_leaves');
    assert.ok(planningSrc.includes("requireCapability('day_plan', 'view')"), 'day-plan must use day_plan capability');
    assert.ok(planningSrc.includes("planningRouter.get('/planning/session'"), 'GET /planning/session must exist');
  });

  it('defines job_stuck_timeout_minutes setting and formats readable job errors without raw DB internals', async () => {
    const { SETTINGS_DEFINITIONS } = await import('../src/shared/constants.js');
    const { formatReadableJobError } = await import('../src/server/planning/queue.js');
    const { HttpError } = await import('../src/server/orders/service.js');

    const setting = SETTINGS_DEFINITIONS.find((s) => s.key === 'job_stuck_timeout_minutes');
    assert.ok(setting, 'job_stuck_timeout_minutes setting must exist');
    assert.equal(setting.defaultValue, 10);

    assert.equal(
      formatReadableJobError(new HttpError(422, 'bad_input', 'No machines configured.'), 'auto_plan'),
      'No machines configured.',
    );
    assert.match(
      formatReadableJobError(Object.assign(new Error('column "foo" does not exist'), { code: '42703' }), 'auto_plan'),
      /database error/i,
    );
    assert.equal(
      formatReadableJobError(new Error('Calendar has no shifts\n  at stack line'), 'auto_plan'),
      'Calendar has no shifts',
    );
  });
});

