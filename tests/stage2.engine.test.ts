import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  MachineCalendar,
  SkillPools,
  buildPlanRun,
  computeGroupLoad,
  jobFinish,
  plan,
  planWithDbr,
  ropePlan,
  runLocalSearch,
  suggestMaterialSplits,
  suggestSplits,
  summarize,
  topoSort,
  validatePlan,
  validateShiftBreaks,
  visibleSplitSuggestions,
} from '../src/engine/index.js';
import type {
  PlanResult,
  ScheduleInput,
  SplitSuggestion,
} from '../src/engine/index.js';
import { loadTestDataset } from './helpers/loadTestDataset.js';

/**
 * Stage 2 Acceptance Tests — exact port of /docs/08_planner_tests.py (v1.3.1)
 * preserving EVERY test name and expected value, plus tests for Stage 2 engine
 * completions (SS_FF, OVERLAP variants, chained overlaps, calendar exceptions,
 * DBR passes 0–5 with D41 reverse drum order, local search optimiser, and
 * non-hardcoded custom calendar inputs).
 */

// Traceability registry matching 08_planner_tests.py verbatim.
const A = 'automated here';
const E = 'engine or API (needs the production engine)';
const U = 'screen test (browser, end of phase)';
const B = 'blocked by missing data';
const TRACE: Record<number, string> = {};
for (const t of [2,3,19,21,22,23,24,25,26,33,63,64,65,66,67,68,69,71,74,75,76,77,78,79,80,82,89,90]) TRACE[t] = A;
for (const t of [5,6,7,8,9,10,17,18,20,27,28,29,30,31,32,34,35,36,37,38,39,40,43,44,46,47,48,49,50,51,52,53,54,55,57,58,61,62,70,72,73,81,83,86,87]) TRACE[t] = E;
for (const t of [1,4,11,12,13,14,15,16,41,42,45,56,59,60,84,85]) TRACE[t] = U;
TRACE[88] = B;

function assertAlmostEqual(actual: number, expected: number, places = 7, msg?: string): void {
  const tol = 0.5 * 10 ** (-places);
  assert.ok(
    Math.abs(actual - expected) <= tol,
    msg ?? `Expected ${actual} to be within ${tol} of ${expected}`,
  );
}

function calAdvance(
  startMin: number,
  minutes: number,
  dayStart = 480,
  dayEnd = 960,
  brk: [number, number] = [720, 750],
  speed = 1.0,
): number {
  let need = Math.ceil(minutes / speed - 1e-9);
  let t = startMin;
  while (true) {
    const d = Math.floor(t / 1440);
    const x = t - d * 1440;
    if (d % 7 === 6 || x >= dayEnd) {
      t = (d + 1) * 1440 + dayStart;
      continue;
    }
    if (x < dayStart) {
      t = d * 1440 + dayStart;
      continue;
    }
    if (brk[0] <= x && x < brk[1]) {
      t = d * 1440 + brk[1];
      continue;
    }
    const stop = x < brk[0] ? brk[0] : dayEnd;
    const use = Math.min(need, stop - x);
    t += use;
    need -= use;
    if (need === 0) return t;
  }
}

let cachedCtx: { input: ScheduleInput; base: PlanResult; sug: SplitSuggestion[] } | null = null;
async function getCtx() {
  if (!cachedCtx) {
    const { input } = await loadTestDataset();
    const base = plan(input);
    const sug = suggestSplits(input, base);
    cachedCtx = { input, base, sug };
  }
  return cachedCtx;
}

describe('TRACE completeness', () => {
  it('covers every test T01 to T90', () => {
    const keys = Object.keys(TRACE).map(Number).sort((a, b) => a - b);
    assert.deepEqual(
      keys,
      Array.from({ length: 90 }, (_, i) => i + 1),
    );
  });
});

describe('Calc (ported verbatim from 08_planner_tests.py)', () => {
  it('test_T02_calendar_across_break_and_night', () => {
    const end = calAdvance(14 * 60, 300); // Monday 14:00, 300 min, 08:00-16:00, break 12:00-12:30
    assert.equal(end, 1440 + 11 * 60); // Tuesday 11:00
  });

  it('test_T03_speed_factor', () => {
    const end = calAdvance(14 * 60, 300, 480, 960, [720, 750], 1.25); // machine minutes 240
    assert.equal(end, 1440 + 10 * 60); // Tuesday 10:00 (v1.3 spec typo said 09:00)
  });

  it('test_T21_order_to_despatch_stages', () => {
    const s1 = 2 - 1;
    const s2 = 4 - 2;
    const s3 = 9 - 4;
    const s4 = 11 - 9;
    assert.deepEqual([s1, s2, s3, s4], [1, 2, 5, 2]);
    assert.equal(s1 + s2 + s3 + s4, 10);
    assert.equal(12 - 1, 11);
  });

  it('test_T22_aggregates', () => {
    const v = [10, 14, 6, 20, 12];
    const sorted = [...v].sort((a, b) => a - b);
    assertAlmostEqual(v.reduce((a, b) => a + b, 0) / 5, 12.4);
    assert.equal(sorted[Math.floor(sorted.length / 2)], 12);
    assert.equal(sorted[Math.ceil(0.9 * 5) - 1], 20);
    assert.deepEqual([Math.min(...v), Math.max(...v), v.length], [6, 20, 5]);
  });

  it('test_T23_capital_blocked', () => {
    const material = 50000;
    const conv: Record<number, number> = {
      2: 0, 3: 0, 4: 4000, 5: 8000, 6: 12000, 7: 14000, 8: 14000, 9: 14000,
    };
    const despatched: Record<number, number> = { 7: 40, 9: 60 };
    const V: Record<number, number> = {};
    let cum = 0;
    for (let day = 2; day < 11; day++) {
      const share = cum / 100.0;
      const cost = material + (conv[day] ?? conv[9]);
      V[day] = day === 10 ? 0 : cost * (1 - share);
      cum += despatched[day] ?? 0;
    }
    assert.deepEqual(
      [2, 3, 4, 5, 6, 7].map((d) => V[d]),
      [50000, 50000, 54000, 58000, 62000, 64000],
    );
    assertAlmostEqual(V[8], 38400);
    assertAlmostEqual(V[9], 38400);
    assert.equal(V[10], 0);
    const span = [2, 3, 4, 5, 6, 7, 8, 9].map((d) => V[d]);
    assert.equal(span.length, 8);
    const sumSpan = span.reduce((a, b) => a + b, 0);
    assertAlmostEqual(sumSpan, 414800);
    assertAlmostEqual(sumSpan / 8, 51850);
    assert.equal(Math.max(...span), 64000);
    assertAlmostEqual((sumSpan * 0.12) / 365, 136.37, 2);
  });

  it('test_T24_portfolio_average', () => {
    const o1 = [100, 100, 100, 100, 0, 0];
    const o2 = [0, 0, 50, 50, 50, 50];
    const total = o1.reduce((a, b) => a + b, 0) + o2.reduce((a, b) => a + b, 0);
    assert.equal(total, 600);
    assert.equal(total / 6, 100);
  });

  it('test_T25_on_time_delivery', () => {
    const [due, onTime, lateDone, openLate] = [20, 15, 3, 2];
    assert.equal((onTime / due) * 100, 75);
    assert.equal(lateDone + openLate, 5);
  });

  it('test_T26_oee', () => {
    const avail = (2400 - 240) / 2400;
    const perf = 1800 / 2000;
    const qual = (500 - 25) / 500;
    assertAlmostEqual(avail, 0.9);
    assertAlmostEqual(perf, 0.9);
    assertAlmostEqual(qual, 0.95);
    assertAlmostEqual(avail * perf * qual * 100, 76.95, 2);
  });
});

