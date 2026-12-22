import { topoSort } from './model.js';
import { jobFinish, plan } from './scheduler.js';
import type {
  MaterialSplitSuggestion,
  PlanResult,
  ScheduleInput,
  SplitSuggestion,
  VisibleSplitSuggestion,
} from './types.js';

const EPS = 1e-9;

/**
 * R31 / D34 / D35: Suggest splitting an operation across multiple eligible machines
 * of the same group. Never mutates the base plan.
 */
export function suggestSplits(
  input: ScheduleInput,
  baseResult?: PlanResult,
  nmax = 3,
  minOpsQty = 50,
): SplitSuggestion[] {
  const minLot = input.settings.minSplitLotQty;
  const minGain = input.settings.splitMinGainMin;
  const base = baseResult ?? plan(input);
  const sums0 = new Map(base.summaries.map((r) => [r.job, r]));
  const out: SplitSuggestion[] = [];

  const sortedJobs = [...base.jobs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const j of sortedJobs) {
    for (const opNo of topoSort(j.steps)) {
      const s = j.steps[opNo];
      const o = j.ops[opNo];
      if (
        !o ||
        o.end === null ||
        s.eligibleMachines.length < 2 ||
        s.startQty < 2 * minLot ||
        s.startQty < minOpsQty ||
        (o.parts && o.parts.length > 1)
      ) {
        continue;
      }
      let best: SplitSuggestion | null = null;
      const limit = Math.min(s.eligibleMachines.length, nmax);
      for (let n = 2; n <= limit; n++) {
        if (s.startQty < n * minLot) break;
        const candPlan = plan(input, { splits: { [`${j.id}|${opNo}`]: n } });
        const j1 = candPlan.jobs.find((x) => x.id === j.id);
        const o1 = j1?.ops[opNo];
        if (!j1 || !o1 || o1.end === null || !o1.parts) continue;
        const gain = o.end - o1.end;
        const madeLate = candPlan.summaries.some((s1) => {
          const s0 = sums0.get(s1.job);
          return s0 !== undefined && s1.lateDays > 0 && s0.lateDays === 0;
        });
        if (gain >= minGain && !madeLate) {
          const cand: SplitSuggestion = {
            line: j.id,
            product: j.productId,
            op: opNo,
            step: s.name,
            parts: n,
            machines: o1.machineIds,
            qty: s.startQty,
            partQty: o1.parts.map((c) => c.qty),
            wholeMachine: o.machineIds[0],
            wholeEnd: o.end,
            splitEnd: o1.end,
            gainMin: gain,
            lineFinishBefore: jobFinish(j),
            lineFinishAfter: jobFinish(j1),
          };
          if (
            best === null ||
            cand.splitEnd < best.splitEnd ||
            (cand.splitEnd === best.splitEnd && cand.parts < best.parts)
          ) {
            best = cand;
          }
        }
      }
      if (best) out.push(best);
    }
  }

  return out;
}

/**
 * R32 / D36: Suggest splitting a batch by available material so Part A can start
 * now and Part B waits for the inbound PO.
 */
export function suggestMaterialSplits(
  input: ScheduleInput,
  baseResult?: PlanResult,
  minBatchQtyByProduct?: Record<string, number>,
): MaterialSplitSuggestion[] {
  const minLot = input.settings.minSplitLotQty;
  const base = baseResult ?? plan(input);
  const out: MaterialSplitSuggestion[] = [];

  const sortedJobs = [...base.jobs].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  for (const j of sortedJobs) {
    const minBatch = minBatchQtyByProduct?.[j.productId] ?? 0;
    const requiredPartMin = Math.max(minLot, minBatch);
    for (const opNo of topoSort(j.steps)) {
      const s = j.steps[opNo];
      const o = j.ops[opNo];
      if (!o || !o.mat || o.mat.length === 0) continue;
      const ppu = new Map(s.matsPerPiece.map((m) => [m.code, m.qtyPerPiece]));
      let aUnits: number | null = null;
      for (const m of o.mat) {
        const perUnit = ppu.get(m.code) ?? 0;
        if (m.have <= 0 || perUnit <= 0) continue;
        const u = Math.floor(m.have / perUnit + EPS);
        aUnits = aUnits === null ? u : Math.min(aUnits, u);
      }
      if (!aUnits || aUnits <= 0) continue;
      const goodAfterStep = Math.floor(aUnits * s.yieldPct + EPS);
      const goodFinal = Math.floor(aUnits / s.factor + EPS);
      const rest = Math.trunc(j.qty) - goodFinal;
      if (goodFinal < requiredPartMin || rest < requiredPartMin) continue;

      const splitPlan = plan(input, { matSplits: { [j.id]: [goodFinal, rest] } });
      const partJobs = splitPlan.jobs.filter((x) => x.id === `${j.id}A` || x.id === `${j.id}B`);
      const partFinishes = partJobs
        .map((x) => jobFinish(x))
        .filter((v): v is number => v !== null);
      const newFin = partFinishes.length > 0 ? Math.max(...partFinishes) : null;
      const finBefore = jobFinish(j);
      const partBStarts = partJobs
        .filter((x) => x.id.endsWith('B'))
        .map((x) => x.ops[opNo]?.start)
        .filter((v): v is number => v !== null && v !== undefined);

      out.push({
        line: j.id,
        product: j.productId,
        op: opNo,
        step: s.name,
        material: o.mat[0].code,
        have: Math.min(...o.mat.map((m) => m.have)),
        need: Math.max(...o.mat.map((m) => m.need)),
        poTime: o.mat[0].poTime,
        startUnits: aUnits,
        goodAfterStep,
        goodFinal,
        restGood: rest,
        finishBefore: finBefore,
        finishAfter: newFin,
        gainMin: finBefore !== null && newFin !== null ? finBefore - newFin : 0,
        partBStart: partBStarts.length > 0 ? Math.min(...partBStarts) : null,
      });
    }
  }

  return out;
}

/**
 * D74 / Section 25.8: Every valid split stays in the Operation drawer; the Planning
 * Workspace list and badge show it only when the batch is Late or At risk, or when
 * the split ends at least splitShowGainMin earlier (default 60).
 */
export function visibleSplitSuggestions(
  input: ScheduleInput,
  suggestions: SplitSuggestion[],
  baseResult?: PlanResult,
): VisibleSplitSuggestion[] {
  const showMin = input.settings.splitShowGainMin;
  const riskMin = input.settings.atRiskBufferHours * 60;
  const base = baseResult ?? plan(input);
  const rows = new Map(base.summaries.map((r) => [r.job, r]));

  return suggestions.map((x) => {
    const r = rows.get(x.line);
    const isAtRisk = Boolean(
      r && r.fin !== null && r.lateDays === 0 && r.dueEnd - r.fin < riskMin,
    );
    let why = '';
    if (r && r.lateDays > 0) why = 'batch is late';
    else if (isAtRisk) why = 'batch is at risk';
    else if (x.gainMin >= showMin) why = `gain of ${showMin} minutes or more`;
    return {
      ...x,
      shownInWorkspace: Boolean(why),
      reason: why || 'drawer only (on track, small gain)',
    };
  });
}
