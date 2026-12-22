import { createHash } from 'node:crypto';
import type { MachineCalendar } from './calendar.js';
import type {
  BomLine,
  BufferStatusRow,
  BufferZone,
  BuiltJob,
  BuiltStep,
  GroupLoadRow,
  LinkRelation,
  OrderLineInput,
  PlanRunRecord,
  RoutingLink,
  RoutingStepInput,
  ScheduleInput,
  WaitingPenaltyResult,
} from './types.js';

export const ENGINE_VERSION = '2.0.0-stage2';
const EPS = 1e-9;

function normalizeRelation(rel: LinkRelation | string): LinkRelation {
  if (rel === 'SS+FF' || rel === 'SS_FF') return 'SS_FF';
  if (rel === 'FS' || rel === 'SS' || rel === 'FF' || rel === 'OVERLAP' || rel === 'Start') {
    return rel;
  }
  return 'FS';
}

function ceilToDecimals(value: number, decimals: number): number {
  if (decimals <= 0) return Math.ceil(value - EPS);
  const scale = 10 ** decimals;
  return Math.ceil(value * scale - EPS) / scale;
}

/** Deterministic topological sort of a job's steps (ties broken by ascending opNo). */
export function topoSort(steps: Record<number, { predecessors: number[] }>): number[] {
  const opNos = Object.keys(steps)
    .map(Number)
    .sort((a, b) => a - b);
  const done = new Set<number>();
  const order: number[] = [];
  while (order.length < opNos.length) {
    let progressed = false;
    for (const op of opNos) {
      if (done.has(op)) continue;
      if (steps[op].predecessors.every((p) => done.has(p))) {
        done.add(op);
        order.push(op);
        progressed = true;
      }
    }
    if (!progressed) {
      const remaining = opNos.filter((o) => !done.has(o));
      throw new Error(`Cycle detected in routing steps: ${remaining.join(', ')}`);
    }
  }
  return order;
}

