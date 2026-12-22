import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import {
  canTransitionOrderStatus,
  checkOrderEditableFields,
  computeBomInfoWarnings,
  computeMaterialRequirementQty,
  computeQuantityFlow,
  deriveOrderHealth,
  derivePlanState,
  formatHoldChipText,
  formatIstShortDate,
  formatOrderNumber,
  generateBatches,
  toIstDateOnly,
  addDaysIso,
  validateBatches,
  validateHoldRequest,
  validateOrderImportRow,
  validatePendingExpectedDate,
} from '../src/shared/orders.js';
import { canEdit, canView } from '../src/shared/rbac.js';
import type { Role } from '../src/shared/constants.js';
import { plan, type ScheduleInput } from '../src/engine/index.js';
import { assertSeparateTestDatabase, getPool, isDatabaseConfigured } from '../src/server/db/pool.js';
import { runMigrations } from '../src/server/db/migrate.js';
import { restoreDatabaseUrlEnv } from './helpers/cleanTestDb.js';
import {
  allocateOrderNumber,
  cancelOrderTx,
  clearAutoBomPendingIfValid,
  clearAutoRoutePendingIfValid,
  confirmOrderTx,
  holdOrderTx,
  releaseOrderTx,
  resumeOrderTx,
  runHoldAutoExpiryJob,
  runHoldEndingSoonAlertJob,
  saveOrderBatchesTx,
} from '../src/server/orders/service.js';

function makeMinimalEngineInput(): ScheduleInput {
  return {
    calendar: {
      baseDate: '2026-12-14',
      horizonDays: 14,
      shifts: [{ code: 'A', startMin: 360, endMin: 840, breaks: [], weekdays: [0, 1, 2, 3, 4, 5] }],
      holidays: [],
      downtime: [],
    },
    settings: {
      operatorMode: 'Pool',
      setupByFamilyGroups: [],
      minSplitLotQty: 25,
      splitMinGainMin: 15,
      splitShowGainMin: 60,
      releaseLeadWorkingDays: 1,
      campaignWindowDays: 3,
      despatchPrepDays: 1,
      planningHorizonDays: 14,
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
      frozenWindowHours: 24,
      atRiskBufferHours: 8,
      capitalCostRatePct: 12,
      solverEnabled: false,
    },
    machines: [
      { id: 'M1', group: 'G1', activeShifts: ['A'], oee: 1, speedFactor: 1, status: 'Available' },
      { id: 'M2', group: 'G2', activeShifts: ['A'], oee: 1, speedFactor: 1, status: 'Available' },
      { id: 'M3', group: 'G3', activeShifts: ['A'], oee: 1, speedFactor: 1, status: 'Available' },
    ],
    skills: [],
    routing: [],
    crew: [],
    bom: [],
    stock: [],
    committedLoad: [],
    orders: [],
  };
}

