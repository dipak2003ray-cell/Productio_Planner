import {
  MachineCalendar,
  earliestShiftStartMin,
  formatMinute,
  isCalendarWorkingDay,
} from './calendar.js';
import {
  buildJobs,
  buildPlanRun,
  computeBufferZones,
  computeGroupLoad,
  computeWaitingPenalty,
  topoSort,
} from './model.js';
import { SkillPools } from './pools.js';
import type {
  BuiltJob,
  BuiltStep,
  DbrPlanResult,
  FixedOperation,
  JobSummary,
  LocalSearchResult,
  MachineStateSnapshot,
  MachineStatus,
  MaterialShortageInfo,
  ObjectiveBreakdown,
  OpPlacementPart,
  OrderPriorityLevel,
  PlanOptions,
  PlanResult,
  PriorityCode,
  RopePlanResult,
  RoutingLink,
  ScheduleInput,
  ScheduledOp,
  Segment,
  ValidationIssue,
} from './types.js';

const EPS = 1e-9;
const PRIORITY_RANK: Record<PriorityCode, number> = { A: 0, B: 1, C: 2 };
const ORDER_PRIORITY_RANK: Record<OrderPriorityLevel, number> = {
  Urgent: 0,
  High: 1,
  Normal: 2,
  Low: 3,
};

export function jobFinish(job: BuiltJob): number | null {
  let maxEnd: number | null = null;
  for (const op of Object.values(job.ops)) {
    if (op.end !== null) {
      if (maxEnd === null || op.end > maxEnd) maxEnd = op.end;
    }
  }
  return maxEnd;
}

export function jobFirstStart(job: BuiltJob): { start: number; machineId: string } | null {
  let best: { start: number; machineId: string } | null = null;
  for (const op of Object.values(job.ops)) {
    if (op.start !== null && op.machineIds.length > 0) {
      if (
        best === null ||
        op.start < best.start ||
        (op.start === best.start && op.machineIds[0] < best.machineId)
      ) {
        best = { start: op.start, machineId: op.machineIds[0] };
      }
    }
  }
  return best;
}

function addLag(
  cal: MachineCalendar,
  t: number,
  lagMin: number,
  basis: 'Working' | 'Elapsed' = 'Working',
): number {
  if (!Number.isFinite(t) || lagMin <= EPS) return t;
  if (basis === 'Elapsed') return t + lagMin;
  return cal.advance(cal.nextWork(t), lagMin);
}

function snapshotMachines(machines: Record<string, MachineCalendar>): Record<string, MachineStateSnapshot> {
  const out: Record<string, MachineStateSnapshot> = {};
  for (const id of Object.keys(machines)) {
    const m = machines[id];
    out[id] = {
      id: m.id,
      group: m.group,
      oee: m.oee,
      speedFactor: m.speedFactor,
      infoSkill: m.infoSkill,
      activeShifts: [...m.activeShifts],
      bookings: m.book.map((b) => ({ ...b })),
      segs: m.segs.map((s) => [s[0], s[1]] as Segment),
    };
  }
  return out;
}

/**
 * Summarize each order line with D37 release date, D39 predicted despatch day,
 * late days, and at-risk flag.
 */
export function summarize(
  input: ScheduleInput,
  machines: Record<string, MachineCalendar>,
  jobs: BuiltJob[],
): JobSummary[] {
  const prep = input.settings.despatchPrepDays;
  const lead = input.settings.releaseLeadWorkingDays;
  const riskMin = input.settings.atRiskBufferHours * 60;

  return [...jobs]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((j) => {
      const fin = jobFinish(j);
      const dueEnd = j.dueDay * 1440 + 1439;
      const effFin = fin !== null && Number.isFinite(fin) ? fin + (j.leadTimeBufferMin ?? 0) : fin;
      const late = effFin !== null && Number.isFinite(effFin) && effFin > dueEnd ? (effFin - dueEnd) / 1440 : 0;
      const first = jobFirstStart(j);
      let release: number | null = null;
      if (first !== null && Number.isFinite(first.start)) {
        const fm = machines[first.machineId];
        const d = Math.floor(first.start / 1440);
        const rd = fm.dayBack(d, lead);
        release = rd < d ? Math.max(0, rd * 1440 + (first.start % 1440)) : first.start;
      }
      let despatchDay: number | null = null;
      if (fin !== null && Number.isFinite(fin)) {
        const placedOps = Object.values(j.ops).filter((o) => o.end !== null && o.machineIds.length > 0);
        let lastOp = placedOps[0];
        for (const o of placedOps) {
          if (o.end! > lastOp.end!) lastOp = o;
        }
        const lm = machines[lastOp.machineIds[lastOp.machineIds.length - 1]];
        despatchDay = lm.dayForward(Math.floor(fin / 1440), prep);
      }
      return {
        job: j.id,
        productId: j.productId,
        priority: j.priority,
        due: formatMinute(input.calendar.baseDate, dueEnd),
        finish: formatMinute(input.calendar.baseDate, fin),
        lateDays: Math.round(late * 100) / 100,
        fin,
        dueEnd,
        release,
        despatchDay,
        firstStart: first ? first.start : null,
        atRisk: fin !== null && late === 0 && dueEnd - fin < riskMin,
      };
    });
}

function buildMachinesAndPools(
  input: ScheduleInput,
  oeeOn: boolean,
  bgLoadRatioByGroup?: Record<string, number>,
): { machines: Record<string, MachineCalendar>; pools: SkillPools } {
  const machines: Record<string, MachineCalendar> = {};
  for (const r of input.machines) {
    const bg = bgLoadRatioByGroup?.[r.group] ?? 0;
    const adjMachine =
      bg > 0 ? { ...r, oee: Math.max(0.01, (oeeOn ? r.oee : 1.0) * (1 - bg)) } : r;
    machines[r.id] = new MachineCalendar(adjMachine, input.calendar, bg > 0 ? true : oeeOn);
  }
  const pools = new SkillPools(input.skills, input.calendar.shifts);
  return { machines, pools };
}

function setupForMachine(
  m: MachineCalendar,
  step: BuiltStep,
  job: BuiltJob,
  t0: number,
  famGroups: Set<string>,
): number {
  let lastEnd = Number.NEGATIVE_INFINITY;
  let last: MachineCalendar['book'][number] | null = null;
  for (const b of m.book) {
    if (b.end <= t0 + EPS && b.end >= lastEnd) {
      lastEnd = b.end;
      last = b;
    }
  }
  if (famGroups.has(m.group)) {
    if (step.family && last && last.family === step.family) {
      return step.repeatSetupMin;
    }
    return step.setupMin;
  }
  if (last && last.productId === job.productId && last.opNo === step.opNo) {
    return step.repeatSetupMin;
  }
  return step.setupMin;
}

interface FinishConstraint {
  predEnd: number;
  kind: 'ff' | 'tail';
  value: number; // lag min for 'ff', transfer units for 'tail'
  basis: 'Working' | 'Elapsed';
  extraLag: number;
}