/** Build job graphs with full-precision D31 yield propagation, stage BOM, and D25 crew maps. */
export function buildJobs(
  input: ScheduleInput,
  matSplits?: Record<string, [number, number]>,
  sets?: Record<string, number>,
): BuiltJob[] {
  const routingByProd = new Map<string, RoutingStepInput[]>();
  for (const r of input.routing) {
    let list = routingByProd.get(r.productId);
    if (!list) {
      list = [];
      routingByProd.set(r.productId, list);
    }
    list.push(r);
  }

  const bomByKey = new Map<string, BomLine[]>();
  for (const b of input.bom) {
    const key = `${b.productId}|${b.consumedAtOp}`;
    let list = bomByKey.get(key);
    if (!list) {
      list = [];
      bomByKey.set(key, list);
    }
    list.push(b);
  }

  const crewByKey = new Map<string, Record<string, number>>();
  for (const c of input.crew) {
    const key = `${c.productId}|${c.opNo}`;
    let map = crewByKey.get(key);
    if (!map) {
      map = {};
      crewByKey.set(key, map);
    }
    map[c.skill] = (map[c.skill] ?? 0) + c.count;
  }

  const expandedOrders: OrderLineInput[] = [];
  for (const o of input.orders) {
    if (matSplits && matSplits[o.orderLine]) {
      const [goodA, goodB] = matSplits[o.orderLine];
      expandedOrders.push({ ...o, orderLine: `${o.orderLine}A`, qty: goodA });
      expandedOrders.push({ ...o, orderLine: `${o.orderLine}B`, qty: goodB });
    } else {
      expandedOrders.push(o);
    }
  }

  const jobs: BuiltJob[] = [];
  for (const o of expandedOrders) {
    const rawSteps = routingByProd.get(o.productId) ?? [];
    const steps: Record<number, BuiltStep> = {};

    for (const r of rawSteps) {
      const opNo = r.opNo;
      const key = `${o.productId}|${opNo}`;
      const rel = normalizeRelation(r.relation);
      const setOverride = sets ? sets[key] : undefined;
      const releaseSetQty = setOverride ?? r.releaseSetQty ?? null;
      const preds = [...r.predecessors];
      const links: RoutingLink[] =
        r.links && r.links.length > 0
          ? r.links.map((lk) => ({
              ...lk,
              relation: normalizeRelation(lk.relation),
              releaseSetQty: setOverride ?? lk.releaseSetQty ?? releaseSetQty,
            }))
          : preds.map((p) => ({
              predecessorOp: p,
              relation: rel,
              transferBatch: r.transferBatch ?? null,
              ffLagMin: r.ffLagMin ?? null,
              overlapRule: rel === 'OVERLAP' ? 'After units' : null,
              releaseSetQty,
              lagBasis: 'Working',
              qtyRatio: 1,
            }));

      steps[opNo] = {
        opNo,
        name: r.name,
        group: r.group,
        eligibleMachines: [...r.eligibleMachines],
        setupMin: r.setupMin,
        repeatSetupMin: r.repeatSetupMin,
        family: r.setupFamily ?? null,
        runMinPerUnit: r.runMinPerUnit,
        crew: { ...(crewByKey.get(key) ?? {}) },
        yieldPct: r.yieldPct,
        predecessors: preds,
        relation: rel,
        transferBatch: r.transferBatch ?? null,
        ffLagMin: r.ffLagMin ?? 0,
        releaseSetQty: releaseSetQty && releaseSetQty > 0 ? releaseSetQty : null,
        links,
        notes: r.notes ?? '',
        factor: 1,
        startQtyUnrounded: o.qty,
        startQty: o.qty,
        mats: [],
        matsPerPiece: [],
      };
    }

    // Build successor adjacency with qtyRatio from links (defaults to 1.0).
    const succ: Record<number, Array<{ opNo: number; qtyRatio: number }>> = {};
    for (const s of Object.values(steps)) succ[s.opNo] = [];
    for (const s of Object.values(steps)) {
      for (const lk of s.links) {
        if (succ[lk.predecessorOp]) {
          succ[lk.predecessorOp].push({
            opNo: s.opNo,
            qtyRatio: lk.qtyRatio ?? 1,
          });
        }
      }
    }

    // D31: Full-precision backwards factor propagation from end steps.
    const factor: Record<number, number> = {};
    const calcFactor = (opNo: number): number => {
      if (opNo in factor) return factor[opNo];
      const outs = succ[opNo] ?? [];
      const out =
        outs.length === 0
          ? 1.0
          : outs.reduce((sum, x) => sum + x.qtyRatio * calcFactor(x.opNo), 0);
      factor[opNo] = out / steps[opNo].yieldPct;
      return factor[opNo];
    };
    for (const opNo of Object.keys(steps).map(Number)) calcFactor(opNo);

    const decimals = input.settings.qtyPrecisionByProduct?.[o.productId] ?? 0;
    for (const s of Object.values(steps)) {
      s.factor = factor[s.opNo];
      s.startQtyUnrounded = o.qty * s.factor;
      s.startQty = ceilToDecimals(s.startQtyUnrounded, decimals);
      const bomLines = bomByKey.get(`${o.productId}|${s.opNo}`) ?? [];
      s.mats = bomLines.map((b) => ({
        code: b.materialCode,
        qty: b.qtyPerPiece * s.startQty,
      }));
      s.matsPerPiece = bomLines.map((b) => ({
        code: b.materialCode,
        qtyPerPiece: b.qtyPerPiece,
      }));
    }

    jobs.push({
      id: o.orderLine,
      orderId: o.orderId,
      customer: o.customer,
      productId: o.productId,
      qty: o.qty,
      dueDay: o.dueDay,
      priority: o.priority,
      releaseDay: o.releaseDay ?? 0,
      unitPrice: o.unitPrice ?? null,
      orderPriority: o.orderPriority,
      confirmedAtMin: o.confirmedAtMin,
      leadTimeBufferMin: o.leadTimeBufferMin,
      steps,
      ops: {},
      notBefore: 0,
    });
  }

  return jobs;
}

/**
 * D21 / D49: Machine group load ratios.
 * Stretched booked minutes (OEE applied once) + committed load minutes divided by raw working minutes.
 */
