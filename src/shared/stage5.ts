/**
 * Pure Stage 5 domain logic (zero DB/UI imports):
 * - R8 full time-phased material availability & 28-day projection (Sections 11.1–11.3, 24.3–24.6)
 * - R7 Named-mode operator validation & replacement selector (Sections 5.4, 12.1, 12.3)
 * - T70 Crew waiting vs productive load split (Section 23.7 / 12.4)
 * - Section 25.4 Campaign setup sequence helper (R22, D32, D33, D38)
 * - Section 26.2 Constraint designation (Auto / Pinned, Near-constraint)
 * - Section 26.6 Buffer penetration & zone classification (R26)
 * - Section 18.1 Alert message templates (A01–A23)
 */

import { toIstDateOnly } from './orders.js';
import { MOVE_MESSAGES } from './planning.js';

export const PRIORITY_ORDER_RANK: Record<string, number> = {
  Urgent: 0,
  High: 1,
  Normal: 2,
  Low: 3,
};

export const CUSTOMER_CLASS_RANK: Record<string, number> = {
  A: 0,
  B: 1,
  C: 2,
};

// ============================================================
// 1. R8 Full Time-Phased Material Availability (Section 24.4)
// ============================================================
export interface TimePhasedReqInput {
  id: string;
  item_id: string;
  required_qty: number;
  issued_qty: number;
  needed_by: string | null; // ISO timestamp or YYYY-MM-DD
  supply?: string | null; // 'Stock' | 'Earlier step' etc.
  from_step_code?: string | null;
  order_priority?: string;
  batch_due_date?: string;
  customer_priority?: string | null;
  confirmed_at?: string | null;
  order_no?: string;
}

export interface TimePhasedReceiptInput {
  id: string;
  item_id: string;
  qty: number;
  expected_date: string; // YYYY-MM-DD
  po_no?: string;
}

export interface TimePhasedReqResult {
  id: string;
  item_id: string;
  status: 'Covered' | 'Covered by incoming' | 'Short' | 'Issued' | string;
  allocated_qty: number;
  short_qty: number;
  receipt_used_id: string | null;
}

export interface ItemProjectionSummary {
  item_id: string;
  on_hand: number;
  reserved: number;
  available: number;
  incoming: number;
  required_next_7: number;
  required_next_28: number;
  projected_28d: number;
  first_shortage_date: string | null;
  days_of_cover: number | null;
  status: 'Short' | 'At risk' | 'OK';
  projection_days: Array<{
    date: string;
    opening: number;
    receipts: number;
    requirements: number;
    closing: number;
  }>;
}