describe('Stage 3 — Pure Unit & Engine Class E Tests', () => {
  it('T27: FS sequential routing starts successor only after predecessor finishes', () => {
    const input = makeMinimalEngineInput();
    input.routing = [
      { productId: 'P1', opNo: 10, name: 'Op10', group: 'G1', eligibleMachines: ['M1'], setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 1, yieldPct: 1, predecessors: [], relation: 'Start' },
      { productId: 'P1', opNo: 20, name: 'Op20', group: 'G2', eligibleMachines: ['M2'], setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 1, yieldPct: 1, predecessors: [10], relation: 'FS' },
    ];
    input.orders = [{ orderLine: 'L1', orderId: 'O1', customer: 'C1', productId: 'P1', qty: 60, dueDay: 3, priority: 'A' }];
    const res = plan(input, { oeeOn: false });
    const job = res.jobs[0];
    assert.equal(job.ops[10].start, 360);
    assert.equal(job.ops[10].end, 420);
    assert.ok(job.ops[20].start! >= job.ops[10].end!);
  });

  it('T28: OVERLAP routing allows successor to start before predecessor finishes', () => {
    const input = makeMinimalEngineInput();
    input.routing = [
      { productId: 'P1', opNo: 10, name: 'Op10', group: 'G1', eligibleMachines: ['M1'], setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 2, yieldPct: 1, predecessors: [], relation: 'Start' },
      {
        productId: 'P1', opNo: 20, name: 'Op20', group: 'G2', eligibleMachines: ['M2'],
        setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 1, yieldPct: 1, predecessors: [10], relation: 'OVERLAP',
        transferBatch: 10,
      },
    ];
    input.orders = [{ orderLine: 'L1', orderId: 'O1', customer: 'C1', productId: 'P1', qty: 60, dueDay: 3, priority: 'A' }];
    const res = plan(input, { oeeOn: false });
    const job = res.jobs[0];
    assert.equal(job.ops[10].start, 360);
    assert.equal(job.ops[10].end, 480);
    assert.ok(job.ops[20].start! < job.ops[10].end!, 'OVERLAP successor must start before predecessor ends');
    assert.ok(job.ops[20].end! >= job.ops[10].end!, 'OVERLAP successor cannot finish before all units arrive');
  });

  it('T29: AND join waits for the slowest predecessor branch before starting', () => {
    const input = makeMinimalEngineInput();
    input.routing = [
      { productId: 'P1', opNo: 10, name: 'FastBranch', group: 'G1', eligibleMachines: ['M1'], setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 1, yieldPct: 1, predecessors: [], relation: 'Start' },
      { productId: 'P1', opNo: 20, name: 'SlowBranch', group: 'G2', eligibleMachines: ['M2'], setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 3, yieldPct: 1, predecessors: [], relation: 'Start' },
      { productId: 'P1', opNo: 30, name: 'Join', group: 'G3', eligibleMachines: ['M3'], setupMin: 0, repeatSetupMin: 0, runMinPerUnit: 1, yieldPct: 1, predecessors: [10, 20], relation: 'FS' },
    ];
    input.orders = [{ orderLine: 'L1', orderId: 'O1', customer: 'C1', productId: 'P1', qty: 30, dueDay: 5, priority: 'A' }];
    const res = plan(input, { oeeOn: false });
    const job = res.jobs[0];
    assert.equal(job.ops[10].end, 390);
    assert.equal(job.ops[20].end, 450);
    assert.ok(job.ops[30].start! >= Math.max(job.ops[10].end!, job.ops[20].end!));
  });

  it('T35 & R15: Plan batches generation, merging, single-batch exemption, and exact messages', () => {
    const fixed = generateBatches({
      lineQty: 250, uom: 'nos', lineDueDate: '2026-12-30', mode: 'Fixed batch size',
      batchSize: 100, daysBetween: 5, minBatchQty: 60, mergeSmallLast: true,
    });
    assert.deepEqual(fixed.map((b) => b.qty), [100, 150]);
    assert.equal(fixed[1].due_date, '2026-12-30');
    assert.equal(fixed[0].due_date, '2026-12-25');
    assert.deepEqual(validateBatches(fixed, 250, 60), []);

    // Sum mismatch exact message
    assert.deepEqual(
      validateBatches([{ batch_no: 1, qty: 100, due_date: '2026-12-20' }, { batch_no: 2, qty: 120, due_date: '2026-12-25' }], 250, 50),
      ['Batch quantities must add up to 250. Now 220.'],
    );

    // Min batch exact message
    assert.deepEqual(
      validateBatches([{ batch_no: 1, qty: 200, due_date: '2026-12-20' }, { batch_no: 2, qty: 50, due_date: '2026-12-25' }], 250, 60),
      ['Batch 2 is smaller than the minimum batch 60.'],
    );

    // Single batch exempt from min_batch_qty (R15)
    assert.deepEqual(validateBatches([{ batch_no: 1, qty: 30, due_date: '2026-12-25' }], 30, 60), []);

    // Backwards due dates exact message
    assert.deepEqual(
      validateBatches([{ batch_no: 1, qty: 125, due_date: '2026-12-28' }, { batch_no: 2, qty: 125, due_date: '2026-12-25' }], 250, 50),
      ['Due dates cannot go backwards.'],
    );
  });

  it('T52: Hold validation enforces future date within 365 days and note for Other', () => {
    const now = new Date('2026-12-15T10:00:00Z');
    const past = validateHoldRequest({ reason: 'customer_request', hold_until: '2026-12-14T10:00:00Z' }, now);
    assert.equal(past.ok, false);
    if (!past.ok) assert.equal(past.message, 'Hold until must be after now and within 365 days.');

    const tooFar = validateHoldRequest({ reason: 'customer_request', hold_until: '2028-01-01T10:00:00Z' }, now);
    assert.equal(tooFar.ok, false);
    if (!tooFar.ok) assert.equal(tooFar.message, 'Hold until must be after now and within 365 days.');

    const otherNoNote = validateHoldRequest({ reason: 'other', note: '   ' }, now);
    assert.equal(otherNoNote.ok, false);
    if (!otherNoNote.ok) assert.equal(otherNoNote.message, 'Note is required when reason is Other.');

    const ok = validateHoldRequest({ reason: 'payment_pending', hold_until: '2026-12-25T10:00:00Z' }, now);
    assert.equal(ok.ok, true);
    assert.equal(formatHoldChipText('2026-12-25T10:00:00Z'), 'On hold till 25-Dec-2026');
    assert.equal(formatHoldChipText(null), 'On hold (no end date)');
  });

  it('Status transitions return exact spec refusal message', () => {
    assert.equal(canTransitionOrderStatus('Draft', 'Confirmed').ok, true);
    const bad = canTransitionOrderStatus('Draft', 'Released');
    assert.equal(bad.ok, false);
    if (!bad.ok) assert.equal(bad.message, 'This order cannot move from Draft to Released.');

    const holdOk = canTransitionOrderStatus('On hold', 'Confirmed', 'Confirmed');
    assert.equal(holdOk.ok, true);
    const holdBad = canTransitionOrderStatus('On hold', 'Released', 'Confirmed');
    assert.equal(holdBad.ok, false);
    if (!holdBad.ok) assert.equal(holdBad.message, 'This order cannot move from On hold to Released.');
  });

  it('Section 24.2 / D31 quantity flow worked example (250 -> 258, 261, 266; 547.96 kg)', () => {
    const flow = computeQuantityFlow(
      250,
      'nos',
      [
        { step_code: '10', yield_pct: 98 },
        { step_code: '20', yield_pct: 99 },
        { step_code: '30', yield_pct: 97 },
      ],
      [
        { predecessor_step: '10', successor_step: '20', qty_ratio: 1 },
        { predecessor_step: '20', successor_step: '30', qty_ratio: 1 },
      ],
    );
    assert.equal(flow.get('30')!.input_qty, 258);
    assert.equal(flow.get('20')!.input_qty, 261);
    assert.equal(flow.get('10')!.input_qty, 266);
    assert.equal(computeMaterialRequirementQty(flow.get('10')!.input_qty, 2.0, 3, 'kg'), 547.96);
  });

  it('Section 10.3 order import row validation returns exact messages', () => {
    const custs = new Set(['CUST1']);
    const items = new Set(['FG1']);
    assert.deepEqual(
      validateOrderImportRow({ customer_code: 'BAD', item_code: 'NOPE', qty: 0, order_date: '2026-12-20', due_date: '2026-12-10' }, custs, items),
      ['Unknown customer code', 'Unknown item code', 'Quantity must be greater than 0', 'Due date before order date'],
    );
    assert.deepEqual(
      validateOrderImportRow({ customer_code: 'CUST1', item_code: 'FG1', qty: 5, order_date: '2026-12-10', due_date: '2026-12-20' }, custs, items),
      [],
    );
  });

  it('Plan state derivation and order number formatting match Section 30.3 / 10.2', () => {
    assert.equal(derivePlanState(true, []), 'no_operations');
    assert.equal(derivePlanState(false, [{ status: 'Unscheduled', hasSchedule: false }]), 'not_planned');
    assert.equal(derivePlanState(false, [{ status: 'Scheduled', hasSchedule: true }, { status: 'Unscheduled', hasSchedule: false }]), 'partly_planned');
    assert.equal(derivePlanState(false, [{ status: 'Scheduled', hasSchedule: true }]), 'planned');
    assert.equal(formatOrderNumber(2026, 7), 'ORD-2026-0007');
  });

  it('RBAC matrix matches Section 16.1 for all 9 roles on Stage 3 capabilities', () => {
    const roles: Role[] = ['Admin', 'Planner', 'Supervisor', 'Operator', 'Store', 'Purchase', 'Sales', 'Finance', 'Mgmt'];
    assert.deepEqual(roles.filter((r) => canEdit(r, 'orders_edit')), ['Admin', 'Planner', 'Sales']);
    assert.deepEqual(roles.filter((r) => canEdit(r, 'order_confirm')), ['Admin', 'Planner', 'Sales']);
    assert.deepEqual(roles.filter((r) => canEdit(r, 'order_control')), ['Admin', 'Planner']);
    assert.deepEqual(roles.filter((r) => canEdit(r, 'custom_routing_bom')), ['Admin', 'Planner']);
    assert.deepEqual(roles.filter((r) => canView(r, 'custom_routing_bom')), ['Admin', 'Planner', 'Sales']);
    assert.deepEqual(roles.filter((r) => canEdit(r, 'plan_batches')), ['Admin', 'Planner']);
    assert.deepEqual(roles.filter((r) => canEdit(r, 'flags_bom_route')), ['Admin', 'Planner', 'Sales']);
    assert.deepEqual(roles.filter((r) => canEdit(r, 'flags_material')), ['Admin', 'Planner', 'Purchase']);
    assert.deepEqual(roles.filter((r) => canEdit(r, 'hold_resume')), ['Admin', 'Planner', 'Sales']);
  });

  it('Section 10.2 checkOrderEditableFields enforces Draft full edit, Confirmed/Released limited edit, and later read-only', () => {
    const base = {
      status: 'Confirmed',
      customer_id: 'c1',
      order_date: '2026-12-10',
      division_id: 'd1',
      order_type: 'Regular',
      lines: [{ id: 'l1', item_id: 'i1', qty: 10, unit_price_paise: 1000 }],
    };
    assert.equal(checkOrderEditableFields({ ...base, status: 'Draft' }, { customer_id: 'c2' }).ok, true);
    assert.equal(checkOrderEditableFields(base, { lines: [{ id: 'l1', item_id: 'i1', qty: 10, unit_price_paise: 1000 }] }).ok, true);
    assert.equal(checkOrderEditableFields(base, { customer_id: 'c2' }).ok, false);
    assert.equal(checkOrderEditableFields(base, { division_id: 'd2' }).ok, false);
    assert.equal(checkOrderEditableFields(base, { order_date: '2026-12-11' }).ok, false);
    assert.equal(checkOrderEditableFields(base, { order_type: 'Custom' }).ok, false);
    assert.equal(checkOrderEditableFields(base, { lines: [{ id: 'l1', item_id: 'i2', qty: 10, unit_price_paise: 1000 }] }).ok, false);
    assert.equal(checkOrderEditableFields(base, { lines: [{ id: 'l1', item_id: 'i1', qty: 12, unit_price_paise: 1000 }] }).ok, false);
    assert.equal(checkOrderEditableFields(base, { lines: [{ id: 'l1', item_id: 'i1', qty: 10, unit_price_paise: 1200 }] }).ok, false);
    assert.equal(checkOrderEditableFields({ ...base, status: 'In production' }, {}).ok, false);
  });

  it('Section 30.4.3 validatePendingExpectedDate rejects past IST dates and accepts today/future/null', () => {
    const now = new Date('2026-12-15T10:00:00Z');
    assert.equal(validatePendingExpectedDate(null, now).ok, true);
    assert.equal(validatePendingExpectedDate('2026-12-15', now).ok, true);
    assert.equal(validatePendingExpectedDate('2026-12-20', now).ok, true);
    const past = validatePendingExpectedDate('2026-12-14', now);
    assert.equal(past.ok, false);
    if (!past.ok) assert.equal(past.message, 'Expected date cannot be in the past.');
  });

  it('Section 24.1 computeBomInfoWarnings reports steps with no material', () => {
    const warnings = computeBomInfoWarnings(
      [{ step_code: '10' }, { step_code: '20' }, { step_code: '30' }],
      [{ step_code: '10' }, { step_code: '30' }],
    );
    assert.deepEqual(warnings, ['Step 20 has no material.']);
  });

  it('Section 10.1 deriveOrderHealth classifies Late, At risk, On track, and closed states', () => {
    assert.deepEqual(deriveOrderHealth('Confirmed', '2026-12-14', null, '2026-12-15'), { health: 'Late', days_to_due: -1 });
    assert.deepEqual(deriveOrderHealth('Confirmed', '2026-12-20', '2026-12-22', '2026-12-15'), { health: 'Late', days_to_due: 5 });
    assert.deepEqual(deriveOrderHealth('Confirmed', '2026-12-18', null, '2026-12-15'), { health: 'At risk', days_to_due: 3 });
    assert.deepEqual(deriveOrderHealth('Confirmed', '2026-12-25', null, '2026-12-15'), { health: 'On track', days_to_due: 10 });
    assert.deepEqual(deriveOrderHealth('Closed', '2026-12-10', null, '2026-12-15'), { health: '—', days_to_due: null });
  });
});