export function computeGroupLoad(
  input: ScheduleInput,
  machines: Record<string, MachineCalendar>,
  jobs: BuiltJob[],
): GroupLoadRow[] {
  const maxDueDay =
    input.orders.length > 0 ? Math.max(...input.orders.map((o) => o.dueDay)) : 0;
  const hzEnd = (maxDueDay + 1) * 1440;

  const groupOrder: string[] = [];
  const seen = new Set<string>();
  for (const m of input.machines) {
    if (!seen.has(m.group)) {
      seen.add(m.group);
      groupOrder.push(m.group);
    }
  }

  const booked: Record<string, number> = {};
  const raw: Record<string, number> = {};
  const committed: Record<string, number> = {};
  for (const g of groupOrder) {
    booked[g] = 0;
    raw[g] = 0;
    committed[g] = 0;
  }

  for (const j of jobs) {
    for (const op of Object.values(j.ops)) {
      if (op.parts && op.parts.length > 0) {
        for (const p of op.parts) {
          const g = machines[p.machineId]?.group;
          if (g !== undefined) booked[g] = (booked[g] ?? 0) + p.minutes;
        }
      } else if (op.end !== null && op.machineIds.length > 0) {
        const g = machines[op.machineIds[0]]?.group;
        if (g !== undefined) booked[g] = (booked[g] ?? 0) + op.minutes;
      }
    }
  }

  for (const m of Object.values(machines)) {
    raw[m.group] = (raw[m.group] ?? 0) + m.workingMinutes(0, hzEnd);
  }

  for (const c of input.committedLoad) {
    committed[c.group] = (committed[c.group] ?? 0) + c.hours * 60;
  }

  const thr = input.settings.constraintLoadThresholdPct / 100;
  const near = input.settings.nearConstraintLoadPct / 100;
  const rows: GroupLoadRow[] = groupOrder.map((g) => {
    const r = raw[g] ?? 0;
    const b = booked[g] ?? 0;
    const c = committed[g] ?? 0;
    const ratio = r > 0 ? (b + c) / r : 0;
    return {
      group: g,
      rawMin: r,
      bookedMin: b,
      committedMin: c,
      testRatio: r > 0 ? b / r : 0,
      ratio,
      flag: 'OK',
    };
  });

  if (rows.length > 0) {
    if (input.pinnedConstraintGroup) {
      for (const row of rows) {
        if (row.group === input.pinnedConstraintGroup) {
          row.flag = 'CONSTRAINT';
        } else if (row.ratio >= near) {
          row.flag = 'NEAR-CONSTRAINT';
        }
      }
    } else {
      let top = rows[0];
      for (const row of rows) {
        if (row.ratio > top.ratio) top = row;
      }
      for (const row of rows) {
        if (row === top && row.ratio >= thr) {
          row.flag = 'CONSTRAINT';
        } else if (row.ratio >= near) {
          row.flag = 'NEAR-CONSTRAINT';
        } else {
          row.flag = 'OK';
        }
      }
    }
  }

  return rows;
}

/** D42: Penalty for crew-booked waiting minutes on overlapped operations. */
export function computeWaitingPenalty(
  input: ScheduleInput,
  machines: Record<string, MachineCalendar>,
  jobs: BuiltJob[],
  loads: GroupLoadRow[],
): WaitingPenaltyResult {
  const wc = input.settings.wWaitConstraint;
  const we = input.settings.wWait;
  const constraintRow = loads.find((r) => r.flag === 'CONSTRAINT') ?? null;
  const cg = constraintRow ? constraintRow.group : null;

  let waitHours = 0;
  let penalty = 0;
  for (const j of jobs) {
    for (const op of Object.values(j.ops)) {
      const parts =
        op.parts && op.parts.length > 0
          ? op.parts.map((p) => ({ mid: p.machineId, wait: p.wait }))
          : op.end !== null && op.machineIds.length > 0
            ? [{ mid: op.machineIds[0], wait: op.wait }]
            : [];
      for (const c of parts) {
        const w = c.wait / 60;
        waitHours += w;
        const g = machines[c.mid]?.group;
        penalty += w * (cg && g === cg ? wc : we);
      }
    }
  }
  return { constraint: cg, waitHours, penalty };
}