function addDaysIso(baseDate: string, offset: number): string {
  const dt = new Date(`${baseDate}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + offset);
  return dt.toISOString().slice(0, 10);
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}

/**
 * Deterministic R8 allocation across all active material requirements per item:
 * - Sorted by needed_by ascending; ties broken by R14 (priority, batch due, customer class, confirmed_at, order_no).
 * - Open receipts dated <= needed_by date are added once each.
 * - Short rows reserve nothing (per Section 24.4).
 */
export function computeTimePhasedMaterials(params: {
  today: string; // YYYY-MM-DD IST
  lowCoverDays?: number;
  onHandByItem: Record<string, number>;
  receipts: TimePhasedReceiptInput[];
  requirements: TimePhasedReqInput[];
}): {
  resultsByReqId: Map<string, TimePhasedReqResult>;
  summaryByItem: Map<string, ItemProjectionSummary>;
} {
  const lowCoverDays = params.lowCoverDays ?? 7;
  const resultsByReqId = new Map<string, TimePhasedReqResult>();
  const summaryByItem = new Map<string, ItemProjectionSummary>();

  const itemIds = new Set<string>([
    ...Object.keys(params.onHandByItem),
    ...params.receipts.map((r) => r.item_id),
    ...params.requirements.map((r) => r.item_id),
  ]);

  const reqsByItem = new Map<string, TimePhasedReqInput[]>();
  for (const req of params.requirements) {
    if (!reqsByItem.has(req.item_id)) reqsByItem.set(req.item_id, []);
    reqsByItem.get(req.item_id)!.push(req);
  }
  const rcptsByItem = new Map<string, TimePhasedReceiptInput[]>();
  for (const rc of params.receipts) {
    if (!rcptsByItem.has(rc.item_id)) rcptsByItem.set(rc.item_id, []);
    rcptsByItem.get(rc.item_id)!.push(rc);
  }

  const day7 = addDaysIso(params.today, 7);
  const day28 = addDaysIso(params.today, 28);

  for (const itemId of itemIds) {
    const onHand = Math.max(0, Number(params.onHandByItem[itemId] || 0));
    const itemReqs = [...(reqsByItem.get(itemId) || [])];
    const itemRcpts = [...(rcptsByItem.get(itemId) || [])].sort((a, b) =>
      a.expected_date.localeCompare(b.expected_date),
    );

    // Sort by needed_by asc, tie-break R14
    itemReqs.sort((a, b) => {
      const aDate = a.needed_by ? a.needed_by : '9999-12-31T23:59:59Z';
      const bDate = b.needed_by ? b.needed_by : '9999-12-31T23:59:59Z';
      const cmpTime = aDate.localeCompare(bDate);
      if (cmpTime !== 0) return cmpTime;
      const pA = PRIORITY_ORDER_RANK[a.order_priority || 'Normal'] ?? 2;
      const pB = PRIORITY_ORDER_RANK[b.order_priority || 'Normal'] ?? 2;
      if (pA !== pB) return pA - pB;
      const dA = a.batch_due_date || '9999-12-31';
      const dB = b.batch_due_date || '9999-12-31';
      if (dA !== dB) return dA.localeCompare(dB);
      const cA = CUSTOMER_CLASS_RANK[a.customer_priority || 'B'] ?? 1;
      const cB = CUSTOMER_CLASS_RANK[b.customer_priority || 'B'] ?? 1;
      if (cA !== cB) return cA - cB;
      const cfA = a.confirmed_at || '9999-12-31T23:59:59Z';
      const cfB = b.confirmed_at || '9999-12-31T23:59:59Z';
      if (cfA !== cfB) return cfA.localeCompare(cfB);
      return (a.order_no || '').localeCompare(b.order_no || '');
    });

    let balance = onHand;
    let addedIncomingTotal = 0;
    const usedReceiptIds = new Set<string>();
    let reserved = 0;
    let reqNext7 = 0;
    let reqNext28 = 0;

    for (const req of itemReqs) {
      if (req.supply === 'Earlier step') {
        resultsByReqId.set(req.id, {
          id: req.id,
          item_id: itemId,
          status: `From step ${req.from_step_code || ''}`.trim(),
          allocated_qty: 0,
          short_qty: 0,
          receipt_used_id: null,
        });
        continue;
      }

      const required = Math.max(0, Number(req.required_qty || 0));
      const issued = Math.max(0, Number(req.issued_qty || 0));
      const remaining = Math.max(0, round3(required - issued));
      const needDate = req.needed_by
        ? (req.needed_by.length === 10 ? req.needed_by : toIstDateOnly(new Date(req.needed_by)))
        : params.today;

      if (needDate >= params.today && needDate <= day7) reqNext7 += remaining;
      if (needDate >= params.today && needDate <= day28) reqNext28 += remaining;

      if (remaining <= 0 && required > 0) {
        resultsByReqId.set(req.id, {
          id: req.id,
          item_id: itemId,
          status: 'Issued',
          allocated_qty: issued,
          short_qty: 0,
          receipt_used_id: null,
        });
        continue;
      }

      let rcUsedId: string | null = null;
      const balanceBeforeReceipts = balance;
      for (const rc of itemRcpts) {
        if (!usedReceiptIds.has(rc.id) && rc.expected_date <= needDate) {
          usedReceiptIds.add(rc.id);
          balance = round3(balance + Math.max(0, Number(rc.qty || 0)));
          addedIncomingTotal = round3(addedIncomingTotal + Math.max(0, Number(rc.qty || 0)));
          rcUsedId = rc.id;
        }
      }

      if (balance + 1e-9 >= remaining) {
        const neededReceipt = balanceBeforeReceipts + 1e-9 < remaining;
        balance = round3(Math.max(0, balance - remaining));
        reserved = round3(reserved + remaining);
        resultsByReqId.set(req.id, {
          id: req.id,
          item_id: itemId,
          status: neededReceipt ? 'Covered by incoming' : 'Covered',
          allocated_qty: remaining,
          short_qty: 0,
          receipt_used_id: neededReceipt ? rcUsedId : null,
        });
      } else {
        // Short row reserves nothing (Section 24.4)
        resultsByReqId.set(req.id, {
          id: req.id,
          item_id: itemId,
          status: 'Short',
          allocated_qty: round3(Math.max(0, balance)),
          short_qty: round3(Math.max(0, remaining - Math.max(0, balance))),
          receipt_used_id: null,
        });
      }
    }

    // 28-day daily projection (Section 11.1 & 11.2)
    const dailyRcpts = new Map<string, number>();
    let totalIncoming = 0;
    let incoming28 = 0;
    for (const rc of itemRcpts) {
      const q = Math.max(0, Number(rc.qty || 0));
      totalIncoming = round3(totalIncoming + q);
      if (rc.expected_date <= day28) incoming28 = round3(incoming28 + q);
      const bucket = rc.expected_date < params.today ? params.today : rc.expected_date;
      dailyRcpts.set(bucket, round3((dailyRcpts.get(bucket) || 0) + q));
    }
    const dailyReqs = new Map<string, number>();
    for (const req of itemReqs) {
      if (req.supply === 'Earlier step') continue;
      const rem = Math.max(0, round3(Number(req.required_qty || 0) - Number(req.issued_qty || 0)));
      if (rem <= 0) continue;
      const needDate = req.needed_by
        ? (req.needed_by.length === 10 ? req.needed_by : toIstDateOnly(new Date(req.needed_by)))
        : params.today;
      const bucket = needDate < params.today ? params.today : needDate;
      dailyReqs.set(bucket, round3((dailyReqs.get(bucket) || 0) + rem));
    }

    const projectionDays: ItemProjectionSummary['projection_days'] = [];
    let running = onHand;
    let firstShortageDate: string | null = null;
    for (let d = 0; d < 28; d++) {
      const date = addDaysIso(params.today, d);
      const opening = round3(running);
      const receipts = round3(dailyRcpts.get(date) || 0);
      const requirements = round3(dailyReqs.get(date) || 0);
      const closing = round3(opening + receipts - requirements);
      projectionDays.push({ date, opening, receipts, requirements, closing });
      if (closing < 0 && firstShortageDate === null) firstShortageDate = date;
      running = closing;
    }

    const avgDaily28 = reqNext28 / 28;
    const daysOfCover = avgDaily28 > 0 ? Math.round((onHand / avgDaily28) * 10) / 10 : null;
    const projected28d = round3(onHand + incoming28 - reqNext28);
    const status: 'Short' | 'At risk' | 'OK' =
      firstShortageDate !== null
        ? 'Short'
        : daysOfCover !== null && daysOfCover < lowCoverDays
          ? 'At risk'
          : 'OK';

    // Note: addedIncomingTotal used to keep lint clear for tracking receipt consumption
    void addedIncomingTotal;

    summaryByItem.set(itemId, {
      item_id: itemId,
      on_hand: round3(onHand),
      reserved: round3(reserved),
      available: round3(onHand - reserved),
      incoming: round3(totalIncoming),
      required_next_7: round3(reqNext7),
      required_next_28: round3(reqNext28),
      projected_28d: projected28d,
      first_shortage_date: firstShortageDate,
      days_of_cover: daysOfCover,
      status,
      projection_days: projectionDays,
    });
  }

  return { resultsByReqId, summaryByItem };
}

// ============================================================
// 2. R7 Named-Mode Operator Validation & Replacements (Section 12.1 & 12.3)
// ============================================================
export interface NamedEmployeeCandidate {
  id: string;
  name: string;
  status: string;
  calendar_id: string;
  skills: Array<{ skill_id: string; skill_name: string; level: number }>;
  leaves: Array<{ from_date: string; to_date: string; leave_type: string }>;
  shift_windows?: Array<{ weekday: number; start_min: number; end_min: number }>;
  busy_ranges: Array<{ start_ms: number; end_ms: number; operation_id?: string }>;
  booked_hours_in_range: number;
}

export function validateNamedAssignmentR7(params: {
  employee: NamedEmployeeCandidate;
  requiredSkillId: string;
  requiredSkillName: string;
  minSkillLevel: number;
  role: 'Operator' | 'Helper';
  opStartMs: number;
  opEndMs: number;
  ignoreOperationId?: string;
}): { ok: true } | { ok: false; code: 'R7'; reason: string; message: string } {
  const emp = params.employee;
  if (emp.status !== 'Active') {
    return {
      ok: false,
      code: 'R7',
      reason: 'inactive',
      message: `${emp.name} is inactive and cannot be assigned.`,
    };
  }

  // Skill check (for Operator role, level must meet minSkillLevel; Helper needs skill >= 1 if specified)
  const sk = emp.skills.find((s) => s.skill_id === params.requiredSkillId);
  const neededLvl = params.role === 'Helper' ? 1 : Math.max(1, params.minSkillLevel);
  if (!sk || sk.level < neededLvl) {
    return {
      ok: false,
      code: 'R7',
      reason: 'skill',
      message: MOVE_MESSAGES.R7(params.requiredSkillName, neededLvl, 1),
    };
  }

  // Leave check (IST calendar dates spanned by [opStartMs, opEndMs))
  const startDate = toIstDateOnly(new Date(params.opStartMs));
  const endDate = toIstDateOnly(new Date(Math.max(params.opStartMs, params.opEndMs - 1000)));
  const leaveHit = emp.leaves.find((l) => l.from_date <= endDate && l.to_date >= startDate);
  if (leaveHit) {
    return {
      ok: false,
      code: 'R7',
      reason: 'leave',
      message: `${emp.name} is on ${leaveHit.leave_type} (${leaveHit.from_date} to ${leaveHit.to_date}). ${MOVE_MESSAGES.R7(params.requiredSkillName, neededLvl, 1)}`,
    };
  }

  // Shift window check (if shift definitions supplied)
  if (emp.shift_windows && emp.shift_windows.length > 0) {
    const startIst = new Date(params.opStartMs + 330 * 60_000);
    const wd = startIst.getUTCDay();
    const minOfDay = startIst.getUTCHours() * 60 + startIst.getUTCMinutes();
    const fitsAny = emp.shift_windows.some((sw) => {
      if (sw.weekday !== wd) return false;
      if (sw.end_min > sw.start_min) {
        return minOfDay >= sw.start_min && minOfDay < sw.end_min;
      }
      // Overnight shift
      return minOfDay >= sw.start_min || minOfDay < sw.end_min;
    });
    if (!fitsAny) {
      return {
        ok: false,
        code: 'R7',
        reason: 'shift',
        message: `${emp.name} is outside their shift calendar at this time. ${MOVE_MESSAGES.R7(params.requiredSkillName, neededLvl, 1)}`,
      };
    }
  }

  // Overlap check
  const overlap = emp.busy_ranges.some(
    (b) =>
      !(params.ignoreOperationId && b.operation_id === params.ignoreOperationId) &&
      params.opStartMs < b.end_ms &&
      params.opEndMs > b.start_ms,
  );
  if (overlap) {
    return {
      ok: false,
      code: 'R7',
      reason: 'overlap',
      message: `${emp.name} already has an overlapping assignment at this time. ${MOVE_MESSAGES.R7(params.requiredSkillName, neededLvl, 1)}`,
    };
  }

  return { ok: true };
}

/**
 * Section 12.3 Find replacements: picks the eligible operator with the fewest booked hours in range.
 */
export function pickReplacementOperatorR7(params: {
  employees: NamedEmployeeCandidate[];
  excludeEmployeeId: string;
  requiredSkillId: string;
  requiredSkillName: string;
  minSkillLevel: number;
  role: 'Operator' | 'Helper';
  opStartMs: number;
  opEndMs: number;
}): NamedEmployeeCandidate | null {
  const eligible = params.employees
    .filter((e) => e.id !== params.excludeEmployeeId)
    .filter(
      (e) =>
        validateNamedAssignmentR7({
          employee: e,
          requiredSkillId: params.requiredSkillId,
          requiredSkillName: params.requiredSkillName,
          minSkillLevel: params.minSkillLevel,
          role: params.role,
          opStartMs: params.opStartMs,
          opEndMs: params.opEndMs,
        }).ok,
    )
    .sort((a, b) => a.booked_hours_in_range - b.booked_hours_in_range || a.name.localeCompare(b.name));
  return eligible[0] || null;
}

// ============================================================
// 3. T70 Crew Waiting vs Productive Load Split (Section 23.7 / 12.4)
// ============================================================
export function computeCrewLoadSplit(productiveMin: number, waitingMin: number): {
  productive_min: number;
  waiting_min: number;
  crew_booked_min: number;
  utilisation_min: number;
  waiting_share_pct: number;
} {
  const prod = Math.max(0, Math.round(productiveMin));
  const wait = Math.max(0, Math.round(waitingMin));
  const total = prod + wait;
  return {
    productive_min: prod,
    waiting_min: wait,
    crew_booked_min: total,
    utilisation_min: prod, // Utilisation & OEE count productive minutes only (T70)
    waiting_share_pct: total > 0 ? Math.round((wait / total) * 1000) / 10 : 0,
  };
}

// ============================================================
// 4. Section 25.4 Campaign Setup (R22, D32, D33, D38)
// ============================================================
export interface CampaignOpInput {
  id: string;
  item_code: string;
  step_code: string;
  setup_family: string | null;
  setup_min: number;
  repeat_setup_min: number;
}

export function computeCampaignSetups(
  ops: CampaignOpInput[],
  setupByFamily: boolean,
): { setupAppliedMin: number[]; totalSetupMin: number; baselineSetupMin: number; savedMin: number } {
  const setupAppliedMin: number[] = [];
  let totalSetupMin = 0;
  let baselineSetupMin = 0;
  for (let i = 0; i < ops.length; i++) {
    const cur = ops[i];
    const prev = i > 0 ? ops[i - 1] : null;
    baselineSetupMin += Math.max(0, cur.setup_min);
    let sameCampaign = false;
    if (prev) {
      if (setupByFamily) {
        sameCampaign = Boolean(cur.setup_family && prev.setup_family && cur.setup_family === prev.setup_family);
      } else {
        sameCampaign = cur.step_code === prev.step_code && cur.item_code === prev.item_code;
      }
    }
    const applied = sameCampaign ? Math.max(0, cur.repeat_setup_min) : Math.max(0, cur.setup_min);
    setupAppliedMin.push(applied);
    totalSetupMin += applied;
  }
  return {
    setupAppliedMin,
    totalSetupMin,
    baselineSetupMin,
    savedMin: Math.max(0, baselineSetupMin - totalSetupMin),
  };
}

// ============================================================
// 5. Section 26.2 Constraint Designation & 26.6 Buffer Zones
// ============================================================
export interface ResourceLoadMetric {
  resource_key: string;
  resource_name: string;
  resource_type: 'Machine group' | 'Skill';
  available_min: number;
  required_min: number;
  load_pct: number;
  status: 'Constraint' | 'Near-constraint' | 'OK';
}

export function designateConstraint(params: {
  mode: 'Auto' | 'Pinned';
  pinnedResourceKey?: string | null;
  constraintLoadThresholdPct?: number;
  nearConstraintLoadPct?: number;
  resources: Array<{
    resource_key: string;
    resource_name: string;
    resource_type: 'Machine group' | 'Skill';
    available_min: number;
    required_min: number;
  }>;
}): {
  constraint: ResourceLoadMetric | null;
  rows: ResourceLoadMetric[];
  banner: string;
} {
  const cThresh = params.constraintLoadThresholdPct ?? 90;
  const nearThresh = params.nearConstraintLoadPct ?? 80;

  const computed: ResourceLoadMetric[] = params.resources.map((r) => {
    const loadPct = r.available_min > 0
      ? Math.round((r.required_min / r.available_min) * 1000) / 10
      : r.required_min > 0 ? 999 : 0;
    return { ...r, load_pct: loadPct, status: 'OK' };
  });

  let constraint: ResourceLoadMetric | null = null;
  if (params.mode === 'Pinned' && params.pinnedResourceKey) {
    constraint = computed.find((x) => x.resource_key === params.pinnedResourceKey) || null;
  } else {
    const sorted = [...computed].sort((a, b) => b.load_pct - a.load_pct || a.resource_name.localeCompare(b.resource_name));
    if (sorted[0] && sorted[0].load_pct >= cThresh) {
      constraint = sorted[0];
    }
  }

  for (const row of computed) {
    if (constraint && row.resource_key === constraint.resource_key) {
      row.status = 'Constraint';
    } else if (row.load_pct >= nearThresh) {
      row.status = 'Near-constraint';
    } else {
      row.status = 'OK';
    }
  }

  const banner = !constraint
    ? 'No constraint'
    : params.mode === 'Pinned'
      ? `Pinned constraint: ${constraint.resource_name} (${Math.round(constraint.load_pct)}%)`
      : `Constraint: ${constraint.resource_name} (${Math.round(constraint.load_pct)}%)`;

  return { constraint, rows: computed, banner };
}

export function classifyBufferZone(
  penetrationPct: number,
  yellowPct = 33,
  redPct = 67,
): 'Green' | 'Yellow' | 'Red' {
  if (penetrationPct >= redPct) return 'Red';
  if (penetrationPct >= yellowPct) return 'Yellow';
  return 'Green';
}

// ============================================================
// 6. Section 18.1 Exact Alert Message Templates (A01–A23)
// ============================================================
export const ALERT_MESSAGES = {
  A01: (orderNo: string, daysLate: number) =>
    `Order ${orderNo} is predicted to finish ${daysLate} days after its due date.`,
  A02: (orderNo: string, firstReason: string) =>
    `Order ${orderNo} is at risk: ${firstReason}.`,
  A03: (op: string, machine: string, qty: number, uom: string, item: string, at: string, avail: number) =>
    `Operation ${op} on ${machine} needs ${qty} ${uom} of ${item} at ${at}. ${avail} available.`,
  A03Stage: (orderNo: string, batchNo: number, stepName: string, qty: number, uom: string, by: string) =>
    `Short for ${orderNo} batch ${batchNo} step ${stepName}: needs ${qty} ${uom} by ${by}.`,
  A04: (op: string, machine: string, at: string, have: number, need: number) =>
    `Operation ${op} on ${machine} at ${at} has ${have} of ${need} operators.`,
  A05: (machineName: string, reason: string) =>
    `Machine ${machineName} is down: ${reason}.`,
  A06: (op: string, machine: string, time: string) =>
    `Operation ${op} on ${machine} should have started at ${time}.`,
  A07: (op: string, machine: string, pct: number) =>
    `Operation ${op} on ${machine} is running ${pct} percent over plan.`,
  A08: (user: string, op: string, ruleMessage: string) =>
    `${user} forced ${op} despite: ${ruleMessage}.`,
  A09: (user: string, op: string, reason: string) =>
    `${user} moved ${op} inside the frozen window. Reason: ${reason}.`,
  A10: (orderNo: string, lineNo: number, days: number) =>
    `Order ${orderNo} line ${lineNo} has waited ${days} days for despatch.`,
  A11: (qty: number, uom: string, item: string, jobNo: string, days: number) =>
    `${qty} ${uom} of ${item} issued for ${jobNo} is idle for ${days} days.`,
  A12: (item: string, days: number) =>
    `${item} has ${days} days of cover.`,
  A13: (importName: string, rejectedCount: number) =>
    `Import ${importName}: ${rejectedCount} rows were rejected.`,
  A14: (error: string) =>
    `ERP sync failed: ${error}.`,
  A15: (employee: string, type: string, op: string, note: string) =>
    `${employee} reported ${type} on ${op}: ${note}.`,
  A16: (machine: string, reason: string) =>
    `Constraint ${machine} is idle: ${reason}.`,
  A17: (batchCode: string, penetrationPct: number) =>
    `Batch ${batchCode} is in the red zone: ${penetrationPct} percent of its buffer is used.`,
  A18: (name: string, overloadHours: number) =>
    `The constraint ${name} is overloaded by ${overloadHours} hours.`,
  A19: (oldName: string, newName: string) =>
    `The constraint moved from ${oldName} to ${newName}.`,
  A20: (step: string, batch: string, time: string) =>
    `Output of ${step} for ${batch} was not recorded for the shift ending ${time}.`,
  A21: (orderNo: string, status: string) =>
    `Hold on order ${orderNo} ended. Status is back to ${status}.`,
  A22: (orderNo: string, date: string) =>
    `Hold on order ${orderNo} ends on ${date}.`,
  A23: (orderNo: string, lineNo: number, kind: 'BOM' | 'route', days: number) =>
    `Order ${orderNo} line ${lineNo} has been waiting for its ${kind} for ${days} days.`,
};

/**
 * Section 18.1 Notified roles per alert code (A01–A23).
 * Admin always receives all alerts for oversight; A13 is scoped to the user who ran the import.
 */
export const ALERT_NOTIFIED_ROLES: Record<string, string[]> = {
  A01: ['Planner', 'Sales'],
  A02: ['Planner'],
  A03: ['Planner', 'Purchase', 'Store'],
  A04: ['Planner', 'Supervisor'],
  A05: ['Planner', 'Supervisor'],
  A06: ['Supervisor'],
  A07: ['Supervisor', 'Planner'],
  A08: ['Planner'],
  A09: ['Planner'],
  A10: ['Store', 'Planner'],
  A11: ['Store', 'Planner', 'Finance'],
  A12: ['Purchase', 'Store'],
  A13: [], // scoped to importing user (created_by)
  A14: ['Admin'],
  A15: ['Supervisor', 'Planner'],
  A16: ['Planner', 'Supervisor'],
  A17: ['Planner', 'Sales'],
  A18: ['Planner'],
  A19: ['Planner', 'Mgmt'],
  A20: ['Supervisor'],
  A21: ['Planner', 'Sales'],
  A22: ['Planner', 'Sales'],
  A23: ['Planner', 'Sales'],
};

export function canUserSeeAlert(params: {
  alertType: string;
  userRole: string;
  userId: string;
  createdBy?: string | null;
}): boolean {
  if (params.userRole === 'Admin') return true;
  if (params.alertType === 'A13') {
    return Boolean(params.createdBy && params.createdBy === params.userId);
  }
  const roles = ALERT_NOTIFIED_ROLES[params.alertType];
  if (!roles || roles.length === 0) return true;
  return roles.includes(params.userRole);
}