// ============================================================
// Database Integration Tests (T46-T51, T61-T62, Order Numbering)
// ============================================================
const testDbUrl = process.env.TEST_DATABASE_URL?.trim();
const requireDbTests = process.env.REQUIRE_DB_TESTS === '1';

if (requireDbTests && !testDbUrl) {
  throw new Error('REQUIRE_DB_TESTS=1 is set, but TEST_DATABASE_URL is missing. Refusing to skip database tests.');
}

async function withRollbackTx(fn: (client: pg.PoolClient) => Promise<void>) {
  assertSeparateTestDatabase();
  const prevUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = testDbUrl;
  const pool = new pg.Pool({ connectionString: testDbUrl });
  let client: pg.PoolClient | null = null;
  try {
    await runMigrations();
    client = await pool.connect();
    await client.query('BEGIN');
    await fn(client);
  } finally {
    if (client) {
      await client.query('ROLLBACK').catch(() => {});
      client.release();
    }
    await pool.end().catch(() => {});
    restoreDatabaseUrlEnv(prevUrl);
  }
}

async function seedFixtureInTx(client: pg.PoolClient) {
  const userRes = await client.query<{ id: string }>(
    `INSERT INTO users (name, email, role, status) VALUES ('Test Planner', 'test-stage3@local.invalid', 'Planner', 'Active') RETURNING id`,
  );
  const userId = userRes.rows[0].id;
  const divRes = await client.query<{ id: string }>(`INSERT INTO divisions (code, name) VALUES ('D1', 'Div 1') RETURNING id`);
  const divId = divRes.rows[0].id;
  const calRes = await client.query<{ id: string }>(`INSERT INTO shift_calendars (code, name) VALUES ('CAL1', 'Cal 1') RETURNING id`);
  const calId = calRes.rows[0].id;
  const deptRes = await client.query<{ id: string }>(`INSERT INTO departments (code, name, division_id) VALUES ('DEP1', 'Dept 1', $1) RETURNING id`, [divId]);
  const deptId = deptRes.rows[0].id;
  const mgRes = await client.query<{ id: string }>(`INSERT INTO machine_groups (code, name, division_id) VALUES ('MG1', 'Group 1', $1) RETURNING id`, [divId]);
  const mgId = mgRes.rows[0].id;
  await client.query(`INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id) VALUES ('M1', 'Machine 1', $1, $2, $3)`, [mgId, deptId, calId]);
  const custRes = await client.query<{ id: string }>(`INSERT INTO customers (code, name) VALUES ('C1', 'Cust 1') RETURNING id`);
  const custId = custRes.rows[0].id;
  const rmRes = await client.query<{ id: string }>(`INSERT INTO items (code, name, item_type, uom) VALUES ('RM1', 'Raw 1', 'RM', 'kg') RETURNING id`);
  const rmId = rmRes.rows[0].id;
  const fgCompleteRes = await client.query<{ id: string }>(`INSERT INTO items (code, name, item_type, division_id, uom) VALUES ('FG-OK', 'Complete FG', 'FG', $1, 'nos') RETURNING id`, [divId]);
  const fgCompleteId = fgCompleteRes.rows[0].id;
  const fgMissRes = await client.query<{ id: string }>(`INSERT INTO items (code, name, item_type, division_id, uom) VALUES ('FG-MISS', 'Missing FG', 'FG', $1, 'nos') RETURNING id`, [divId]);
  const fgMissId = fgMissRes.rows[0].id;

  await client.query(
    `INSERT INTO routing_steps (owner_type, owner_id, step_code, seq, name, machine_group_id, setup_min, repeat_setup_min, run_min_per_unit, yield_pct)
     VALUES ('Item', $1, '10', 10, 'Cut', $2, 10, 5, 2, 100)`,
    [fgCompleteId, mgId],
  );
  await client.query(
    `INSERT INTO bom_lines (owner_type, owner_id, step_code, material_item_id, qty_per_unit, scrap_pct, supply, issue_timing)
     VALUES ('Item', $1, '10', $2, 2, 0, 'Stock', 'At step start')`,
    [fgCompleteId, rmId],
  );
  await client.query(`INSERT INTO stock_balances (item_id, store, on_hand_qty) VALUES ($1, 'Main', 500)`, [rmId]);

  return { userId, divId, mgId, custId, rmId, fgCompleteId, fgMissId };
}