function computeLinkConstraints(
  job: BuiltJob,
  step: BuiltStep,
  machines: Record<string, MachineCalendar>,
): { earliest: number; finConstraints: FinishConstraint[]; blocked: boolean } {
  let earliest = job.notBefore;
  const finConstraints: FinishConstraint[] = [];

  for (const lk of step.links) {
    const P = job.ops[lk.predecessorOp];
    if (!P || P.end === null || P.start === null) {
      return { earliest: 0, finConstraints: [], blocked: true };
    }
    // Split predecessor: successor waits for max end of all parts.
    if (P.parts && P.parts.length > 0) {
      const lag = lk.lagMin ?? 0;
      const pm = machines[P.machineIds[0]];
      earliest = Math.max(earliest, addLag(pm, P.end, lag, lk.lagBasis ?? 'Working'));
      continue;
    }
    const pm = machines[P.machineIds[0]];
    const ps = job.steps[lk.predecessorOp];
    const unitP = ps.runMinPerUnit / pm.speedFactor / pm.oee;
    const prodStartP = P.prodStart ?? P.start;
    const lagMin = lk.lagMin ?? 0;
    const lagBasis = lk.lagBasis ?? 'Working';

    if (lk.relation === 'SS_FF') {
      const tb = lk.transferBatch ?? step.transferBatch ?? 0;
      const tStart = pm.advance(prodStartP, P.setupEff + tb * unitP);
      earliest = Math.max(earliest, addLag(pm, tStart, lagMin, lagBasis));
      const ffLag = Math.ceil(Math.max(lk.ffLagMin ?? step.ffLagMin ?? 0, 0) - EPS);
      finConstraints.push({
        predEnd: P.end,
        kind: 'ff',
        value: ffLag,
        basis: lagBasis,
        extraLag: 0,
      });
    } else if (lk.releaseSetQty && lk.releaseSetQty > 0) {
      // D29: join released in sets = OVERLAP After units
      const setQty = lk.releaseSetQty;
      const tStart = pm.advance(prodStartP, P.setupEff + setQty * unitP);
      earliest = Math.max(earliest, addLag(pm, tStart, lagMin, lagBasis));
      finConstraints.push({
        predEnd: P.end,
        kind: 'tail',
        value: setQty,
        basis: lagBasis,
        extraLag: lagMin,
      });
    } else if (lk.relation === 'OVERLAP') {
      const rule = lk.overlapRule ?? 'After units';
      if (rule === 'End of each shift') {
        const shiftEnd = pm.shiftEndAfter(prodStartP);
        earliest = Math.max(earliest, addLag(pm, shiftEnd, lagMin, lagBasis));
        finConstraints.push({
          predEnd: P.end,
          kind: 'ff',
          value: Math.ceil(Math.max(lagMin, 0) - EPS),
          basis: lagBasis,
          extraLag: 0,
        });
      } else {
        const qOut = P.qty * ps.yieldPct;
        const transferQty =
          rule === 'After percent'
            ? Math.ceil(((qOut * (lk.transferPct ?? 0)) / 100) - EPS)
            : (lk.transferBatch ?? step.transferBatch ?? 0);
        const tStart = pm.advance(prodStartP, P.setupEff + transferQty * unitP);
        earliest = Math.max(earliest, addLag(pm, tStart, lagMin, lagBasis));
        finConstraints.push({
          predEnd: P.end,
          kind: 'tail',
          value: transferQty,
          basis: lagBasis,
          extraLag: lagMin,
        });
      }
    } else if (lk.relation === 'SS') {
      earliest = Math.max(earliest, addLag(pm, P.start, lagMin, lagBasis));
    } else if (lk.relation === 'FF') {
      finConstraints.push({
        predEnd: P.end,
        kind: 'ff',
        value: Math.ceil(Math.max(lagMin, 0) - EPS),
        basis: lagBasis,
        extraLag: 0,
      });
    } else {
      // FS (default)
      earliest = Math.max(earliest, addLag(pm, P.end, lagMin, lagBasis));
    }
  }

  return { earliest, finConstraints, blocked: false };
}

function placeOnMachines(
  job: BuiltJob,
  step: BuiltStep,
  qty: number,
  earliest: number,
  finConstraints: FinishConstraint[],
  machines: Record<string, MachineCalendar>,
  machineStatus: Map<string, MachineStatus>,
  pools: SkillPools,
  famGroups: Set<string>,
  exclude: Set<string>,
  preferredOverride?: string,
): OpPlacementPart | null {
  const eligOrder = preferredOverride && step.eligibleMachines.includes(preferredOverride)
    ? [preferredOverride, ...step.eligibleMachines.filter((id) => id !== preferredOverride)]
    : step.eligibleMachines;

  let best: OpPlacementPart | null = null;

  for (let pref = 0; pref < eligOrder.length; pref++) {
    const mid = eligOrder[pref];
    if (exclude.has(mid)) continue;
    // R4: Only machines with status Available are scheduled.
    const st = machineStatus.get(mid);
    if (st && st !== 'Available') continue;
    const m = machines[mid];
    if (!m) continue;
    // R5: Machine must belong to step's Machine Group.
    if (m.group !== step.group) continue;
    let t0 = m.nextWork(earliest);
    const unit = step.runMinPerUnit / m.speedFactor / m.oee;

    let minFin = 0;
    for (const fc of finConstraints) {
      const lg = fc.kind === 'ff' ? fc.value : Math.ceil(fc.value * unit - EPS);
      const baseEnd = fc.basis === 'Elapsed'
        ? fc.predEnd + lg + fc.extraLag
        : m.advance(m.nextWork(fc.predEnd), lg + fc.extraLag);
      if (baseEnd > minFin) minFin = baseEnd;
    }

    let guard = 0;
    while (Number.isFinite(t0) && guard < 4000) {
      guard += 1;
      const setup = setupForMachine(m, step, job, t0, famGroups);
      const dm = Math.ceil((setup + step.runMinPerUnit * qty) / m.speedFactor / m.oee - EPS);
      let f = Math.max(m.advance(t0, dm), minFin);
      if (minFin > 0 && f === minFin) {
        const late = m.retreat(minFin, dm);
        if (late > t0) {
          t0 = m.nextWork(late);
          f = Math.max(m.advance(t0, dm), minFin);
        }
      }
      const conflicts = m.conflicts(t0, f);
      if (conflicts.length > 0) {
        t0 = m.nextWork(Math.max(...conflicts.map((b) => b.end)));
        continue;
      }
      const segs = m.workingSegmentsIn(t0, f);
      let okAll = true;
      let push: number | null = null;
      for (const [sk, n] of Object.entries(step.crew)) {
        const res = pools.check(sk, segs, n);
        if (!res.ok) {
          okAll = false;
          if (res.blockerEnd !== null) {
            push = push === null ? res.blockerEnd : Math.min(push, res.blockerEnd);
          }
        }
      }
      if (!okAll) {
        if (push === null || push <= t0) {
          t0 = m.nextWork(t0 + 1);
        } else {
          t0 = m.nextWork(push);
        }
        continue;
      }

      const cand: OpPlacementPart = {
        machineId: mid,
        prefIndex: step.eligibleMachines.indexOf(mid),
        start: t0,
        end: f,
        setup,
        setupEff: setup / m.speedFactor / m.oee,
        minutes: dm,
        segs,
        qty,
        block: 0,
        wait: 0,
        prodStart: t0,
      };
      if (
        best === null ||
        cand.end < best.end ||
        (cand.end === best.end && pref < best.prefIndex)
      ) {
        best = cand;
      }
      break;
    }
  }

  return best;
}

function commitPlacement(
  job: BuiltJob,
  step: BuiltStep,
  cand: OpPlacementPart,
  machines: Record<string, MachineCalendar>,
  pools: SkillPools,
): void {
  const m = machines[cand.machineId];
  m.book.push({
    start: cand.start,
    end: cand.end,
    jobId: job.id,
    opNo: step.opNo,
    productId: job.productId,
    family: step.family,
  });
  for (const [sk, n] of Object.entries(step.crew)) {
    for (const [a, b] of cand.segs) {
      pools.add(sk, a, b, n);
    }
  }
  const block = m.workingMinutes(cand.start, cand.end);
  cand.block = block;
  cand.wait = Math.max(0, block - cand.minutes);
  // D30: productive part packed at the end of the block.
  cand.prodStart = m.retreat(cand.end, cand.minutes);
}

/**
 * Core heuristic forward scheduler implementing R1a–R1f, R2–R7, R8, R11–R14,
 * R22/D32/D33, D26, D28, D29, D30, D31, D37, D39, D43.
 */