describe('Rules (ported verbatim from 08_planner_tests.py)', () => {
  it('test_T33_rounding_full_precision_chain', async () => {
    const y = [0.98, 0.99, 0.97];
    const expected = [0, 1, 2].map((i) => {
      const chain = y.slice(i).reduce((a, b) => a * b, 1);
      return Math.ceil(250 / chain - 1e-9);
    });
    assert.deepEqual(expected, [266, 261, 258]);
    assertAlmostEqual(266 * 2.0 * 1.03, 547.96, 2);

    const { base } = await getCtx();
    for (const j of base.jobs) {
      if (Object.values(j.steps).some((s) => s.predecessors.length > 1)) continue;
      const order = topoSort(j.steps);
      for (let k = 0; k < order.length; k++) {
        const op = order[k];
        const chain = order.slice(k).reduce((p, o) => p * j.steps[o].yieldPct, 1);
        assert.equal(j.steps[op].startQty, Math.ceil(j.qty / chain - 1e-9), `${j.id}#${op}`);
      }
    }
  });

  it('test_T63_oee_machine_minutes', async () => {
    assert.equal(Math.ceil((20 + 100) / 1.25 / 0.85 - 1e-9), 113);
    assert.equal(Math.ceil((20 + 100) / 1.25 / 1.0 - 1e-9), 96);

    const { base } = await getCtx();
    let n = 0;
    for (const j of base.jobs) {
      for (const [opNoStr, o] of Object.entries(j.ops)) {
        const op = Number(opNoStr);
        if (o.parts || o.end === null || o.wait) continue;
        const m = base.machines[o.machineIds[0]];
        const s = j.steps[op];
        const expect = Math.ceil((o.setup + s.runMinPerUnit * s.startQty) / m.speedFactor / m.oee - 1e-9);
        assert.equal(o.minutes, expect, `${j.id}#${op}`);
        n += 1;
      }
    }
    assert.ok(n > 20, `Expected >20 checked ops, got ${n}`);
  });

  it('test_T64_oee_applied_once', async () => {
    const { input, base } = await getCtx();
    const off = plan(input, { oeeOn: false });
    const g = 'BENDING';
    const a = base.groupLoads.find((r) => r.group === g)!.testRatio;
    const b = off.groupLoads.find((r) => r.group === g)!.testRatio;
    const oees = Object.values(base.machines)
      .filter((m) => m.group === g)
      .map((m) => m.oee);
    assert.ok(a > b);
    assert.ok(a / b <= 1 / Math.min(...oees) + 0.02);
    assert.ok(a / b >= 1 / Math.max(...oees) - 0.02);
    assertAlmostEqual((2500 / 2700) * 100, 92.6, 1);
  });

  it('test_T65_shift_b_after_midnight', async () => {
    const { input } = await getCtx();
    const shiftA = input.calendar.shifts.find((s) => s.code === 'A')!;
    const shiftB = input.calendar.shifts.find((s) => s.code === 'B')!;
    const bEnd = shiftB.endMin <= shiftB.startMin ? shiftB.endMin + 1440 : shiftB.endMin;
    const mRow = input.machines.find((x) => x.activeShifts.includes('B'))!;
    const m = new MachineCalendar(mRow, input.calendar, true);
    assert.equal(m.workingMinutes(shiftB.startMin, bEnd), 430);
    assert.equal(m.workingMinutes(shiftA.startMin, shiftA.endMin), 460);
  });

  it('test_T66_break_validation', () => {
    assert.deepEqual(validateShiftBreaks(480, 960, [[930, 990]]), ['A break must be inside the shift.']);
    assert.deepEqual(validateShiftBreaks(480, 990, [[630, 640], [635, 645]]), ['Breaks must not overlap.']);
    assert.deepEqual(validateShiftBreaks(990, 30, [[1110, 1120], [1230, 1260], [1350, 1360]]), []);
  });

  it('test_T67_pool_capacity', async () => {
    const { input } = await getCtx();
    const shiftA = input.calendar.shifts.find((s) => s.code === 'A')!;
    const P = new SkillPools([{ skill: 'LASER_OP', capacityByShift: { A: 2, B: 1 } }], input.calendar.shifts);
    const a = shiftA.startMin;
    const b = shiftA.startMin + 120;
    for (let i = 0; i < 2; i++) {
      assert.equal(P.check('LASER_OP', [[a, b]], 1).ok, true);
      P.add('LASER_OP', a, b, 1);
    }
    assert.equal(P.check('LASER_OP', [[a, b]], 1).ok, false);
  });

  it('test_T68_crew_helpers', async () => {
    const { input } = await getCtx();
    const shiftA = input.calendar.shifts.find((s) => s.code === 'A')!;
    const P = new SkillPools(
      [
        { skill: 'LASER_OP', capacityByShift: { A: 2, B: 1 } },
        { skill: 'HELPER', capacityByShift: { A: 8, B: 2 } },
      ],
      input.calendar.shifts,
    );
    const a = shiftA.startMin;
    const b = shiftA.startMin + 60;
    P.add('HELPER', a, b, 7);
    assert.equal(P.check('LASER_OP', [[a, b]], 1).ok, true);
    assert.equal(P.check('HELPER', [[a, b]], 2).ok, false);
  });

  it('test_T69_step_skill_wins_machine_skill_ignored', async () => {
    const { input, base } = await getCtx();
    const wanted = new Set(input.crew.map((r) => r.skill));
    for (const sk of base.usedSkills) {
      assert.ok(wanted.has(sk), `Unexpected skill used: ${sk}`);
    }
    // Also verify PACK-01 booked QC_INSP (not its infoSkill PACKER) for bracket packing.
    const brk1 = base.jobs.find((j) => j.id === 'SO-2612-005-L1')!;
    assert.equal(brk1.steps[50].crew['QC_INSP'], 1);
    assert.equal(base.machines['PACK-01'].infoSkill, 'PACKER');
  });

  it('test_T71_ss_ff_link', async () => {
    const { base } = await getCtx();
    let n = 0;
    for (const j of base.jobs) {
      for (const [opNoStr, s] of Object.entries(j.steps)) {
        if (s.relation !== 'SS_FF') continue;
        const op = Number(opNoStr);
        for (const p of s.predecessors) {
          const po = j.ops[p];
          const so = j.ops[op];
          assert.ok(so.start! >= po.start!, `${j.id}#${op} start`);
          assert.ok(so.end! >= po.end! + Math.ceil(s.ffLagMin - 1e-9) - 1e-6, `${j.id}#${op} finish`);
          n += 1;
        }
      }
    }
    assert.ok(n > 0);
  });

  it('test_T74_T75_setup_family', async () => {
    const { input, base } = await getCtx();
    const famGroups = new Set(input.settings.setupByFamilyGroups);
    const opsMap = new Map<string, { j: typeof base.jobs[number]; opNo: number }>();
    for (const j of base.jobs) {
      for (const opNoStr of Object.keys(j.ops)) {
        opsMap.set(`${j.id}|${opNoStr}`, { j, opNo: Number(opNoStr) });
      }
    }
    for (const m of Object.values(base.machines)) {
      const book = [...m.bookings].sort((a, b) => a.start - b.start || a.end - b.end);
      for (let i = 1; i < book.length; i++) {
        const prev = book[i - 1];
        const cur = book[i];
        const { j, opNo } = opsMap.get(`${cur.jobId}|${cur.opNo}`)!;
        const s = j.steps[opNo];
        const applied = j.ops[opNo].setup;
        if (famGroups.has(m.group)) {
          const expect = cur.family && cur.family === prev.family ? s.repeatSetupMin : s.setupMin;
          assert.equal(applied, expect, `${m.id} ${cur.jobId}#${cur.opNo}`);
        } else {
          assert.ok(applied === s.setupMin || applied === s.repeatSetupMin, `${m.id} ${cur.jobId}#${cur.opNo}`);
        }
      }
    }
  });

  it('test_T76_split_is_only_a_suggestion', async () => {
    const { base, sug } = await getCtx();
    const before = JSON.stringify(base.summaries);
    assert.ok(sug.length > 0);
    for (const x of sug) {
      assert.ok(x.gainMin > 0);
      assert.equal(x.partQty.length, x.parts);
    }
    assert.equal(JSON.stringify(base.summaries), before);
    // Base plan has zero auto-split operations.
    assert.equal(
      base.jobs.flatMap((j) => Object.values(j.ops)).filter((o) => o.parts && o.parts.length > 1).length,
      0,
    );
  });

  it('test_T77_split_limits', async () => {
    const { input, sug } = await getCtx();
    const minLot = input.settings.minSplitLotQty;
    for (const x of sug) {
      assert.ok(x.partQty.every((q) => q >= minLot), JSON.stringify(x));
      assert.ok(x.gainMin >= input.settings.splitMinGainMin);
    }
    assert.ok(40 < 2 * minLot);
  });

  it('test_T78_split_by_material', async () => {
    const { input, base } = await getCtx();
    const ms = suggestMaterialSplits(input, base);
    const x = ms.find((m) => m.line === 'SO-2612-001-1');
    assert.ok(x, 'Expected material split suggestion for SO-2612-001-1');
    assert.deepEqual([x.startUnits, x.goodAfterStep, x.goodFinal, x.restGood], [566, 557, 556, 44]);
  });

  it('test_T79_release_lead', async () => {
    const { input } = await getCtx();
    const mRow = input.machines.find((x) => x.activeShifts.includes('A') && !x.activeShifts.includes('B'))!;
    const m = new MachineCalendar(mRow, input.calendar, true);
    assert.equal(m.dayBack(3, 1), 2);  // Thursday 17-Dec -> Wednesday 16-Dec
    assert.equal(m.dayBack(7, 1), 5);  // Monday 21-Dec -> Saturday 19-Dec (Sunday off)
    assert.equal(m.dayBack(12, 1), 10); // Saturday 26-Dec -> Thursday 24-Dec (25-Dec holiday)
  });

  it('test_T80_despatch_day_uses_last_machines_calendar', async () => {
    const { input } = await getCtx();
    const aRow = input.machines.find((x) => x.activeShifts.includes('A') && !x.activeShifts.includes('B'))!;
    const a = new MachineCalendar(aRow, input.calendar, true); // Mon-Sat
    const fri = new MachineCalendar({ ...aRow, activeShifts: ['B'] }, input.calendar, true); // Mon-Fri only
    assert.equal(a.dayForward(4, 1), 5);   // Friday -> Saturday
    assert.equal(fri.dayForward(4, 1), 7); // Friday -> Monday
  });

  it('test_T19_T82_repeatable_plan', async () => {
    const { input, base } = await getCtx();
    const c = plan(input);
    assert.deepEqual(base.summaries, c.summaries);
    assert.equal(buildPlanRun(input, 'a').inputHash, buildPlanRun(input, 'a').inputHash);
    assert.equal(base.planRun.deterministic, true);
  });

  it('test_T89_split_visibility', async () => {
    const { input, base, sug } = await getCtx();
    const vis = visibleSplitSuggestions(input, sug, base);
    const shown = vis.filter((x) => x.shownInWorkspace);
    assert.ok(shown.length > 0 && shown.length < vis.length);
    assert.ok(
      shown.every((x) => x.gainMin >= 60 || x.reason === 'batch is late' || x.reason === 'batch is at risk'),
    );
    const input2: ScheduleInput = {
      ...input,
      settings: { ...input.settings, atRiskBufferHours: 10 ** 6 },
    };
    const vis2 = visibleSplitSuggestions(input2, sug, base);
    assert.ok(vis2.every((x) => x.shownInWorkspace));
  });

  it('test_T90_backward_placement', async () => {
    const { base, input } = await getCtx();
    const rope = ropePlan(input);
    const s0 = new Map(base.summaries.map((r) => [r.job, r]));
    const s2 = new Map(rope.plan.summaries.map((r) => [r.job, r]));
    for (const [k, r2] of s2) {
      const r0 = s0.get(k)!;
      assert.ok(r2.firstStart! >= r0.firstStart!, `${k} moved earlier than forward plan`);
      assert.ok(r2.firstStart! >= rope.release[k], `${k} started before release date`);
      assert.equal(r2.lateDays, 0, `${k} became late`);
    }
    assert.ok(
      Array.from(s2.entries()).some(([k, r2]) => r2.firstStart! > s0.get(k)!.firstStart!),
      'Expected at least one batch held back by rope gate',
    );
  });
});