/** R26: Buffer penetration and zone (Green / Yellow / Red) for constraint batches. */
export function computeBufferZones(
  input: ScheduleInput,
  machines: Record<string, MachineCalendar>,
  jobs: BuiltJob[],
  constraintGroup: string | null,
  nowMin = 0,
): BufferStatusRow[] {
  const yellow = 0.33;
  const red = 0.67;
  const cbMin = input.settings.constraintBufferHours * 60;
  const sbMin = input.settings.shippingBufferHours * 60;

  const out: BufferStatusRow[] = [];
  for (const j of jobs) {
    if (!constraintGroup) {
      out.push({
        jobId: j.id,
        orderId: j.orderId,
        constraintOpNo: null,
        constraintPenetration: 0,
        shippingPenetration: 0,
        penetration: 0,
        zone: 'Green',
        bufferPenetrated: false,
      });
      continue;
    }

    const cOps = Object.entries(j.steps)
      .filter(([, s]) => s.group === constraintGroup)
      .map(([opNo]) => Number(opNo))
      .sort((a, b) => a - b);

    if (cOps.length === 0) {
      out.push({
        jobId: j.id,
        orderId: j.orderId,
        constraintOpNo: null,
        constraintPenetration: 0,
        shippingPenetration: 0,
        penetration: 0,
        zone: 'Green',
        bufferPenetrated: false,
      });
      continue;
    }

    let worstPen = 0;
    let firstCOpNo: number | null = cOps[0];
    let worstConstraintPen = 0;
    let worstShippingPen = 0;
    let penetratedFlag = false;

    for (const opNo of cOps) {
      const o = j.ops[opNo];
      if (!o || o.start === null || o.end === null || o.machineIds.length === 0) continue;
      if (o.bufferPenetrated) penetratedFlag = true;
      const cm = machines[o.machineIds[0]];
      const winStart = cbMin > 0 ? cm.retreat(o.start, cbMin) : o.start;
      let cp = 0;
      if (cbMin > 0 && nowMin > winStart) {
        cp = Math.min(1, cm.workingMinutes(Math.max(0, winStart), nowMin) / cbMin);
      }
      if (o.bufferPenetrated && cp < 0.01) {
        // Upstream could not finish before window end without violating now/material ready.
        const maxPredEnd = Math.max(
          ...j.steps[opNo].predecessors.map((p) => j.ops[p]?.end ?? 0),
          0,
        );
        if (maxPredEnd > winStart && cbMin > 0) {
          cp = Math.min(1, cm.workingMinutes(Math.max(0, winStart), maxPredEnd) / cbMin);
        }
      }
      const dueEnd = j.dueDay * 1440 + 1439;
      const shipStart = sbMin > 0 ? cm.retreat(dueEnd, sbMin) : dueEnd;
      let sp = 0;
      if (sbMin > 0 && o.end > shipStart) {
        sp = Math.min(1, Math.max(0, cm.workingMinutes(shipStart, o.end) / sbMin));
      }
      if (cp > worstConstraintPen) worstConstraintPen = cp;
      if (sp > worstShippingPen) worstShippingPen = sp;
      if (Math.max(cp, sp) > worstPen) {
        worstPen = Math.max(cp, sp);
        firstCOpNo = opNo;
      }
    }

    const zone: BufferZone =
      worstPen >= red - EPS ? 'Red' : worstPen >= yellow - EPS ? 'Yellow' : 'Green';

    out.push({
      jobId: j.id,
      orderId: j.orderId,
      constraintOpNo: firstCOpNo,
      constraintPenetration: worstConstraintPen,
      shippingPenetration: worstShippingPen,
      penetration: worstPen,
      zone,
      bufferPenetrated: penetratedFlag,
    });
  }

  return out;
}

/** Deterministic canonical JSON serialization with sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

/** SHA-256 hash of canonicalized ScheduleInput (D43). */
export function computeInputHash(input: ScheduleInput): string {
  return createHash('sha256').update(canonicalJson(input)).digest('hex');
}