export function plan(input: ScheduleInput, options: PlanOptions = {}): PlanResult {
  const oeeOn = options.oeeOn ?? true;
  const rule = options.rule ?? 'R14';
  const famGroups = new Set(input.settings.setupByFamilyGroups.map((s) => s.trim()).filter(Boolean));
  const { machines, pools } = buildMachinesAndPools(input, oeeOn, options.bgLoadRatioByGroup);

  const defaultReceiptTime = earliestShiftStartMin(input.calendar);
  const stock: Record<string, number> = {};
  const po: Record<string, [number, number]> = {};
  for (const s of input.stock) {
    stock[s.materialCode] = s.available;
    if (s.openPoQty && s.openPoQty > 0 && s.poDueDay !== null && s.poDueDay !== undefined) {
      const tod = s.poDueTimeMin ?? defaultReceiptTime;
      po[s.materialCode] = [s.poDueDay * 1440 + tod, s.openPoQty];
    }
  }

  // R4 machine status map (pure, per-call).
  const machineStatus = new Map<string, MachineStatus>(
    input.machines.map((m) => [m.id, m.status ?? 'Available']),
  );

  const jobs = buildJobs(input, options.matSplits, options.sets);
  const nowFloor = options.nowMin ?? 0;
  for (const j of jobs) {
    const nb = options.notBefore?.[j.id] ?? 0;
    j.notBefore = Math.max(nowFloor, nb);
  }

  // R9/R10: Pin fixed (frozen, locked, running, completed) operations before scheduling.
  const fixedKeySet = new Set<string>();
  if (options.fixedOps && options.fixedOps.length > 0) {
    const jobById = new Map(jobs.map((j) => [j.id, j]));
    for (const fx of options.fixedOps) {
      const j = jobById.get(fx.jobId);
      const m = machines[fx.machineId];
      if (!j || !m || !j.steps[fx.opNo]) continue;
      const step = j.steps[fx.opNo];
      const segs = m.workingSegmentsIn(fx.start, fx.end);
      const qty = fx.qty ?? step.startQty;
      const setup = fx.setup ?? step.setupMin;
      const minutes = m.workingMinutes(fx.start, fx.end);
      const part: OpPlacementPart = {
        machineId: fx.machineId,
        prefIndex: Math.max(0, step.eligibleMachines.indexOf(fx.machineId)),
        start: fx.start,
        end: fx.end,
        setup,
        setupEff: setup / m.speedFactor / m.oee,
        minutes,
        segs,
        qty,
        block: minutes,
        wait: 0,
        prodStart: fx.start,
      };
      m.book.push({
        start: fx.start,
        end: fx.end,
        jobId: fx.jobId,
        opNo: fx.opNo,
        productId: j.productId,
        family: step.family,
      });
      for (const [sk, n] of Object.entries(step.crew)) {
        for (const [a, b] of segs) pools.add(sk, a, b, n);
      }
      j.ops[fx.opNo] = {
        machine: fx.machineId,
        machineIds: [fx.machineId],
        start: fx.start,
        end: fx.end,
        setupEff: part.setupEff,
        prodStart: fx.start,
        minutes,
        setup,
        wait: 0,
        block: minutes,
        parts: null,
        cands: [part],
        qty,
        mat: [],
        note: fx.locked ? 'LOCKED (R10)' : fx.frozen ? 'FROZEN (R9)' : `FIXED (${fx.status ?? 'Running'})`,
      };
      fixedKeySet.add(`${fx.jobId}|${fx.opNo}`);
    }
  }

  // Deterministic job ordering.
  const hasOrderPriority = jobs.some((j) => j.orderPriority !== undefined);
  if (options.jobOrderOverride && options.jobOrderOverride.length > 0) {
    const orderIdx = new Map<string, number>();
    options.jobOrderOverride.forEach((id, i) => orderIdx.set(id, i));
    jobs.sort((a, b) => {
      const ia = orderIdx.get(a.id) ?? Number.MAX_SAFE_INTEGER;
      const ib = orderIdx.get(b.id) ?? Number.MAX_SAFE_INTEGER;
      if (ia !== ib) return ia - ib;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  } else if (rule === 'R14') {
    if (hasOrderPriority) {
      // Full 5-level R14 (Section 5.4): order priority, due date, customer class, confirmation time, order id.
      jobs.sort(
        (a, b) =>
          ORDER_PRIORITY_RANK[a.orderPriority ?? 'Normal'] -
            ORDER_PRIORITY_RANK[b.orderPriority ?? 'Normal'] ||
          a.dueDay - b.dueDay ||
          PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
          (a.confirmedAtMin ?? 0) - (b.confirmedAtMin ?? 0) ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    } else {
      // Prototype-compatible R14 when orderPriority is omitted (test dataset).
      jobs.sort(
        (a, b) =>
          PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
          a.dueDay - b.dueDay ||
          (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
      );
    }
  } else {
    jobs.sort(
      (a, b) =>
        a.dueDay - b.dueDay ||
        PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  // Optional D38 campaign window pull-forward: group nearby jobs sharing setup family on family-setup groups.
  if (options.applyCampaignWindow && input.settings.campaignWindowDays > 0 && famGroups.size > 0) {
    const winDays = input.settings.campaignWindowDays;
    const jobFamily = (j: BuiltJob): string | null => {
      for (const s of Object.values(j.steps)) {
        if (famGroups.has(s.group) && s.family) return s.family;
      }
      return null;
    };
    const grouped: BuiltJob[] = [];
    const taken = new Set<string>();
    for (let i = 0; i < jobs.length; i++) {
      const j = jobs[i];
      if (taken.has(j.id)) continue;
      taken.add(j.id);
      grouped.push(j);
      const fam = jobFamily(j);
      if (!fam) continue;
      for (let k = i + 1; k < jobs.length; k++) {
        const j2 = jobs[k];
        if (taken.has(j2.id)) continue;
        if (jobFamily(j2) === fam && Math.abs(j2.dueDay - j.dueDay) <= winDays) {
          taken.add(j2.id);
          grouped.push(j2);
        }
      }
    }
    jobs.splice(0, jobs.length, ...grouped);
  }

  const matReady = (mats: Array<{ code: string; qty: number }>) => {
    let t = 0;
    const takes: Array<{ code: string; qty: number }> = [];
    const info: MaterialShortageInfo[] = [];
    for (const { code, qty } of mats) {
      const have = stock[code] ?? 0;
      if (have >= qty - EPS) {
        takes.push({ code, qty });
        continue;
      }
      const pEntry = po[code];
      const pt = pEntry ? pEntry[0] : Number.POSITIVE_INFINITY;
      const pq = pEntry ? pEntry[1] : 0;
      info.push({ code, need: qty, have, poTime: pt, poQty: pq });
      if (have + pq >= qty - EPS) {
        t = Math.max(t, pt);
        takes.push({ code, qty });
      } else {
        t = Number.POSITIVE_INFINITY;
        takes.push({ code, qty });
      }
    }
    return { readyTime: t, takes, info };
  };

  for (const j of jobs) {
    for (const opNo of topoSort(j.steps)) {
      if (fixedKeySet.has(`${j.id}|${opNo}`)) continue;
      const s = j.steps[opNo];
      const linkRes = computeLinkConstraints(j, s, machines);
      if (linkRes.blocked) {
        j.ops[opNo] = emptyOp(s.startQty, 'PREDECESSOR NOT PLACED');
        continue;
      }
      let earliest = linkRes.earliest;
      const opNb = options.opNotBefore?.[`${j.id}|${opNo}`];
      if (opNb !== undefined && opNb > earliest) {
        earliest = opNb;
      }

      const { readyTime, takes, info } = matReady(s.mats);
      const matWait = readyTime > earliest;
      earliest = Math.max(earliest, readyTime);
      if (!Number.isFinite(earliest)) {
        j.ops[opNo] = {
          ...emptyOp(s.startQty, 'NO MATERIAL'),
          mat: info,
        };
        continue;
      }

      const nParts = options.splits?.[`${j.id}|${opNo}`] ?? 1;
      const prefOverride = options.machineOverride?.[`${j.id}|${opNo}`];
      let cands: OpPlacementPart[] = [];

      if (nParts <= 1) {
        const c = placeOnMachines(
          j,
          s,
          s.startQty,
          earliest,
          linkRes.finConstraints,
          machines,
          machineStatus,
          pools,
          famGroups,
          new Set(),
          prefOverride,
        );
        if (c) {
          commitPlacement(j, s, c, machines, pools);
          cands.push(c);
        }
      } else {
        const baseQ = Math.floor(s.startQty / nParts);
        const extra = s.startQty - baseQ * nParts;
        const used = new Set<string>();
        for (let k = 0; k < nParts; k++) {
          const q = baseQ + (k < extra ? 1 : 0);
          const c = placeOnMachines(
            j,
            s,
            q,
            earliest,
            linkRes.finConstraints,
            machines,
            machineStatus,
            pools,
            famGroups,
            used,
          );
          if (!c) {
            cands = [];
            break;
          }
          commitPlacement(j, s, c, machines, pools);
          cands.push(c);
          used.add(c.machineId);
        }
      }

      if (cands.length === 0) {
        j.ops[opNo] = emptyOp(s.startQty, 'NO SLOT');
        continue;
      }

      for (const { code, qty } of takes) {
        const have = stock[code] ?? 0;
        if (have >= qty - EPS) {
          stock[code] = have - qty;
        } else {
          stock[code] = 0;
          if (po[code]) po[code][1] -= qty - have;
        }
      }

      const notes: string[] = [];
      if (matWait) notes.push(`waits for material until ${formatMinute(input.calendar.baseDate, readyTime)}`);
      if (cands.some((c) => c.setup === 0 && s.setupMin > 0)) {
        notes.push(
          s.family
            ? `colour-change setup waived (setup family ${s.family})`
            : 'repeat setup applied',
        );
      }
      if (s.relation === 'SS_FF') {
        notes.push(
          `SS_FF: start after ${s.transferBatch ?? 0} parts of op [${s.predecessors.join(', ')}], end ${Math.ceil(s.ffLagMin)} min after it`,
        );
      } else if (s.releaseSetQty && s.predecessors.length > 0) {
        notes.push(`join released in sets of ${s.releaseSetQty}`);
      }
      if (cands.length > 1) notes.push(`split in ${cands.length} parts (accepted suggestion)`);

      let first = cands[0];
      let maxEnd = cands[0].end;
      for (const c of cands) {
        if (c.start < first.start) first = c;
        if (c.end > maxEnd) maxEnd = c.end;
      }

      j.ops[opNo] = {
        machine: cands.map((c) => c.machineId).join('+'),
        machineIds: cands.map((c) => c.machineId),
        start: first.start,
        end: maxEnd,
        setupEff: first.setupEff,
        prodStart: first.prodStart,
        minutes: cands.reduce((a, c) => a + c.minutes, 0),
        setup: first.setup,
        wait: cands.reduce((a, c) => a + c.wait, 0),
        block: cands.reduce((a, c) => a + c.block, 0),
        parts: cands.length > 1 ? cands : null,
        cands,
        qty: s.startQty,
        mat: info,
        note: notes.join('; '),
      };
    }
  }

  return assemblePlanResult(input, machines, pools, jobs, options);
}

function emptyOp(qty: number, note: string): ScheduledOp {
  return {
    machine: null,
    machineIds: [],
    start: null,
    end: null,
    setupEff: 0,
    prodStart: null,
    minutes: 0,
    setup: 0,
    wait: 0,
    block: 0,
    parts: null,
    cands: [],
    qty,
    mat: [],
    note,
  };
}

function assemblePlanResult(
  input: ScheduleInput,
  machines: Record<string, MachineCalendar>,
  pools: SkillPools,
  jobs: BuiltJob[],
  options: PlanOptions,
  label = 'plan',
): PlanResult {
  const summaries = summarize(input, machines, jobs);
  const groupLoads = computeGroupLoad(input, machines, jobs);
  const waitingPenalty = computeWaitingPenalty(input, machines, jobs, groupLoads);
  const validationIssues = validatePlan(input, machines, jobs, options.notBefore, options.nowMin, options.fixedOps);
  const objective = computeObjective(input, machines, jobs, summaries, groupLoads);
  const planRun = buildPlanRun(input, label, {
    oeeOn: options.oeeOn ?? true,
    rule: options.rule ?? 'R14',
    bgLoadRatioByGroup: options.bgLoadRatioByGroup,
    splits: options.splits,
    matSplits: options.matSplits,
    sets: options.sets,
    notBefore: options.notBefore,
    nowMin: options.nowMin,
    applyCampaignWindow: options.applyCampaignWindow,
  });

  return {
    jobs,
    machines: snapshotMachines(machines),
    usedSkills: pools.usedSkills(),
    poolReservations: pools.snapshotReservations(),
    summaries,
    groupLoads,
    waitingPenalty,
    validationIssues,
    objective,
    planRun,
  };
}

/**
 * R16 Objective function (Stage 4 of Section 31.2).
 * Lower is better; deterministic.
 */
export function computeObjective(
  input: ScheduleInput,
  machines: Record<string, MachineCalendar>,
  jobs: BuiltJob[],
  summaries: JobSummary[],
  loads: ReturnType<typeof computeGroupLoad>,
): ObjectiveBreakdown {
  const S = input.settings;
  const wLate = S.wLateHour ?? 1000;
  const wShortMat = S.wShortMaterial ?? 500;
  const wUnder = S.wUnderstaffed ?? 500;
  const wMachChange = S.wMachineChange ?? 20;
  const wSetup = S.wSetupHour ?? 10;
  const wIdle = S.wIdleHour ?? 5;
  const wCIdle = S.wConstraintIdleHour ?? 200;
  const wMakespan = S.wMakespanHour ?? 1;
  const wWaitC = S.wWaitConstraint;
  const wWait = S.wWait;

  const cg = loads.find((l) => l.flag === 'CONSTRAINT')?.group ?? null;

  let lateHours = 0;
  let maxFinish = 0;
  for (const s of summaries) {
    if (s.fin !== null) {
      if (s.fin > maxFinish) maxFinish = s.fin;
      if (s.fin > s.dueEnd) lateHours += (s.fin - s.dueEnd) / 60;
    }
  }

  let shortMaterialOps = 0;
  let understaffedOps = 0;
  let machineChanges = 0;
  let setupHours = 0;
  let constraintSetupHours = 0;
  let waitHours = 0;
  let constraintWaitHours = 0;

  for (const j of jobs) {
    const lastMachineByGroup = new Map<string, string>();
    for (const opNo of topoSort(j.steps)) {
      const op = j.ops[opNo];
      if (!op) continue;
      const step = j.steps[opNo];
      if (op.note === 'NO MATERIAL') shortMaterialOps += 1;
      if (op.note === 'NO SLOT') understaffedOps += 1;
      if (op.end === null || op.machineIds.length === 0) continue;

      const parts = op.parts && op.parts.length > 0 ? op.parts : op.cands;
      const prevMid = lastMachineByGroup.get(step.group);
      const curMid = parts[0]?.machineId;
      if (prevMid && curMid && prevMid !== curMid) {
        // R16: machine change between consecutive operations of one batch in the same machine group.
        machineChanges += 1;
      }
      if (curMid) lastMachineByGroup.set(step.group, curMid);

      for (const c of parts) {
        const g = machines[c.machineId]?.group;
        const sh = c.setup / 60;
        const wh = c.wait / 60;
        if (cg && g === cg) {
          constraintSetupHours += sh;
          constraintWaitHours += wh;
        } else {
          setupHours += sh;
          waitHours += wh;
        }
      }
    }
  }

  // Idle working minutes between first start and last end on each machine.
  let idleHours = 0;
  let constraintIdleHours = 0;
  for (const m of Object.values(machines)) {
    if (m.book.length < 2) continue;
    const sorted = [...m.book].sort((a, b) => a.start - b.start);
    let gapMin = 0;
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].start > sorted[i - 1].end) {
        gapMin += m.workingMinutes(sorted[i - 1].end, sorted[i].start);
      }
    }
    if (cg && m.group === cg) constraintIdleHours += gapMin / 60;
    else idleHours += gapMin / 60;
  }

  const makespanHours = maxFinish / 60;
  const total =
    wLate * lateHours +
    wShortMat * shortMaterialOps +
    wUnder * understaffedOps +
    wMachChange * machineChanges +
    wSetup * setupHours +
    wSetup * 5 * constraintSetupHours +
    wIdle * idleHours +
    wCIdle * constraintIdleHours +
    wMakespan * makespanHours +
    wWait * waitHours +
    wWaitC * constraintWaitHours;

  return {
    total,
    lateHours,
    shortMaterialOps,
    understaffedOps,
    machineChanges,
    setupHours,
    constraintSetupHours,
    idleHours,
    constraintIdleHours,
    makespanHours,
    waitHours,
    constraintWaitHours,
  };
}

/**
 * Independent validator checking R1a–R1f, R2, R3, R4, R5, R6, R7, R9, R10, R18, R25.
 */
export function validatePlan(
  input: ScheduleInput,
  machines: Record<string, MachineCalendar>,
  jobs: BuiltJob[],
  notBefore?: Record<string, number>,
  nowMin?: number,
  fixedOps?: FixedOperation[],
): ValidationIssue[] {
  const issues: ValidationIssue[] = [];
  const pools = new SkillPools(input.skills, input.calendar.shifts);
  const statusMap = new Map<string, MachineStatus>(
    input.machines.map((m) => [m.id, m.status ?? 'Available']),
  );
  const fixedMap = new Map<string, FixedOperation>(
    (fixedOps ?? []).map((f) => [`${f.jobId}|${f.opNo}`, f]),
  );
  const minLot = input.settings.minSplitLotQty;

  // R2: No overlapping bookings on any machine.
  for (const m of Object.values(machines)) {
    const sorted = [...m.book].sort((a, b) => a.start - b.start || a.end - b.end);
    for (let i = 1; i < sorted.length; i++) {
      if (sorted[i].start < sorted[i - 1].end - EPS) {
        issues.push({
          rule: 'R2',
          jobId: sorted[i].jobId,
          opNo: sorted[i].opNo,
          machineId: m.id,
          message: `Overlap on machine ${m.id} between ${sorted[i - 1].jobId}#${sorted[i - 1].opNo} and ${sorted[i].jobId}#${sorted[i].opNo}`,
        });
      }
    }
  }

  for (const j of jobs) {
    const nb = notBefore?.[j.id] ?? 0;
    for (const [opNoStr, op] of Object.entries(j.ops)) {
      const opNo = Number(opNoStr);
      const step = j.steps[opNo];
      if (op.end === null || op.start === null) continue;

      const fx = fixedMap.get(`${j.id}|${opNo}`);
      if (fx) {
        // R9/R10: Fixed (frozen, locked, running, completed) ops must stay pinned.
        const ruleCode = fx.locked ? 'R10' : 'R9';
        if (op.machineIds[0] !== fx.machineId || Math.abs(op.start - fx.start) > EPS || Math.abs(op.end - fx.end) > EPS) {
          issues.push({
            rule: ruleCode,
            jobId: j.id,
            opNo,
            machineId: op.machineIds[0],
            message: `Fixed operation moved from ${fx.machineId} [${fx.start}, ${fx.end}]`,
          });
        }
        continue;
      }

      // R18: Cannot start before nowMin.
      if (nowMin !== undefined && op.start < nowMin - EPS) {
        issues.push({
          rule: 'R18',
          jobId: j.id,
          opNo,
          message: `Starts at ${op.start} before now ${nowMin}`,
        });
      }

      // R25: Rope release gate / notBefore respected.
      if (op.start < nb - EPS) {
        issues.push({
          rule: 'R25',
          jobId: j.id,
          opNo,
          message: `Starts at ${op.start} before release gate ${nb}`,
        });
      }

      const parts = op.parts && op.parts.length > 0 ? op.parts : op.cands;
      // R31/D35: Minimum split lot check.
      if (op.parts && op.parts.length > 1) {
        for (const p of op.parts) {
          if (p.qty < minLot) {
            issues.push({
              rule: 'R31',
              jobId: j.id,
              opNo,
              machineId: p.machineId,
              message: `Split part qty ${p.qty} below minSplitLotQty ${minLot}`,
            });
          }
        }
      }

      for (const p of parts) {
        const m = machines[p.machineId];
        // R4: Machine status must be Available.
        const mStatus = statusMap.get(p.machineId) ?? 'Available';
        if (mStatus !== 'Available') {
          issues.push({
            rule: 'R4',
            jobId: j.id,
            opNo,
            machineId: p.machineId,
            message: `Machine ${p.machineId} status is ${mStatus}, not Available`,
          });
        }
        // R5: Machine must belong to step's Machine Group (and eligible list).
        if (m.group !== step.group || !step.eligibleMachines.includes(p.machineId)) {
          issues.push({
            rule: 'R5',
            jobId: j.id,
            opNo,
            machineId: p.machineId,
            message: `Machine ${p.machineId} (group ${m.group}) not valid for step group ${step.group}`,
          });
        }
        // R3: Starts inside working time.
        if (Math.abs(m.nextWork(p.start) - p.start) > EPS) {
          issues.push({
            rule: 'R3',
            jobId: j.id,
            opNo,
            machineId: p.machineId,
            message: `Starts at ${p.start} outside working calendar of ${p.machineId}`,
          });
        }
        // R6: Exact machine minutes formula (D21).
        const expect = Math.ceil((p.setup + step.runMinPerUnit * p.qty) / m.speedFactor / m.oee - EPS);
        if (p.minutes !== expect) {
          issues.push({
            rule: 'R6',
            jobId: j.id,
            opNo,
            machineId: p.machineId,
            message: `Machine minutes ${p.minutes} != expected ${expect}`,
          });
        }
        // R7: Pool headcount across all working segments (D26 whole block).
        const segs = m.workingSegmentsIn(p.start, p.end);
        for (const [sk, n] of Object.entries(step.crew)) {
          const chk = pools.check(sk, segs, n);
          if (!chk.ok) {
            issues.push({
              rule: 'R7',
              jobId: j.id,
              opNo,
              machineId: p.machineId,
              message: `Crew pool ${sk} exceeded (needs ${n})`,
            });
          }
        }
        for (const [sk, n] of Object.entries(step.crew)) {
          for (const [a, b] of segs) {
            pools.add(sk, a, b, n);
          }
        }
      }

      // R1a-R1f: Precedence links (including lagMin/lagBasis, OVERLAP R1d, and release_set_qty D29).
      for (const lk of step.links) {
        const P = j.ops[lk.predecessorOp];
        if (!P || P.end === null || P.start === null) continue;
        if (P.parts && P.parts.length > 0) {
          const pm = machines[P.machineIds[0]];
          const minStart = addLag(pm, P.end, lk.lagMin ?? 0, lk.lagBasis ?? 'Working');
          if (op.start < minStart - 1e-6) {
            issues.push({
              rule: 'R1e',
              jobId: j.id,
              opNo,
              message: `Split pred ${lk.predecessorOp}: starts ${op.start} < ${minStart}`,
            });
          }
          continue;
        }
        const pm = machines[P.machineIds[0]];
        const ps = j.steps[lk.predecessorOp];
        const sm = machines[op.machineIds[0]];
        const unitP = ps.runMinPerUnit / pm.speedFactor / pm.oee;
        const unitS = step.runMinPerUnit / sm.speedFactor / sm.oee;
        const prodStartP = P.prodStart ?? P.start;
        const lagMin = lk.lagMin ?? 0;
        const lagBasis = lk.lagBasis ?? 'Working';

        if (lk.relation === 'FS' && !lk.releaseSetQty) {
          const minStart = addLag(pm, P.end, lagMin, lagBasis);
          if (op.start < minStart - 1e-6) {
            issues.push({
              rule: 'R1a',
              jobId: j.id,
              opNo,
              message: `FS violated: starts ${op.start} < pred ${lk.predecessorOp} end+lag ${minStart}`,
            });
          }
        } else if (lk.relation === 'SS') {
          const minStart = addLag(pm, P.start, lagMin, lagBasis);
          if (op.start < minStart - 1e-6) {
            issues.push({
              rule: 'R1b',
              jobId: j.id,
              opNo,
              message: `SS violated: starts ${op.start} < pred ${lk.predecessorOp} start+lag ${minStart}`,
            });
          }
        } else if (lk.relation === 'FF') {
          const ffLag = Math.ceil(Math.max(lagMin, 0) - EPS);
          const minEnd = lagBasis === 'Elapsed' ? P.end + ffLag : sm.advance(sm.nextWork(P.end), ffLag);
          if (op.end < minEnd - 1e-6) {
            issues.push({
              rule: 'R1c',
              jobId: j.id,
              opNo,
              message: `FF violated: ends ${op.end} < pred ${lk.predecessorOp} end+lag ${minEnd}`,
            });
          }
        } else if (lk.relation === 'OVERLAP' || (lk.releaseSetQty && lk.releaseSetQty > 0)) {
          const rule = lk.releaseSetQty ? 'After units' : (lk.overlapRule ?? 'After units');
          if (rule === 'End of each shift') {
            const minStart = addLag(pm, pm.shiftEndAfter(prodStartP), lagMin, lagBasis);
            const ffLag = Math.ceil(Math.max(lagMin, 0) - EPS);
            const minEnd = lagBasis === 'Elapsed' ? P.end + ffLag : sm.advance(sm.nextWork(P.end), ffLag);
            if (op.start < minStart - 1e-6) {
              issues.push({
                rule: 'R1d',
                jobId: j.id,
                opNo,
                message: `OVERLAP (per shift) violated: starts ${op.start} < ${minStart}`,
              });
            }
            if (op.end < minEnd - 1e-6) {
              issues.push({
                rule: 'R1d',
                jobId: j.id,
                opNo,
                message: `OVERLAP (per shift) end violated: ends ${op.end} < ${minEnd}`,
              });
            }
          } else {
            const qOut = P.qty * ps.yieldPct;
            const transferQty = lk.releaseSetQty
              ? lk.releaseSetQty
              : rule === 'After percent'
                ? Math.ceil(((qOut * (lk.transferPct ?? 0)) / 100) - EPS)
                : (lk.transferBatch ?? step.transferBatch ?? 0);
            const tStart = pm.advance(prodStartP, P.setupEff + transferQty * unitP);
            const minStart = addLag(pm, tStart, lagMin, lagBasis);
            const tail = Math.ceil(transferQty * unitS - EPS);
            const minEnd = lagBasis === 'Elapsed'
              ? P.end + tail + lagMin
              : sm.advance(sm.nextWork(P.end), tail + lagMin);
            if (op.start < minStart - 1e-6) {
              issues.push({
                rule: 'R1d',
                jobId: j.id,
                opNo,
                message: `OVERLAP start violated: starts ${op.start} < ${minStart}`,
              });
            }
            if (op.end < minEnd - 1e-6) {
              issues.push({
                rule: 'R1d',
                jobId: j.id,
                opNo,
                message: `OVERLAP end violated: ends ${op.end} < ${minEnd}`,
              });
            }
          }
        } else if (lk.relation === 'SS_FF') {
          const tb = lk.transferBatch ?? step.transferBatch ?? 0;
          const tStart = pm.advance(prodStartP, P.setupEff + tb * unitP);
          const minStart = addLag(pm, tStart, lagMin, lagBasis);
          const ffLag = Math.ceil(Math.max(lk.ffLagMin ?? step.ffLagMin ?? 0, 0) - EPS);
          const minEnd = lagBasis === 'Elapsed' ? P.end + ffLag : sm.advance(sm.nextWork(P.end), ffLag);
          if (op.start < minStart - 1e-6) {
            issues.push({
              rule: 'R1f',
              jobId: j.id,
              opNo,
              message: `SS_FF start violated: starts ${op.start} < ${minStart}`,
            });
          }
          if (op.end < minEnd - 1e-6) {
            issues.push({
              rule: 'R1f',
              jobId: j.id,
              opNo,
              message: `SS_FF finish violated: ends ${op.end} < ${minEnd}`,
            });
          }
        }
      }
    }
  }

  return issues;
}

/**
 * Rope gates (R25, D75).
 * Latest start that still meets due date minus plan span and buffers.
 */
export function ropeGates(
  input: ScheduleInput,
  baseResult?: PlanResult,
): { gates: Record<string, number>; release: Record<string, number> } {
  const base = baseResult ?? plan(input);
  const lead = input.settings.releaseLeadWorkingDays;
  const bufDays = Math.ceil(
    (input.settings.constraintBufferHours + input.settings.shippingBufferHours) / 8.0,
  );
  const dayStartMin = earliestShiftStartMin(input.calendar);

  const wd = (d: number) => isCalendarWorkingDay(input.calendar, d);
  const back = (d: number, n: number) => {
    let cur = d;
    let rem = n;
    while (rem > 0 && cur > 0) {
      cur -= 1;
      if (wd(cur)) rem -= 1;
    }
    return cur;
  };

  const gates: Record<string, number> = {};
  const release: Record<string, number> = {};
  for (const j of base.jobs) {
    const fin = jobFinish(j);
    const first = jobFirstStart(j);
    if (fin === null || first === null || !Number.isFinite(fin) || !Number.isFinite(first.start)) {
      gates[j.id] = 0;
      release[j.id] = 0;
      continue;
    }
    const startDay = Math.floor(first.start / 1440);
    const finDay = Math.min(Math.floor(fin / 1440), input.calendar.horizonDays);
    let span = 0;
    for (let d = startDay; d <= finDay; d++) {
      if (wd(d)) span += 1;
    }
    const gd = back(j.dueDay, Math.max(0, span - 1) + bufDays);
    gates[j.id] = Math.max(0, gd) * 1440 + dayStartMin;
    release[j.id] = back(Math.max(0, gd), lead) * 1440 + dayStartMin;
  }

  return { gates, release };
}

/**
 * D75: Batches off the constraint path are placed backward from due date minus buffers,
 * never before planned release date.
 */
export function ropePlan(input: ScheduleInput): RopePlanResult {
  const base = plan(input);
  const { gates, release } = ropeGates(input, base);
  const ropeRes = plan(input, { notBefore: gates });
  return { plan: ropeRes, gates, release };
}

/**
 * Compute Throughput per constraint hour (Section 26.9 / R24) for each job.
 * Returns null if unitPrice is missing for the job or if the job does not use the constraint group.
 */
function computeThroughputPerConstraintHour(
  input: ScheduleInput,
  base: PlanResult,
  constraintGroup: string | null,
): Record<string, number | null> {
  const unitCost = new Map<string, number>();
  for (const s of input.stock) {
    unitCost.set(s.materialCode, s.unitCost ?? 0);
  }
  const out: Record<string, number | null> = {};
  for (const j of base.jobs) {
    if (!constraintGroup || j.unitPrice === null) {
      out[j.id] = null;
      continue;
    }
    let cMin = 0;
    let matCost = 0;
    for (const [opNoStr, s] of Object.entries(j.steps)) {
      const o = j.ops[Number(opNoStr)];
      if (s.group === constraintGroup && o && o.end !== null) {
        cMin += o.minutes;
      }
      for (const m of s.mats) {
        matCost += m.qty * (unitCost.get(m.code) ?? 0);
      }
    }
    if (cMin <= 0) {
      out[j.id] = null;
      continue;
    }
    const throughput = j.qty * j.unitPrice - matCost;
    out[j.id] = throughput / (cMin / 60);
  }
  return out;
}

/**
 * Section 26.4 Drum-Buffer-Rope scheduler (Passes 0 to 5, D41 reverse drum order, D75 backward placement).
 */
export function planWithDbr(input: ScheduleInput, options: PlanOptions = {}): DbrPlanResult {
  // Pass 0: Identify constraint using group load ratio (with committed load).
  const base = plan(input, options);
  const constraintRow = base.groupLoads.find((g) => g.flag === 'CONSTRAINT') ?? null;
  const constraintGroup = input.pinnedConstraintGroup ?? constraintRow?.group ?? null;
  const pinned = Boolean(input.pinnedConstraintGroup);
  const throughputMap = computeThroughputPerConstraintHour(input, base, constraintGroup);

  const { gates, release } = ropeGates(input, base);

  // If no constraint exists, apply D75 backward placement to all jobs.
  if (!constraintGroup) {
    const res = plan(input, { ...options, notBefore: gates });
    const buffers = computeBufferZones(input, buildMachinesAndPools(input, options.oeeOn ?? true).machines, res.jobs, null, 0);
    return {
      ...res,
      planRun: { ...res.planRun, label: 'dbr' },
      constraintGroup: null,
      pinned,
      drumOrder: [],
      reverseDrumOrder: [],
      feedbackIterations: 0,
      buffers,
      ropeGates: gates,
      ropeRelease: release,
      throughputPerConstraintHour: throughputMap,
    };
  }

  // Pass 1: Drum ordering — R24 constraint_priority_rule when load >= 100%, else R14.
  const isOverloaded = (constraintRow?.ratio ?? 0) >= 1.0;
  const cRule = input.settings.constraintPriorityRule ?? 'Due date';
  const hasOrderPriority = base.jobs.some((j) => j.orderPriority !== undefined);
  const drumJobs = base.jobs.filter((j) =>
    Object.values(j.steps).some((s) => s.group === constraintGroup),
  );
  const nonDrumJobs = base.jobs.filter((j) => !drumJobs.includes(j));

  const tieBreakR14 = (a: BuiltJob, b: BuiltJob): number => {
    if (hasOrderPriority) {
      return (
        ORDER_PRIORITY_RANK[a.orderPriority ?? 'Normal'] -
          ORDER_PRIORITY_RANK[b.orderPriority ?? 'Normal'] ||
        a.dueDay - b.dueDay ||
        PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
        (a.confirmedAtMin ?? 0) - (b.confirmedAtMin ?? 0) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      );
    }
    return (
      PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority] ||
      a.dueDay - b.dueDay ||
      (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
  };

  drumJobs.sort((a, b) => {
    if (isOverloaded) {
      if (cRule === 'Throughput per constraint hour') {
        const ta = throughputMap[a.id];
        const tb = throughputMap[b.id];
        if (ta !== null && tb !== null && ta !== tb) return tb - ta;
        if (ta !== null && tb === null) return -1;
        if (ta === null && tb !== null) return 1;
      } else if (cRule === 'Due date') {
        if (a.dueDay !== b.dueDay) return a.dueDay - b.dueDay;
      } else if (cRule === 'Customer priority') {
        const pa = PRIORITY_RANK[a.priority] - PRIORITY_RANK[b.priority];
        if (pa !== 0) return pa;
      }
    }
    return tieBreakR14(a, b);
  });

  const drumOrder = drumJobs.map((j) => j.id);
  const reverseDrumOrder = [...drumOrder].reverse(); // D41!

  // Pass 1–5 with feedback loop (max 3 iterations).
  const cbMin = input.settings.constraintBufferHours * 60;
  const abMin = input.settings.assemblyBufferHours * 60;
  const notBefore: Record<string, number> = {};
  const opNotBefore: Record<string, number> = {};
  const backwardTargets: Record<string, number> = {};
  const penetratedJobs = new Set<string>();

  // Unconstrained jobs get D75 backward release gates.
  for (const j of nonDrumJobs) {
    notBefore[j.id] = gates[j.id] ?? 0;
  }

  // R21b: Operators holding the constraint's skill go to constraint operations first.
  // Pre-schedule drum jobs alone so non-drum jobs never steal constraint-skilled crew,
  // then pin those constraint ops while planning all jobs (if validation stays clean).
  const drumIdSet = new Set(drumOrder);
  const drumOnlyInput: ScheduleInput = {
    ...input,
    orders: input.orders.filter((o) => drumIdSet.has(o.orderLine)),
  };
  const baseFixedOps = options.fixedOps ?? [];
  const baseFixedKeys = new Set(baseFixedOps.map((f) => `${f.jobId}|${f.opNo}`));
  const r21bFixed: FixedOperation[] = [...baseFixedOps];
  if (drumJobs.length > 0 && nonDrumJobs.length > 0) {
    const drumOnly = plan(drumOnlyInput, {
      ...options,
      fixedOps: baseFixedOps.filter((f) => drumIdSet.has(f.jobId)),
      jobOrderOverride: drumOrder,
      notBefore,
      protectConstraintCrewGroup: null,
    });
    for (const j of drumOnly.jobs) {
      for (const [opNoStr, op] of Object.entries(j.ops)) {
        const opNo = Number(opNoStr);
        if (
          j.steps[opNo]?.group === constraintGroup &&
          op.start !== null &&
          op.end !== null &&
          Number.isFinite(op.start) &&
          Number.isFinite(op.end) &&
          op.machineIds.length === 1 &&
          !op.parts &&
          !baseFixedKeys.has(`${j.id}|${opNo}`)
        ) {
          r21bFixed.push({
            jobId: j.id,
            opNo,
            machineId: op.machineIds[0],
            start: op.start,
            end: op.end,
            setup: op.setup,
            qty: op.qty,
            status: 'Scheduled',
          });
        }
      }
    }
  }

  let effectiveFixedOps = r21bFixed;
  let currentPlan = plan(input, {
    ...options,
    fixedOps: effectiveFixedOps,
    jobOrderOverride: [...drumOrder, ...nonDrumJobs.map((j) => j.id)],
    notBefore,
  });
  if (currentPlan.validationIssues.length > 0 && effectiveFixedOps.length > baseFixedOps.length) {
    // Fallback cleanly to drumOrder-first without pinning if upstream contention conflicted.
    effectiveFixedOps = baseFixedOps;
    currentPlan = plan(input, {
      ...options,
      fixedOps: effectiveFixedOps,
      jobOrderOverride: [...drumOrder, ...nonDrumJobs.map((j) => j.id)],
      notBefore,
    });
  }

  let feedbackIterations = 0;
  const maxFeedback = 3;
  const calMap = buildMachinesAndPools(input, options.oeeOn ?? true).machines;

  for (let iter = 1; iter <= maxFeedback; iter++) {
    feedbackIterations = iter;
    let shifted = false;

    // Pass 2 (D41): Subordinate upstream in REVERSE drum order, placing backward from
    // constraint.start - constraint_buffer_hours.
    for (const jId of reverseDrumOrder) {
      const j = currentPlan.jobs.find((x) => x.id === jId);
      if (!j) continue;
      const cOps = Object.entries(j.steps)
        .filter(([, s]) => s.group === constraintGroup)
        .map(([op]) => Number(op))
        .sort((a, b) => a - b);
      if (cOps.length === 0) continue;

      const firstCOp = j.ops[cOps[0]];
      if (!firstCOp || firstCOp.start === null || firstCOp.machineIds.length === 0) continue;
      const cm = calMap[firstCOp.machineIds[0]];
      const targetEnd = cbMin > 0 ? cm.retreat(firstCOp.start, cbMin) : firstCOp.start;
      if (!Number.isFinite(targetEnd) || targetEnd < 0) {
        penetratedJobs.add(jId);
      }

      // Walk upstream predecessors backwards from first constraint op.
      const upstreamSet = new Set<number>();
      const queue = [...j.steps[cOps[0]].predecessors];
      while (queue.length > 0) {
        const p = queue.shift()!;
        if (upstreamSet.has(p)) continue;
        upstreamSet.add(p);
        for (const pp of j.steps[p]?.predecessors ?? []) queue.push(pp);
      }

      const upstreamReverse = topoSort(j.steps)
        .filter((op) => upstreamSet.has(op))
        .reverse();

      const stepTargets: Record<number, number> = {};
      for (const opNo of upstreamReverse) {
        const op = j.ops[opNo];
        if (!op || op.start === null || op.end === null || op.machineIds.length === 0) continue;
        const m = calMap[op.machineIds[0]];
        const succTargets = Object.values(j.steps)
          .filter((s) => s.predecessors.includes(opNo))
          .map((s) => (s.opNo === cOps[0] ? targetEnd : (stepTargets[s.opNo] ?? Number.POSITIVE_INFINITY)));
        const tgtEnd = Math.min(...succTargets, Number.POSITIVE_INFINITY);
        if (!Number.isFinite(tgtEnd)) continue;
        const tgtStart = m.retreat(tgtEnd, op.minutes);
        stepTargets[opNo] = tgtStart;
        backwardTargets[`${jId}|${opNo}`] = tgtStart;
        if (tgtStart < 0) {
          penetratedJobs.add(jId);
        }
      }

      // Apply earliest upstream backward target if it moves the job closer to the constraint without penetrating now.
      const rootOps = topoSort(j.steps).filter(
        (op) => upstreamSet.has(op) && j.steps[op].predecessors.length === 0,
      );
      if (rootOps.length > 0) {
        const earliestTarget = Math.max(
          0,
          Math.min(...rootOps.map((op) => stepTargets[op] ?? 0)),
        );
        const curStart = jobFirstStart(j)?.start ?? 0;
        if (earliestTarget > curStart + EPS) {
          notBefore[jId] = earliestTarget;
          shifted = true;
        }
      }

      // Pass 3: Assembly buffer on joins combining constraint branch and non-constraint branch.
      for (const s of Object.values(j.steps)) {
        if (s.predecessors.length < 2 || abMin <= 0) continue;
        const hasC = s.predecessors.some((p) => j.steps[p].group === constraintGroup);
        const hasNonC = s.predecessors.some((p) => j.steps[p].group !== constraintGroup);
        if (hasC && hasNonC) {
          const cPredEnd = Math.max(
            ...s.predecessors
              .filter((p) => j.steps[p].group === constraintGroup)
              .map((p) => j.ops[p]?.end ?? 0),
          );
          const joinTarget = cPredEnd + abMin;
          const prevNb = opNotBefore[`${jId}|${s.opNo}`] ?? 0;
          if (joinTarget > prevNb + EPS && j.ops[s.opNo]?.start !== null && j.ops[s.opNo].start! < joinTarget) {
            opNotBefore[`${jId}|${s.opNo}`] = joinTarget;
            shifted = true;
          }
        }
      }
    }

    if (!shifted) break;

    currentPlan = plan(input, {
      ...options,
      fixedOps: effectiveFixedOps,
      jobOrderOverride: [...drumOrder, ...nonDrumJobs.map((j) => j.id)],
      notBefore,
      opNotBefore,
    });
  }

  // Mark bufferPenetrated & backwardTarget metadata on scheduled ops.
  for (const j of currentPlan.jobs) {
    for (const [opNoStr, op] of Object.entries(j.ops)) {
      const key = `${j.id}|${opNoStr}`;
      if (key in backwardTargets) {
        op.backwardTarget = backwardTargets[key];
      }
      if (penetratedJobs.has(j.id) && j.steps[Number(opNoStr)].group === constraintGroup) {
        op.bufferPenetrated = true;
      }
    }
  }

  // Pass 5: Buffers (R26).
  const liveMachines = buildMachinesAndPools(input, options.oeeOn ?? true).machines;
  const buffers = computeBufferZones(input, liveMachines, currentPlan.jobs, constraintGroup, 0);

  return {
    ...currentPlan,
    planRun: { ...currentPlan.planRun, label: 'dbr' },
    constraintGroup,
    pinned,
    drumOrder,
    reverseDrumOrder,
    feedbackIterations,
    buffers,
    ropeGates: gates,
    ropeRelease: release,
    throughputPerConstraintHour: throughputMap,
  };
}

/**
 * Deterministic Local Search Optimiser (Stage 4 of Section 31.2).
 * Applies swap and insert moves on the job sequence and single-op machine preferences
 * to minimize the R16 objective. Never returns a worse result than the heuristic.
 */
export function runLocalSearch(
  input: ScheduleInput,
  options: PlanOptions & { maxIterations?: number } = {},
): LocalSearchResult {
  const maxIter = options.maxIterations ?? 40;
  const base = plan(input, options);
  const heuristicObjective = base.objective.total;

  let bestOrder = base.jobs.map((j) => j.id);
  let bestMachOverrides: Record<string, string> = { ...(options.machineOverride ?? {}) };
  let bestPlan = base;
  let bestObj = heuristicObjective;
  let iterations = 0;
  let acceptedMoves = 0;

  while (iterations < maxIter) {
    iterations += 1;
    let improvedThisRound = false;

    // 1. Pairwise swap moves on job sequence.
    for (let i = 0; i < bestOrder.length; i++) {
      for (let j = i + 1; j < bestOrder.length; j++) {
        const candOrder = [...bestOrder];
        [candOrder[i], candOrder[j]] = [candOrder[j], candOrder[i]];
        const cand = plan(input, {
          ...options,
          jobOrderOverride: candOrder,
          machineOverride: bestMachOverrides,
        });
        if (cand.objective.total < bestObj - 1e-6) {
          bestOrder = candOrder;
          bestPlan = cand;
          bestObj = cand.objective.total;
          acceptedMoves += 1;
          improvedThisRound = true;
          break;
        }
      }
      if (improvedThisRound) break;
    }

    if (improvedThisRound) continue;

    // 2. Insert (relocate) moves on job sequence.
    for (let i = 0; i < bestOrder.length; i++) {
      for (let j = 0; j < bestOrder.length; j++) {
        if (i === j || j === i + 1) continue;
        const candOrder = [...bestOrder];
        const [item] = candOrder.splice(i, 1);
        const insertAt = j > i ? j - 1 : j;
        candOrder.splice(insertAt, 0, item);
        const cand = plan(input, {
          ...options,
          jobOrderOverride: candOrder,
          machineOverride: bestMachOverrides,
        });
        if (cand.objective.total < bestObj - 1e-6) {
          bestOrder = candOrder;
          bestPlan = cand;
          bestObj = cand.objective.total;
          acceptedMoves += 1;
          improvedThisRound = true;
          break;
        }
      }
      if (improvedThisRound) break;
    }

    if (improvedThisRound) continue;

    // 3. Machine re-assignment moves within each step's eligible machines.
    for (const job of bestPlan.jobs) {
      for (const opNo of topoSort(job.steps)) {
        const step = job.steps[opNo];
        if (step.eligibleMachines.length < 2) continue;
        const curMid = job.ops[opNo]?.machineIds[0];
        for (const altMid of step.eligibleMachines) {
          if (altMid === curMid) continue;
          const key = `${job.id}|${opNo}`;
          const candOverrides = { ...bestMachOverrides, [key]: altMid };
          const cand = plan(input, {
            ...options,
            jobOrderOverride: bestOrder,
            machineOverride: candOverrides,
          });
          if (cand.objective.total < bestObj - 1e-6) {
            bestMachOverrides = candOverrides;
            bestPlan = cand;
            bestObj = cand.objective.total;
            acceptedMoves += 1;
            improvedThisRound = true;
            break;
          }
        }
        if (improvedThisRound) break;
      }
      if (improvedThisRound) break;
    }

    if (!improvedThisRound) break;
  }

  return {
    ...bestPlan,
    planRun: { ...bestPlan.planRun, label: 'local_search' },
    heuristicObjective,
    optimisedObjective: bestObj,
    improved: bestObj < heuristicObjective - 1e-6,
    iterations,
    acceptedMoves,
    bestJobOrder: bestOrder,
    bestMachineOverrides: bestMachOverrides,
  };
}