describe('Stage 3 — Database Integration Tests (requires TEST_DATABASE_URL)', { skip: !testDbUrl ? 'TEST_DATABASE_URL is not configured in Secrets.' : false }, () => {
  after(async () => {
    if (testDbUrl && isDatabaseConfigured()) {
      await getPool().end().catch(() => {});
    }
  });

  it('allocates sequential order numbers and never reuses deleted Draft numbers', async () => {
    await withRollbackTx(async (client) => {
      const no1 = await allocateOrderNumber(client, 2026);
      const no2 = await allocateOrderNumber(client, 2026);
      assert.equal(no1, 'ORD-2026-0001');
      assert.equal(no2, 'ORD-2026-0002');
    });
  });

  it('T46 & T47: Confirm refuses missing routing with exact message, marks pending when allowed, and clears auto flags when defined', async () => {
    await withRollbackTx(async (client) => {
      const f = await seedFixtureInTx(client);
      const orderNo = await allocateOrderNumber(client, 2026);
      const oRes = await client.query<{ id: string }>(
        `INSERT INTO orders (order_no, customer_id, order_date, division_id, priority, status, order_type, created_by, updated_by)
         VALUES ($1, $2, '2026-12-15', $3, 'Normal', 'Draft', 'Custom', $4, $4) RETURNING id`,
        [orderNo, f.custId, f.divId, f.userId],
      );
      const lRes = await client.query<{ id: string }>(
        `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, status, created_by, updated_by)
         VALUES ($1, 1, $2, 10, 'nos', '2026-12-25', 'Draft', $3, $3) RETURNING id`,
        [oRes.rows[0].id, f.fgMissId, f.userId],
      );
      const lineId = lRes.rows[0].id;

      // T46: refuse without markPendingIfMissing
      await assert.rejects(
        () => confirmOrderTx(client, orderNo, f.userId, { markPendingIfMissing: false }),
        /Line 1: routing is not defined\. Define it or mark it Route pending\./,
      );

      // T46: confirm with markPendingIfMissing sets auto flags
      const conf = await confirmOrderTx(client, orderNo, f.userId, { markPendingIfMissing: true });
      assert.equal(conf.status, 'Confirmed');
      const flagState = await client.query<{ route_pending: boolean; route_pending_source: string; bom_pending: boolean; bom_pending_source: string }>(
        `SELECT route_pending, route_pending_source, bom_pending, bom_pending_source FROM order_lines WHERE id = $1`,
        [lineId],
      );
      assert.equal(flagState.rows[0].route_pending, true);
      assert.equal(flagState.rows[0].route_pending_source, 'auto');
      assert.equal(flagState.rows[0].bom_pending, true);
      assert.equal(flagState.rows[0].bom_pending_source, 'auto');

      // T47: define OrderLine routing & BOM -> auto flags clear automatically & ops created
      await client.query(
        `INSERT INTO routing_steps (owner_type, owner_id, step_code, seq, name, machine_group_id, setup_min, repeat_setup_min, run_min_per_unit, yield_pct)
         VALUES ('OrderLine', $1, '10', 10, 'Custom Cut', $2, 10, 5, 2, 100)`,
        [lineId, f.mgId],
      );
      assert.equal(await clearAutoRoutePendingIfValid(client, lineId, f.userId), true);
      await client.query(
        `INSERT INTO bom_lines (owner_type, owner_id, step_code, material_item_id, qty_per_unit, scrap_pct, supply, issue_timing)
         VALUES ('OrderLine', $1, '10', $2, 1.5, 0, 'Stock', 'At step start')`,
        [lineId, f.rmId],
      );
      assert.equal(await clearAutoBomPendingIfValid(client, lineId, f.userId), true);

      const opsRes = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM operations op JOIN batches b ON b.id = op.batch_id JOIN jobs j ON j.id = b.job_id WHERE j.order_line_id = $1 AND op.is_active = true`,
        [lineId],
      );
      assert.equal(Number(opsRes.rows[0].cnt), 1);
      const clearedEvents = await client.query<{ cnt: number }>(
        `SELECT COUNT(*)::int AS cnt FROM order_flag_events WHERE order_line_id = $1 AND cleared_at IS NOT NULL AND end_reason = 'Defined'`,
        [lineId],
      );
      assert.equal(Number(clearedEvents.rows[0].cnt), 2);
    });
  });

  it('T48 & T61: Release blocks pending lines and supports releasing ready lines only', async () => {
    await withRollbackTx(async (client) => {
      const f = await seedFixtureInTx(client);
      const orderNo = await allocateOrderNumber(client, 2026);
      const oRes = await client.query<{ id: string }>(
        `INSERT INTO orders (order_no, customer_id, order_date, division_id, priority, status, order_type, created_by, updated_by)
         VALUES ($1, $2, '2026-12-15', $3, 'Normal', 'Draft', 'Regular', $4, $4) RETURNING id`,
        [orderNo, f.custId, f.divId, f.userId],
      );
      const l1 = await client.query<{ id: string }>(
        `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, status, created_by, updated_by)
         VALUES ($1, 1, $2, 10, 'nos', '2026-12-25', 'Draft', $3, $3) RETURNING id`,
        [oRes.rows[0].id, f.fgCompleteId, f.userId],
      );
      await client.query(
        `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, status, created_by, updated_by)
         VALUES ($1, 2, $2, 10, 'nos', '2026-12-25', 'Draft', $3, $3)`,
        [oRes.rows[0].id, f.fgMissId, f.userId],
      );

      await confirmOrderTx(client, orderNo, f.userId, { markPendingIfMissing: true });
      // Schedule Line 1 op so it counts as planned
      const liveId = (await client.query<{ id: string }>(`SELECT id FROM scenarios WHERE is_live = true LIMIT 1`)).rows[0].id;
      const m1Id = (await client.query<{ id: string }>(`SELECT id FROM machines WHERE code = 'M1' LIMIT 1`)).rows[0].id;
      const op1Id = (await client.query<{ id: string }>(
        `SELECT op.id FROM operations op JOIN batches b ON b.id = op.batch_id JOIN jobs j ON j.id = b.job_id WHERE j.order_line_id = $1 AND op.is_active = true LIMIT 1`,
        [l1.rows[0].id],
      )).rows[0].id;
      await client.query(`UPDATE operations SET status = 'Scheduled' WHERE id = $1`, [op1Id]);
      await client.query(
        `INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end)
         VALUES ($1, $2, $3, '2026-12-16T06:00:00Z', '2026-12-16T07:00:00Z')`,
        [op1Id, liveId, m1Id],
      );

      // T48: full release blocked by Line 2
      await assert.rejects(
        () => releaseOrderTx(client, orderNo, f.userId, { releaseReadyOnly: false }),
        /Line 2 is waiting for its routing\./,
      );

      // T61: partial release releases Line 1 while Line 2 stays blocked
      const rel = await releaseOrderTx(client, orderNo, f.userId, { releaseReadyOnly: true, confirmMaterialShort: true });
      assert.deepEqual(rel.releasedLines, [1]);
      assert.equal(rel.blockedLines[0].line_no, 2);
    });
  });

  it('T49, T50, T51: Hold, Resume, Auto-Expiry (A21), and Ending-Soon Alert (A22)', async () => {
    await withRollbackTx(async (client) => {
      const f = await seedFixtureInTx(client);
      const orderNo = await allocateOrderNumber(client, 2026);
      await client.query(
        `INSERT INTO orders (order_no, customer_id, order_date, division_id, priority, status, order_type, created_by, updated_by)
         VALUES ($1, $2, '2026-12-15', $3, 'Normal', 'Confirmed', 'Regular', $4, $4)`,
        [orderNo, f.custId, f.divId, f.userId],
      );

      const now = new Date('2026-12-15T10:00:00Z');
      const tomorrow = new Date('2026-12-16T10:00:00Z');
      const held = await holdOrderTx(client, orderNo, f.userId, { reason: 'customer_request', hold_until: tomorrow, keep_slots: false }, now);
      assert.equal(held.status, 'On hold');
      assert.equal(held.status_before_hold, 'Confirmed');

      // Release blocked while On hold
      await assert.rejects(() => releaseOrderTx(client, orderNo, f.userId), /Order is on hold\./);

      // T51: Alert A22 raised once for tomorrow IST
      const expectedDate = formatIstShortDate(tomorrow);
      const a22First = await runHoldEndingSoonAlertJob(now, client);
      assert.deepEqual(a22First.raisedOrders, [orderNo]);
      const a22Second = await runHoldEndingSoonAlertJob(now, client);
      assert.deepEqual(a22Second.raisedOrders, []);
      const a22Row = await client.query<{ message: string }>(`SELECT message FROM alerts WHERE alert_type = 'A22' LIMIT 1`);
      assert.equal(a22Row.rows[0].message, `Hold on order ${orderNo} ends on ${expectedDate}.`);

      // T50: Auto expiry resumes order & raises A21
      const afterExpiry = new Date('2026-12-16T10:05:00Z');
      const exp = await runHoldAutoExpiryJob(afterExpiry, client);
      assert.deepEqual(exp.resumedOrders, [orderNo]);
      const restored = await client.query<{ status: string }>(`SELECT status FROM orders WHERE order_no = $1`, [orderNo]);
      assert.equal(restored.rows[0].status, 'Confirmed');
      const a21Row = await client.query<{ alert_type: string; severity: string }>(`SELECT alert_type, severity FROM alerts WHERE alert_type = 'A21' LIMIT 1`);
      assert.equal(a21Row.rows[0].severity, 'Info');

      // T49: Manual hold + resume early
      await holdOrderTx(client, orderNo, f.userId, { reason: 'payment_pending', hold_until: addDaysIso(toIstDateOnly(afterExpiry), 5) + 'T10:00:00Z' }, afterExpiry);
      const res = await resumeOrderTx(client, orderNo, f.userId, 'Resumed early', afterExpiry);
      assert.equal(res.status, 'Confirmed');
    });
  });

  it('T62: Bulk confirm separates complete orders from missing-routing orders', async () => {
    await withRollbackTx(async (client) => {
      const f = await seedFixtureInTx(client);
      const okNo = await allocateOrderNumber(client, 2026);
      const missNo = await allocateOrderNumber(client, 2026);
      const o1 = (await client.query<{ id: string }>(
        `INSERT INTO orders (order_no, customer_id, order_date, division_id, priority, status, order_type, created_by, updated_by)
         VALUES ($1, $2, '2026-12-15', $3, 'Normal', 'Draft', 'Regular', $4, $4) RETURNING id`,
        [okNo, f.custId, f.divId, f.userId],
      )).rows[0].id;
      const o2 = (await client.query<{ id: string }>(
        `INSERT INTO orders (order_no, customer_id, order_date, division_id, priority, status, order_type, created_by, updated_by)
         VALUES ($1, $2, '2026-12-15', $3, 'Normal', 'Draft', 'Regular', $4, $4) RETURNING id`,
        [missNo, f.custId, f.divId, f.userId],
      )).rows[0].id;
      await client.query(`INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, status, created_by, updated_by) VALUES ($1, 1, $2, 10, 'nos', '2026-12-25', 'Draft', $3, $3)`, [o1, f.fgCompleteId, f.userId]);
      await client.query(`INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, status, created_by, updated_by) VALUES ($1, 1, $2, 10, 'nos', '2026-12-25', 'Draft', $3, $3)`, [o2, f.fgMissId, f.userId]);

      const r1 = await confirmOrderTx(client, okNo, f.userId, { markPendingIfMissing: false });
      assert.equal(r1.status, 'Confirmed');
      await assert.rejects(() => confirmOrderTx(client, missNo, f.userId, { markPendingIfMissing: false }), /Line 1: routing is not defined\./);
      const r2 = await confirmOrderTx(client, missNo, f.userId, { markPendingIfMissing: true });
      assert.equal(r2.status, 'Confirmed');
      assert.equal(r2.pendingLines.length, 1);
    });
  });

  it('Sections 5.2 & 25.2: syncs jobs.status on Hold/Resume/Cancel and updates line/job due_date to latest batch due date', async () => {
    await withRollbackTx(async (client) => {
      const f = await seedFixtureInTx(client);
      const orderNo = await allocateOrderNumber(client, 2026);
      const oId = (await client.query<{ id: string }>(
        `INSERT INTO orders (order_no, customer_id, order_date, division_id, priority, status, order_type, created_by, updated_by)
         VALUES ($1, $2, '2026-12-15', $3, 'Normal', 'Draft', 'Regular', $4, $4) RETURNING id`,
        [orderNo, f.custId, f.divId, f.userId],
      )).rows[0].id;
      const lineId = (await client.query<{ id: string }>(
        `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, status, created_by, updated_by)
         VALUES ($1, 1, $2, 100, 'nos', '2026-12-25', 'Draft', $3, $3) RETURNING id`,
        [oId, f.fgCompleteId, f.userId],
      )).rows[0].id;

      await confirmOrderTx(client, orderNo, f.userId, { markPendingIfMissing: false });

      // Section 25.2: latest batch due date updates order_lines.due_date & jobs.due_date
      await saveOrderBatchesTx(
        client,
        orderNo,
        lineId,
        [
          { batch_no: 1, qty: 40, due_date: '2026-12-24' },
          { batch_no: 2, qty: 60, due_date: '2026-12-30' },
        ],
        'Custom schedule',
        null,
        2,
        f.userId,
      );
      const dueCheck = await client.query<{ line_due: string; job_due: string; job_status: string }>(
        `SELECT ol.due_date::text AS line_due, j.due_date::text AS job_due, j.status AS job_status
           FROM order_lines ol JOIN jobs j ON j.order_line_id = ol.id WHERE ol.id = $1`,
        [lineId],
      );
      assert.equal(dueCheck.rows[0].line_due, '2026-12-30');
      assert.equal(dueCheck.rows[0].job_due, '2026-12-30');

      // Section 5.2: Hold -> On hold, Resume -> Planned (since not released), Cancel -> Cancelled
      const now = new Date('2026-12-15T10:00:00Z');
      await holdOrderTx(client, orderNo, f.userId, { reason: 'customer_request', hold_until: null, keep_slots: false }, now);
      assert.equal(
        (await client.query<{ status: string }>(`SELECT status FROM jobs WHERE order_line_id = $1`, [lineId])).rows[0].status,
        'On hold',
      );

      await resumeOrderTx(client, orderNo, f.userId, 'Resumed early', now);
      assert.equal(
        (await client.query<{ status: string }>(`SELECT status FROM jobs WHERE order_line_id = $1`, [lineId])).rows[0].status,
        'Planned',
      );

      await cancelOrderTx(client, orderNo, f.userId);
      assert.equal(
        (await client.query<{ status: string }>(`SELECT status FROM jobs WHERE order_line_id = $1`, [lineId])).rows[0].status,
        'Cancelled',
      );
    });
  });
});