/** D43 / Section 31.5: Build deterministic Plan Run metadata record. */
export function buildPlanRun(
  input: ScheduleInput,
  label: string,
  params: Record<string, unknown> = {},
): PlanRunRecord {
  const cleaned: Record<string, unknown> = {};
  for (const k of Object.keys(params).sort()) {
    const v = params[k];
    if (v === undefined || v === null || v === false) continue;
    if (typeof v === 'object' && !Array.isArray(v) && Object.keys(v as object).length === 0) {
      continue;
    }
    cleaned[k] = v;
  }
  return {
    engineVersion: ENGINE_VERSION,
    inputHash: computeInputHash(input),
    label,
    parameters: cleaned,
    settings: { ...input.settings },
    deterministic: true,
    note: 'no random numbers; every sort ends with stable keys',
  };
}

/**
 * R13 (Section 5.4): A batch is At risk if it is NOT late AND any of:
 * - planned finish is within at_risk_buffer_hours working hours before due end
 * - any material requirement is Short
 * - any operation has fewer operators than needed
 * - batch is in the Red buffer zone (R26)
 */
export interface R13BatchInput {
  isLate: boolean;
  plannedFinishMin: number | null;
  dueEndMin: number;
  atRiskBufferHours: number;
  /** Working minutes between planned finish and due end (if available); falls back to elapsed minutes. */
  workingMinutesToDue?: number | null;
  hasShortMaterial: boolean;
  hasUnderstaffedOp: boolean;
  bufferZone: 'Green' | 'Yellow' | 'Red' | null;
}

export interface R13Result {
  atRisk: boolean;
  reasons: ('buffer_window' | 'short_material' | 'understaffed' | 'red_buffer_zone')[];
}

export function computeBatchAtRiskR13(input: R13BatchInput): R13Result {
  if (input.isLate) return { atRisk: false, reasons: [] };
  const reasons: R13Result['reasons'] = [];
  const riskMin = Math.max(0, input.atRiskBufferHours) * 60;
  if (input.plannedFinishMin !== null && Number.isFinite(input.plannedFinishMin)) {
    const gapMin =
      input.workingMinutesToDue !== null && input.workingMinutesToDue !== undefined
        ? input.workingMinutesToDue
        : input.dueEndMin - input.plannedFinishMin;
    if (gapMin >= 0 && gapMin < riskMin) reasons.push('buffer_window');
  }
  if (input.hasShortMaterial) reasons.push('short_material');
  if (input.hasUnderstaffedOp) reasons.push('understaffed');
  if (input.bufferZone === 'Red') reasons.push('red_buffer_zone');
  return { atRisk: reasons.length > 0, reasons };
}

/**
 * R17 (Section 5.4): Deterministic predicted-status rollup across batches/jobs/orders
 * triggered after moves, locks, assignments, downtime, leaves, stock, progress, or saves.
 */
export interface R17TriggerPayload {
  trigger:
    | 'move'
    | 'lock'
    | 'assignment'
    | 'downtime'
    | 'leave'
    | 'stock'
    | 'progress'
    | 'order_change'
    | 'batch_change'
    | 'flag_change'
    | 'proposal_save'
    | 'auto_plan'
    | 'publish';
  computedAt: string;
  lateBatches: number;
  atRiskBatches: number;
  redZoneBatches: number;
  shortMaterialOps: number;
  understaffedOps: number;
}

export function buildR17Summary(
  trigger: R17TriggerPayload['trigger'],
  batches: Array<{ isLate: boolean; r13: R13Result; bufferZone: 'Green' | 'Yellow' | 'Red' | null }>,
  shortMaterialOps: number,
  understaffedOps: number,
  now: Date = new Date(),
): R17TriggerPayload {
  return {
    trigger,
    computedAt: now.toISOString(),
    lateBatches: batches.filter((b) => b.isLate).length,
    atRiskBatches: batches.filter((b) => !b.isLate && b.r13.atRisk).length,
    redZoneBatches: batches.filter((b) => b.bufferZone === 'Red').length,
    shortMaterialOps,
    understaffedOps,
  };
}