describe('Stage 2 engine completions (non-hardcoded calendars, links, DBR, local search, validator)', () => {
  it('validates base plan with zero rule violations', async () => {
    const { base } = await getCtx();
    assert.deepEqual(base.validationIssues, []);
  });

  it('retreat(advance(s, d), d) === s property holds on working starts', async () => {
    const { input } = await getCtx();
    const mRow = input.machines.find((x) => x.id === 'LSR-01')!;
    const cal = new MachineCalendar(mRow, input.calendar, true);
    for (const d of [1, 15, 60, 180, 460, 500, 1200]) {
      const s = cal.nextWork(480);
      const end = cal.advance(s, d);
      assert.equal(cal.retreat(end, d), s, `round-trip failed for d=${d}`);
    }
  });

  it('works with completely custom non-hardcoded calendar, baseDate (Wednesday), shift codes, and holidays', () => {
    const customInput: ScheduleInput = {
      calendar: {
        baseDate: '2027-03-03', // Wednesday!
        horizonDays: 30,
        shifts: [
          {
            code: 'DAY',
            startMin: 360, // 06:00
            endMin: 840,   // 14:00 (480 gross - 30 break = 450 net)
            breaks: [[600, 630]],
            weekdays: [0, 1, 2, 3, 4], // Mon-Fri
          },
          {
            code: 'NIGHT',
            startMin: 1320, // 22:00
            endMin: 360,    // 06:00 next day (480 gross - 30 break = 450 net)
            breaks: [[60, 90]], // 01:00-01:30
            weekdays: [0, 1, 2, 3, 4],
          },
        ],
        holidays: [1], // Thursday 2027-03-04 holiday
        downtime: [{ machineId: 'M1', day: 0, startMin: 360, endMin: 420, reason: 'Warmup' }],
        exceptions: [
          { machineId: 'M1', day: 3, startMin: 480, endMin: 720, type: 'Extra time', reason: 'Saturday OT' },
          { machineGroup: 'G1', day: 2, startMin: 720, endMin: 840, type: 'Closed', reason: 'Drill' },
        ],
      },
      settings: {
        operatorMode: 'Pool',
        setupByFamilyGroups: ['G1'],
        minSplitLotQty: 10,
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
        constraintBufferHours: 8,
        shippingBufferHours: 8,
        assemblyBufferHours: 4,
        materialBufferHours: 2,
        frozenWindowHours: 24,
        atRiskBufferHours: 8,
        capitalCostRatePct: 12,
        solverEnabled: false,
      },
      machines: [
        { id: 'M1', group: 'G1', activeShifts: ['DAY', 'NIGHT'], oee: 1.0, speedFactor: 1.0 },
      ],
      skills: [{ skill: 'OP1', capacityByShift: { DAY: 1, NIGHT: 1 } }],
      routing: [
        {
          productId: 'P1',
          opNo: 10,
          name: 'Cut',
          group: 'G1',
          eligibleMachines: ['M1'],
          setupMin: 30,
          repeatSetupMin: 0,
          setupFamily: 'RED',
          runMinPerUnit: 1,
          yieldPct: 1.0,
          predecessors: [],
          relation: 'Start',
        },
      ],
      crew: [{ productId: 'P1', opNo: 10, skill: 'OP1', role: 'Operator', count: 1 }],
      bom: [],
      stock: [],
      committedLoad: [],
      orders: [
        {
          orderLine: 'O1',
          orderId: 'O1',
          customer: 'Cust',
          productId: 'P1',
          qty: 60,
          dueDay: 6,
          priority: 'A',
        },
      ],
    };

    const res = plan(customInput);
    const op = res.jobs[0].ops[10];
    // Starts after day-0 downtime [360..420]
    assert.equal(op.start, 420);
    // 30 setup + 60 run = 90 min -> 510
    assert.equal(op.end, 510);
    // Saturday OT exception makes day 3 (2027-03-06 Saturday) a working day!
    const cal = new MachineCalendar(customInput.machines[0], customInput.calendar, true);
    assert.equal(cal.worksOnDay(3), true);
    // Holiday (day 1, Thursday) starts no new DAY or NIGHT shift (only Wed night shift tail 00:00-06:00 remains).
    assert.equal(cal.workingMinutes(1 * 1440 + 360, 1 * 1440 + 840), 0); // Thu DAY shift
    assert.equal(cal.workingMinutes(1 * 1440 + 1320, 2 * 1440), 0); // Thu NIGHT shift start
    assert.equal(cal.workingMinutes(2 * 1440 + 720, 2 * 1440 + 840), 0); // Closed exception
    assert.deepEqual(res.validationIssues, []);
  });

  it('supports OVERLAP (After units, After percent, End of each shift) and chained overlap packing (D30)', () => {
    const baseInput: ScheduleInput = {
      calendar: {
        baseDate: '2026-12-14',
        horizonDays: 14,
        shifts: [{ code: 'A', startMin: 480, endMin: 960, breaks: [[720, 750]], weekdays: [0, 1, 2, 3, 4, 5] }],
        holidays: [],
        downtime: [],
      },
      settings: {
        operatorMode: 'Pool',
        setupByFamilyGroups: [],
        minSplitLotQty: 10,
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
        constraintBufferHours: 8,
        shippingBufferHours: 8,
        assemblyBufferHours: 4,
        materialBufferHours: 2,
        frozenWindowHours: 24,
        atRiskBufferHours: 8,
        capitalCostRatePct: 12,
        solverEnabled: false,
      },
      machines: [
        { id: 'M1', group: 'G1', activeShifts: ['A'], oee: 1, speedFactor: 1 },
        { id: 'M2', group: 'G2', activeShifts: ['A'], oee: 1, speedFactor: 1 },
        { id: 'M3', group: 'G3', activeShifts: ['A'], oee: 1, speedFactor: 1 },
      ],
      skills: [{ skill: 'OP', capacityByShift: { A: 5 } }],
      routing: [
        {
          productId: 'P',
          opNo: 10,
          name: 'Step 1',
          group: 'G1',
          eligibleMachines: ['M1'],
          setupMin: 0,
          repeatSetupMin: 0,
          runMinPerUnit: 2,
          yieldPct: 1,
          predecessors: [],
          relation: 'Start',
        },
        {
          productId: 'P',
          opNo: 20,
          name: 'Step 2',
          group: 'G2',
          eligibleMachines: ['M2'],
          setupMin: 0,
          repeatSetupMin: 0,
          runMinPerUnit: 1,
          yieldPct: 1,
          predecessors: [10],
          relation: 'OVERLAP',
          links: [{ predecessorOp: 10, relation: 'OVERLAP', overlapRule: 'After percent', transferPct: 25 }],
        },
        {
          productId: 'P',
          opNo: 30,
          name: 'Step 3',
          group: 'G3',
          eligibleMachines: ['M3'],
          setupMin: 0,
          repeatSetupMin: 0,
          runMinPerUnit: 1,
          yieldPct: 1,
          predecessors: [20],
          relation: 'OVERLAP',
          links: [{ predecessorOp: 20, relation: 'OVERLAP', overlapRule: 'End of each shift' }],
        },
      ],
      crew: [
        { productId: 'P', opNo: 10, skill: 'OP', role: 'Operator', count: 1 },
        { productId: 'P', opNo: 20, skill: 'OP', role: 'Operator', count: 1 },
        { productId: 'P', opNo: 30, skill: 'OP', role: 'Operator', count: 1 },
      ],
      bom: [],
      stock: [],
      committedLoad: [],
      orders: [{ orderLine: 'J1', orderId: 'J1', customer: 'C', productId: 'P', qty: 100, dueDay: 5, priority: 'A' }],
    };

    const res = plan(baseInput);
    const o1 = res.jobs[0].ops[10]; // 200 min: 480 -> 680
    const o2 = res.jobs[0].ops[20]; // After 25% (=25 units) of op1 -> 480 + 50 = 530; tail = 25*1 = 25 after 680 -> 705
    const o3 = res.jobs[0].ops[30]; // End of shift of op2 = 960
    assert.equal(o1.start, 480);
    assert.equal(o1.end, 680);
    assert.ok(o2.start! >= 530 && o2.start! < o1.end!, 'OVERLAP After percent should start before predecessor finishes');
    assert.equal(o2.end, 705);
    // D30: productive part packed at the end of op2's block
    assert.equal(o2.prodStart, 705 - 100);
    assert.ok(o3.start! >= 960, 'End of each shift overlap waits until shift end');
    assert.deepEqual(res.validationIssues, []);
  });

  it('planWithDbr identifies BENDING constraint, runs Pass 2 in reverse drum order (D41), and computes buffers', async () => {
    const { input } = await getCtx();
    const dbr = planWithDbr(input);
    assert.equal(dbr.constraintGroup, 'BENDING');
    assert.equal(dbr.pinned, false);
    assert.ok(dbr.drumOrder.length > 0);
    assert.deepEqual(dbr.reverseDrumOrder, [...dbr.drumOrder].reverse());
    assert.ok(dbr.buffers.length === input.orders.length);
    assert.ok(dbr.feedbackIterations >= 1 && dbr.feedbackIterations <= 3);
    assert.deepEqual(dbr.validationIssues, []);
  });

  it('runLocalSearch is deterministic, valid, and never worse than heuristic', async () => {
    const { input } = await getCtx();
    const r1 = runLocalSearch(input, { maxIterations: 15 });
    const r2 = runLocalSearch(input, { maxIterations: 15 });
    assert.ok(r1.optimisedObjective <= r1.heuristicObjective + 1e-6);
    assert.equal(r1.optimisedObjective, r2.optimisedObjective);
    assert.deepEqual(r1.bestJobOrder, r2.bestJobOrder);
    assert.deepEqual(r1.summaries, r2.summaries);
    assert.deepEqual(r1.validationIssues, []);
    assert.equal(r1.planRun.label, 'local_search');
  });
});

describe('Stage 2 audit verification (determinism & non-dataset rules)', () => {
  function makeMiniInput(overrides: Partial<ScheduleInput> = {}): ScheduleInput {
    return {
      calendar: {
        baseDate: '2027-03-01', // Monday (independent of test dataset)
        horizonDays: 14,
        shifts: [{ code: 'SHIFT1', startMin: 360, endMin: 840, breaks: [], weekdays: [0, 1, 2, 3, 4] }],
        holidays: [],
        downtime: [],
      },
      settings: {
        operatorMode: 'Pool',
        setupByFamilyGroups: [],
        minSplitLotQty: 10,
        splitMinGainMin: 30,
        splitShowGainMin: 60,
        releaseLeadWorkingDays: 1,
        campaignWindowDays: 0,
        despatchPrepDays: 0,
        planningHorizonDays: 14,
        snapMinutes: 1,
        solverTickMin: 15,
        wWaitConstraint: 10,
        wWait: 1,
        constraintLoadThresholdPct: 100,
        nearConstraintLoadPct: 80,
        constraintBufferHours: 0,
        shippingBufferHours: 0,
        assemblyBufferHours: 0,
        materialBufferHours: 0,
        frozenWindowHours: 0,
        atRiskBufferHours: 4,
        capitalCostRatePct: 10,
        solverEnabled: false,
        wMachineChange: 10,
        constraintPriorityRule: 'Due date',
      },
      machines: [
        { id: 'Z-1', group: 'MILL', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' },
        { id: 'Z-2', group: 'MILL', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' },
      ],
      skills: [{ skill: 'TECH', capacityByShift: { SHIFT1: 2 } }],
      routing: [
        {
          productId: 'WIDGET',
          opNo: 10,
          name: 'Rough Mill',
          group: 'MILL',
          eligibleMachines: ['Z-1', 'Z-2'],
          setupMin: 0,
          repeatSetupMin: 0,
          runMinPerUnit: 2,
          yieldPct: 1,
          predecessors: [],
          relation: 'Start',
        },
        {
          productId: 'WIDGET',
          opNo: 20,
          name: 'Finish Mill',
          group: 'MILL',
          eligibleMachines: ['Z-1', 'Z-2'],
          setupMin: 0,
          repeatSetupMin: 0,
          runMinPerUnit: 1,
          yieldPct: 1,
          predecessors: [10],
          relation: 'FS',
        },
      ],
      crew: [
        { productId: 'WIDGET', opNo: 10, skill: 'TECH', role: 'Operator', count: 1 },
        { productId: 'WIDGET', opNo: 20, skill: 'TECH', role: 'Operator', count: 1 },
      ],
      bom: [],
      stock: [],
      committedLoad: [],
      orders: [
        { orderLine: 'W-1', orderId: 'W-1', customer: 'Acme', productId: 'WIDGET', qty: 30, dueDay: 3, priority: 'B' },
      ],
      ...overrides,
    };
  }

  it('produces identical full JSON across two independent plan() and planWithDbr() runs', async () => {
    const { input } = await getCtx();
    const p1 = plan(input);
    const p2 = plan(input);
    assert.equal(JSON.stringify(p1), JSON.stringify(p2));

    const d1 = planWithDbr(input);
    const d2 = planWithDbr(input);
    assert.equal(d1.planRun.label, 'dbr');
    assert.equal(JSON.stringify(d1), JSON.stringify(d2));
  });

  it('skips non-Available machines (R4), enforces nowMin (R18), pins fixedOps (R9/R10), and applies leadTimeBufferMin (R12)', () => {
    const input = makeMiniInput({
      machines: [
        { id: 'Z-1', group: 'MILL', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Under maintenance' },
        { id: 'Z-2', group: 'MILL', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' },
      ],
      orders: [
        { orderLine: 'W-1', orderId: 'W-1', customer: 'Acme', productId: 'WIDGET', qty: 30, dueDay: 0, priority: 'A', leadTimeBufferMin: 120 },
        { orderLine: 'W-2', orderId: 'W-2', customer: 'Beta', productId: 'WIDGET', qty: 30, dueDay: 2, priority: 'A' },
      ],
    });

    const fixedOps = [
      { jobId: 'W-2', opNo: 10, machineId: 'Z-2', start: 420, end: 480, reason: 'locked' as const },
    ];
    const res = plan(input, { nowMin: 400, fixedOps });
    assert.deepEqual(res.validationIssues, []);

    const w2op10 = res.jobs.find((j) => j.id === 'W-2')!.ops[10];
    assert.equal(w2op10.start, 420);
    assert.equal(w2op10.end, 480);
    assert.deepEqual(w2op10.machineIds, ['Z-2']);

    const w1op10 = res.jobs.find((j) => j.id === 'W-1')!.ops[10];
    assert.deepEqual(w1op10.machineIds, ['Z-2']); // R4: Z-1 skipped
    assert.ok(w1op10.start! >= 400); // R18: respects nowMin
    // W-1 cannot overlap pinned W-2 op10 [420, 480] on Z-2 (needs 60 min -> starts >= 480)
    assert.ok(w1op10.start! >= 480);

    // R12: leadTimeBufferMin shifts effective finish forward in lateDays calculation
    const resNoBuf = plan(
      makeMiniInput({
        orders: [{ orderLine: 'W-1', orderId: 'W-1', customer: 'Acme', productId: 'WIDGET', qty: 30, dueDay: 0, priority: 'A' }],
      }),
      { nowMin: 1400 },
    );
    const resWithBuf = plan(
      makeMiniInput({
        orders: [{ orderLine: 'W-1', orderId: 'W-1', customer: 'Acme', productId: 'WIDGET', qty: 30, dueDay: 0, priority: 'A', leadTimeBufferMin: 120 }],
      }),
      { nowMin: 1400 },
    );
    assert.ok(resWithBuf.summaries[0].lateDays > resNoBuf.summaries[0].lateDays);
    const lateDiffMin = (resWithBuf.summaries[0].lateDays - resNoBuf.summaries[0].lateDays) * 1440;
    assert.ok(Math.abs(lateDiffMin - 120) < 20, `Expected ~120 min late diff, got ${lateDiffMin}`);
  });

  it('uses full 5-level R14 sort when orderPriority is supplied and counts R16 consecutive same-group machine changes', () => {
    const input = makeMiniInput({
      orders: [
        { orderLine: 'L-LOW', orderId: 'L-LOW', customer: 'A', productId: 'WIDGET', qty: 10, dueDay: 1, priority: 'A', orderPriority: 'Low', confirmedAtMin: 1 },
        { orderLine: 'L-URG', orderId: 'L-URG', customer: 'C', productId: 'WIDGET', qty: 10, dueDay: 5, priority: 'C', orderPriority: 'Urgent', confirmedAtMin: 99 },
        { orderLine: 'L-N-LATE', orderId: 'L-N-LATE', customer: 'A', productId: 'WIDGET', qty: 10, dueDay: 3, priority: 'A', orderPriority: 'Normal', confirmedAtMin: 50 },
        { orderLine: 'L-N-EARLY', orderId: 'L-N-EARLY', customer: 'A', productId: 'WIDGET', qty: 10, dueDay: 3, priority: 'A', orderPriority: 'Normal', confirmedAtMin: 10 },
      ],
    });
    const res = plan(input);
    assert.deepEqual(res.jobs.map((j) => j.id), ['L-URG', 'L-N-EARLY', 'L-N-LATE', 'L-LOW']);

    // R16: same machine across consecutive ops -> 0 changes; different machine -> 1 change
    const sameM = plan(makeMiniInput(), { machineOverride: { 'W-1|10': 'Z-1', 'W-1|20': 'Z-1' } });
    const diffM = plan(makeMiniInput(), { machineOverride: { 'W-1|10': 'Z-1', 'W-1|20': 'Z-2' } });
    assert.equal(sameM.objective.machineChanges, 0);
    assert.equal(diffM.objective.machineChanges, 1);
  });

  it('honours all 3 R24 constraintPriorityRule options when constraint load >= 100%', () => {
    const makeOverloaded = (rule: 'Due date' | 'Customer priority' | 'Throughput per constraint hour') =>
      makeMiniInput({
        calendar: {
          baseDate: '2027-03-01',
          horizonDays: 2, // 2 days * 480 min = 960 min capacity
          shifts: [{ code: 'SHIFT1', startMin: 360, endMin: 840, breaks: [], weekdays: [0, 1, 2, 3, 4] }],
          holidays: [],
          downtime: [],
        },
        settings: {
          ...makeMiniInput().settings,
          constraintPriorityRule: rule,
        },
        machines: [{ id: 'Z-1', group: 'MILL', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' }],
        orders: [
          { orderLine: 'J-DUE', orderId: 'J-DUE', customer: 'C', productId: 'WIDGET', qty: 150, dueDay: 1, priority: 'C', unitPrice: 1 },
          { orderLine: 'J-CUST', orderId: 'J-CUST', customer: 'A', productId: 'WIDGET', qty: 150, dueDay: 5, priority: 'A', unitPrice: 1 },
          { orderLine: 'J-THRU', orderId: 'J-THRU', customer: 'B', productId: 'WIDGET', qty: 150, dueDay: 3, priority: 'B', unitPrice: 100 },
        ],
      });

    const dDue = planWithDbr(makeOverloaded('Due date'));
    const dCust = planWithDbr(makeOverloaded('Customer priority'));
    const dThru = planWithDbr(makeOverloaded('Throughput per constraint hour'));

    assert.equal(dDue.drumOrder[0], 'J-DUE');
    assert.equal(dCust.drumOrder[0], 'J-CUST');
    assert.equal(dThru.drumOrder[0], 'J-THRU');
  });

  it('uses Qout = Qin * yieldPct for OVERLAP After percent and flags tampered R1d/R5/R18/R25 violations', () => {
    const ovInput = makeMiniInput({
      machines: [
        { id: 'A-1', group: 'PREP', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' },
        { id: 'B-1', group: 'PACK', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' },
      ],
      routing: [
        {
          productId: 'WIDGET',
          opNo: 10,
          name: 'Prep',
          group: 'PREP',
          eligibleMachines: ['A-1'],
          setupMin: 0,
          repeatSetupMin: 0,
          runMinPerUnit: 2,
          yieldPct: 0.8,
          predecessors: [],
          relation: 'Start',
        },
        {
          productId: 'WIDGET',
          opNo: 20,
          name: 'Pack',
          group: 'PACK',
          eligibleMachines: ['B-1'],
          setupMin: 0,
          repeatSetupMin: 0,
          runMinPerUnit: 1,
          yieldPct: 1,
          predecessors: [10],
          relation: 'OVERLAP',
          links: [{ predecessorOp: 10, relation: 'OVERLAP', overlapRule: 'After percent', transferPct: 25 }],
        },
      ],
      orders: [{ orderLine: 'W-1', orderId: 'W-1', customer: 'Acme', productId: 'WIDGET', qty: 100, dueDay: 3, priority: 'A' }],
    });

    const res = plan(ovInput);
    assert.deepEqual(res.validationIssues, []);
    // yieldPct 0.8 -> Qin = ceil(100 / 0.8) = 125 -> op10 runs 250 min (360 -> 610).
    // Qout = 125 * 0.8 = 100; 25% of Qout = 25 units -> op20 start >= 360 + 25*2 = 410; tail = 25*1 = 25 -> op20 end = 635
    assert.equal(res.jobs[0].ops[10].end, 610);
    assert.equal(res.jobs[0].ops[20].end, 635);

    // Tamper op20 to violate R1d and R25 and R18, check validator flags them.
    const calMap = {
      'A-1': new MachineCalendar(ovInput.machines[0], ovInput.calendar),
      'B-1': new MachineCalendar(ovInput.machines[1], ovInput.calendar),
    };
    const tampered = structuredClone(res.jobs);
    tampered[0].ops[20].start = 360;
    tampered[0].ops[20].end = 460;
    tampered[0].ops[20].parts = null;
    const issues = validatePlan(ovInput, calMap, tampered, { 'W-1': 500 }, 400);
    const rules = new Set(issues.map((i) => i.rule));
    assert.ok(rules.has('R1d'), 'Expected R1d violation');
    assert.ok(rules.has('R18'), 'Expected R18 violation');
    assert.ok(rules.has('R25'), 'Expected R25 violation');

    // R5 group mismatch check
    const badGroupInput = makeMiniInput({
      machines: [
        { id: 'Z-1', group: 'WRONG', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' },
        { id: 'Z-2', group: 'MILL', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' },
      ],
    });
    const bgRes = plan(badGroupInput);
    assert.deepEqual(bgRes.jobs[0].ops[10].machineIds, ['Z-2']);
    const bgTampered = structuredClone(bgRes.jobs);
    bgTampered[0].ops[10].machineIds = ['Z-1'];
    bgTampered[0].ops[10].cands = bgTampered[0].ops[10].cands.map((c) => ({ ...c, machineId: 'Z-1' }));
    bgTampered[0].ops[10].parts = null;
    const bgCalMap = {
      'Z-1': new MachineCalendar(badGroupInput.machines[0], badGroupInput.calendar),
      'Z-2': new MachineCalendar(badGroupInput.machines[1], badGroupInput.calendar),
    };
    const bgIssues = validatePlan(badGroupInput, bgCalMap, bgTampered);
    assert.ok(bgIssues.some((i) => i.rule === 'R5'), 'Expected R5 group mismatch violation');
  });

  it('R21b: assigns operators holding the constraint skill to constraint operations first', () => {
    const r21bInput = makeMiniInput({
      calendar: {
        baseDate: '2027-03-01',
        horizonDays: 5,
        shifts: [{ code: 'SHIFT1', startMin: 360, endMin: 840, breaks: [], weekdays: [0, 1, 2, 3, 4] }],
        holidays: [],
        downtime: [],
      },
      pinnedConstraintGroup: 'BEND',
      machines: [
        { id: 'B-1', group: 'BEND', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' },
        { id: 'P-1', group: 'PREP', activeShifts: ['SHIFT1'], oee: 1, speedFactor: 1, status: 'Available' },
      ],
      skills: [{ skill: 'SHARED', capacityByShift: { SHIFT1: 1 } }],
      routing: [
        {
          productId: 'DRUM_ITEM',
          opNo: 10,
          name: 'Constraint Bend',
          group: 'BEND',
          eligibleMachines: ['B-1'],
          setupMin: 0,
          repeatSetupMin: 0,
          runMinPerUnit: 2,
          yieldPct: 1,
          predecessors: [],
          relation: 'Start',
        },
        {
          productId: 'NON_DRUM_ITEM',
          opNo: 10,
          name: 'Non-constraint Prep',
          group: 'PREP',
          eligibleMachines: ['P-1'],
          setupMin: 0,
          repeatSetupMin: 0,
          runMinPerUnit: 2,
          yieldPct: 1,
          predecessors: [],
          relation: 'Start',
        },
      ],
      crew: [
        { productId: 'DRUM_ITEM', opNo: 10, skill: 'SHARED', role: 'Operator', count: 1 },
        { productId: 'NON_DRUM_ITEM', opNo: 10, skill: 'SHARED', role: 'Operator', count: 1 },
      ],
      orders: [
        // Higher customer priority and earlier due date, but NOT on the constraint.
        { orderLine: 'NON-DRUM', orderId: 'NON-DRUM', customer: 'VIP', productId: 'NON_DRUM_ITEM', qty: 60, dueDay: 0, priority: 'A' },
        // Lower priority and later due date, but runs on the constraint group BEND.
        { orderLine: 'DRUM', orderId: 'DRUM', customer: 'STD', productId: 'DRUM_ITEM', qty: 60, dueDay: 4, priority: 'C' },
      ],
    });

    // Under plain plan() (R14), VIP NON-DRUM grabs the single SHARED operator first (360..480).
    const plain = plan(r21bInput);
    assert.equal(plain.jobs.find((j) => j.id === 'NON-DRUM')!.ops[10].start, 360);
    assert.equal(plain.jobs.find((j) => j.id === 'DRUM')!.ops[10].start, 480);

    // Under planWithDbr() (R21b), DRUM's constraint op gets the SHARED operator first (360..480),
    // and NON-DRUM is pushed to 480..600.
    const dbr = planWithDbr(r21bInput);
    assert.equal(dbr.constraintGroup, 'BEND');
    assert.deepEqual(dbr.validationIssues, []);
    const drumOp = dbr.jobs.find((j) => j.id === 'DRUM')!.ops[10];
    const nonDrumOp = dbr.jobs.find((j) => j.id === 'NON-DRUM')!.ops[10];
    assert.equal(drumOp.start, 360);
    assert.equal(drumOp.end, 480);
    assert.ok(nonDrumOp.start! >= 480, `Expected NON-DRUM to wait for SHARED operator until >= 480, got ${nonDrumOp.start}`);
  });
});
