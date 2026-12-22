/**
 * Pure Stage 3 domain helpers for orders, lifecycle transitions, batches (R15, T35),
 * stage-wise quantity flow (24.2, D31), material requirements (24.3), hold validation (T52),
 * plan state derivation (30.3), and order import row validation (10.3).
 */

export type OrderStatus =
  | 'Draft'
  | 'Confirmed'
  | 'On hold'
  | 'Released'
  | 'In production'
  | 'Ready to despatch'
  | 'Completed'
  | 'Partly despatched'
  | 'Despatched'
  | 'Closed'
  | 'Cancelled';

export type DeliveryMode = 'Single' | 'Fixed batch size' | 'Number of batches' | 'Custom schedule';
export type PlanState = 'not_planned' | 'partly_planned' | 'planned' | 'no_operations';
export type HoldReason =
  | 'customer_request'
  | 'payment_pending'
  | 'drawing_awaited'
  | 'material_awaited'
  | 'other';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WHOLE_UNIT_UOMS = new Set(['nos', 'set']);

/** Format ISO date or Date as '15-Dec-2026' in IST (UTC+5:30). */
export function formatIstShortDate(value: Date | string): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    const [y, m, d] = value.split('-').map(Number);
    return `${String(d).padStart(2, '0')}-${MONTHS[m - 1]}-${y}`;
  }
  const dt = value instanceof Date ? value : new Date(value);
  const ist = new Date(dt.getTime() + 330 * 60_000);
  const d = ist.getUTCDate();
  const m = ist.getUTCMonth();
  const y = ist.getUTCFullYear();
  return `${String(d).padStart(2, '0')}-${MONTHS[m]}-${y}`;
}

/** Return IST YYYY-MM-DD date string for a Date. */
export function toIstDateOnly(value: Date | string): string {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const dt = value instanceof Date ? value : new Date(value);
  const ist = new Date(dt.getTime() + 330 * 60_000);
  return ist.toISOString().slice(0, 10);
}

/** Add signed calendar days to a YYYY-MM-DD string (UTC-safe, no DST drift). */
export function addDaysIso(dateStr: string, days: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  return dt.toISOString().slice(0, 10);
}

/** Round quantity UP per Section 24.2: whole units for nos/set, 3 decimals for kg/m/sqm/ltr. */
export function roundUpQty(qty: number, uom: string): number {
  const u = (uom || '').toLowerCase();
  if (WHOLE_UNIT_UOMS.has(u)) {
    return Math.ceil(qty - 1e-9);
  }
  return Math.ceil(qty * 1000 - 1e-9) / 1000;
}

/**
 * Exact Section 5.1 + 30.3 Order Status transition validator.
 * Returns exact refusal message: 'This order cannot move from <current> to <requested>.'
 */
const ALLOWED_ORDER_MOVES: Record<string, string[]> = {
  Draft: ['Confirmed', 'On hold', 'Cancelled'],
  Confirmed: ['Released', 'On hold', 'Cancelled'],
  Released: ['In production', 'On hold', 'Cancelled'],
  'In production': ['Ready to despatch', 'Completed', 'On hold'],
  'Ready to despatch': ['Partly despatched', 'Despatched'],
  Completed: ['Partly despatched', 'Despatched'],
  'Partly despatched': ['Despatched'],
  Despatched: ['Closed'],
  Closed: [],
  Cancelled: [],
};

export function canTransitionOrderStatus(
  from: string,
  to: string,
  statusBeforeHold?: string | null,
): { ok: true } | { ok: false; message: string } {
  if (from === 'On hold') {
    const allowedFromHold = new Set<string>(['Cancelled']);
    if (statusBeforeHold) allowedFromHold.add(statusBeforeHold);
    if (allowedFromHold.has(to)) return { ok: true };
    return { ok: false, message: `This order cannot move from ${from} to ${to}.` };
  }
  const allowed = ALLOWED_ORDER_MOVES[from] || [];
  if (allowed.includes(to)) return { ok: true };
  return { ok: false, message: `This order cannot move from ${from} to ${to}.` };
}

/** Section 30.4.4 / T52 Hold request validator. */
export function validateHoldRequest(
  req: {
    reason: string;
    note?: string | null;
    hold_until?: string | Date | null;
  },
  now: Date = new Date(),
): { ok: true; holdUntilDate: Date | null } | { ok: false; code: 'hold_date' | 'reason_required'; message: string } {
  const validReasons = new Set<string>([
    'customer_request',
    'payment_pending',
    'drawing_awaited',
    'material_awaited',
    'other',
  ]);
  if (!validReasons.has(req.reason)) {
    return { ok: false, code: 'reason_required', message: 'Please choose a valid hold reason.' };
  }
  if (req.reason === 'other' && !(req.note || '').trim()) {
    return { ok: false, code: 'reason_required', message: 'Note is required when reason is Other.' };
  }
  if (req.hold_until === null || req.hold_until === undefined || req.hold_until === '') {
    return { ok: true, holdUntilDate: null };
  }
  const dt = req.hold_until instanceof Date ? req.hold_until : new Date(req.hold_until);
  if (Number.isNaN(dt.getTime())) {
    return { ok: false, code: 'hold_date', message: 'Hold until must be after now and within 365 days.' };
  }
  const diffMs = dt.getTime() - now.getTime();
  const maxMs = 365 * 86_400_000;
  if (diffMs <= 0 || diffMs > maxMs) {
    return { ok: false, code: 'hold_date', message: 'Hold until must be after now and within 365 days.' };
  }
  return { ok: true, holdUntilDate: dt };
}

/** Section 30.3 Plan State derivation. */
export function derivePlanState(
  isRoutePending: boolean,
  ops: { status: string; hasSchedule: boolean }[],
): PlanState {
  if (isRoutePending || ops.length === 0) return isRoutePending ? 'no_operations' : 'not_planned';
  const activeOps = ops.filter((o) => o.status !== 'Cancelled');
  if (activeOps.length === 0) return 'not_planned';
  const plannedCount = activeOps.filter(
    (o) =>
      o.hasSchedule ||
      o.status === 'Scheduled' ||
      o.status === 'Ready' ||
      o.status === 'Running' ||
      o.status === 'Paused' ||
      o.status === 'Completed',
  ).length;
  if (plannedCount === 0) return 'not_planned';
  if (plannedCount < activeOps.length) return 'partly_planned';
  return 'planned';
}

export function formatHoldChipText(holdUntil: Date | string | null | undefined): string {
  if (!holdUntil) return 'On hold (no end date)';
  return `On hold till ${formatIstShortDate(holdUntil)}`;
}

/**
 * Section 25.2 / 25.3 Batch generation (T35).
 */
export interface BatchDraft {
  batch_no: number;
  qty: number;
  due_date: string; // YYYY-MM-DD
}

export function generateBatches(params: {
  lineQty: number;
  uom: string;
  lineDueDate: string; // YYYY-MM-DD
  mode: DeliveryMode;
  batchSize?: number | null;
  batchCount?: number | null;
  daysBetween?: number;
  minBatchQty?: number | null;
  mergeSmallLast?: boolean;
}): BatchDraft[] {
  const { lineQty, uom, lineDueDate, mode } = params;
  const daysBetween = Math.max(0, Math.floor(params.daysBetween ?? 7));
  const mergeSmallLast = params.mergeSmallLast !== false;
  const minBatch = params.minBatchQty && params.minBatchQty > 0 ? params.minBatchQty : 0;
  const isWhole = WHOLE_UNIT_UOMS.has((uom || '').toLowerCase());

  if (mode === 'Single') {
    return [{ batch_no: 1, qty: lineQty, due_date: lineDueDate }];
  }

  let qtys: number[] = [];
  if (mode === 'Fixed batch size') {
    const size = Number(params.batchSize || 0);
    if (size <= 0) return [{ batch_no: 1, qty: lineQty, due_date: lineDueDate }];
    let rem = lineQty;
    while (rem > 1e-9) {
      const q = Math.min(size, rem);
      qtys.push(isWhole ? Math.round(q) : Math.round(q * 1000) / 1000);
      rem -= q;
    }
    if (mergeSmallLast && qtys.length >= 2 && minBatch > 0 && qtys[qtys.length - 1] < minBatch - 1e-9) {
      const small = qtys.pop()!;
      qtys[qtys.length - 1] = Math.round((qtys[qtys.length - 1] + small) * 1000) / 1000;
    }
  } else if (mode === 'Number of batches') {
    const count = Math.max(1, Math.min(100, Math.floor(Number(params.batchCount || 1))));
    const base = isWhole ? Math.ceil(lineQty / count - 1e-9) : Math.ceil((lineQty / count) * 1000 - 1e-9) / 1000;
    let rem = lineQty;
    for (let i = 0; i < count; i++) {
      if (i === count - 1) {
        if (rem > 1e-9) qtys.push(isWhole ? Math.round(rem) : Math.round(rem * 1000) / 1000);
      } else {
        const q = Math.min(base, rem);
        if (q > 1e-9) qtys.push(q);
        rem -= q;
      }
    }
    if (mergeSmallLast && qtys.length >= 2 && minBatch > 0 && qtys[qtys.length - 1] < minBatch - 1e-9) {
      const small = qtys.pop()!;
      qtys[qtys.length - 1] = Math.round((qtys[qtys.length - 1] + small) * 1000) / 1000;
    }
  } else {
    qtys = [lineQty];
  }

  return qtys.map((qty, idx) => ({
    batch_no: idx + 1,
    qty,
    due_date: addDaysIso(lineDueDate, -daysBetween * (qtys.length - 1 - idx)),
  }));
}

/**
 * Exact Section 25.2 / 25.3 / R15 batch validation messages.
 */
export function validateBatches(
  batches: BatchDraft[],
  lineQty: number,
  minBatchQty?: number | null,
): string[] {
  const errors: string[] = [];
  if (batches.length === 0) {
    errors.push(`Batch quantities must add up to ${lineQty}. Now 0.`);
    return errors;
  }
  const total = Math.round(batches.reduce((s, b) => s + Number(b.qty || 0), 0) * 1000) / 1000;
  const expected = Math.round(Number(lineQty) * 1000) / 1000;
  if (Math.abs(total - expected) > 1e-6) {
    errors.push(`Batch quantities must add up to ${expected}. Now ${total}.`);
  }
  const minB = minBatchQty && minBatchQty > 0 ? Number(minBatchQty) : 0;
  // R15: single batch is exempt from min_batch_qty (Section 25.2).
  if (batches.length > 1 && minB > 0) {
    for (const b of batches) {
      if (Number(b.qty) < minB - 1e-9) {
        errors.push(`Batch ${b.batch_no} is smaller than the minimum batch ${minB}.`);
      }
    }
  }
  for (const b of batches) {
    if (!(Number(b.qty) > 0)) {
      errors.push(`Batch ${b.batch_no} quantity must be greater than 0.`);
    }
  }
  for (let i = 1; i < batches.length; i++) {
    if (batches[i].due_date < batches[i - 1].due_date) {
      errors.push('Due dates cannot go backwards.');
      break;
    }
  }
  return errors;
}

/**
 * Section 24.2 / D31 full-precision backward quantity flow across a routing network.
 */
export interface FlowStep {
  step_code: string;
  yield_pct: number;
}
export interface FlowLink {
  predecessor_step: string;
  successor_step: string;
  qty_ratio: number;
}
export interface StepQuantityResult {
  step_code: string;
  input_qty_exact: number;
  output_qty_exact: number;
  input_qty: number;
  output_qty: number;
}

export function computeQuantityFlow(
  finishedQty: number,
  uom: string,
  steps: FlowStep[],
  links: FlowLink[],
): Map<string, StepQuantityResult> {
  const stepMap = new Map(steps.map((s) => [s.step_code, s]));
  const outgoing = new Map<string, FlowLink[]>();
  const indeg = new Map<string, number>();
  for (const s of steps) {
    outgoing.set(s.step_code, []);
    indeg.set(s.step_code, 0);
  }
  for (const l of links) {
    if (!stepMap.has(l.predecessor_step) || !stepMap.has(l.successor_step)) continue;
    outgoing.get(l.predecessor_step)!.push(l);
    indeg.set(l.successor_step, (indeg.get(l.successor_step) ?? 0) + 1);
  }

  // Kahn topo order
  const queue = steps.filter((s) => (indeg.get(s.step_code) ?? 0) === 0).map((s) => s.step_code);
  const topo: string[] = [];
  while (queue.length > 0) {
    const u = queue.shift()!;
    topo.push(u);
    for (const l of outgoing.get(u) || []) {
      const next = (indeg.get(l.successor_step) ?? 1) - 1;
      indeg.set(l.successor_step, next);
      if (next === 0) queue.push(l.successor_step);
    }
  }
  // Include any remaining steps if graph wasn't fully traversed
  for (const s of steps) {
    if (!topo.includes(s.step_code)) topo.push(s.step_code);
  }

  const out = new Map<string, StepQuantityResult>();
  for (let i = topo.length - 1; i >= 0; i--) {
    const code = topo[i];
    const s = stepMap.get(code)!;
    const outs = outgoing.get(code) || [];
    const outputExact =
      outs.length === 0
        ? finishedQty
        : outs.reduce((sum, l) => sum + (out.get(l.successor_step)?.input_qty_exact ?? finishedQty) * Number(l.qty_ratio || 1), 0);
    const y = Math.max(0.0001, Number(s.yield_pct || 100) / 100);
    const inputExact = outputExact / y;
    out.set(code, {
      step_code: code,
      input_qty_exact: inputExact,
      output_qty_exact: outputExact,
      input_qty: roundUpQty(inputExact, uom),
      output_qty: roundUpQty(outputExact, uom),
    });
  }
  return out;
}

/** Section 24.3 material requirement calculation per batch & BOM line. */
export function computeMaterialRequirementQty(
  stepInputQty: number,
  qtyPerUnit: number,
  scrapPct: number,
  materialUom: string,
): number {
  const raw = stepInputQty * qtyPerUnit * (1 + (scrapPct || 0) / 100);
  return roundUpQty(raw, materialUom);
}

/** Section 10.3 Order import row validation with exact spec error messages. */
export interface OrderImportRowInput {
  customer_code: string;
  customer_po_no?: string;
  order_date: string;
  priority?: string;
  item_code: string;
  qty: number;
  due_date: string;
  unit_price?: number | null;
  advance_received?: number | null;
}

export function validateOrderImportRow(
  row: OrderImportRowInput,
  customerCodes: Set<string>,
  itemCodes: Set<string>,
): string[] {
  const errs: string[] = [];
  if (!row.customer_code || !customerCodes.has(row.customer_code.trim().toUpperCase())) {
    errs.push('Unknown customer code');
  }
  if (!row.item_code || !itemCodes.has(row.item_code.trim().toUpperCase())) {
    errs.push('Unknown item code');
  }
  if (!(Number(row.qty) > 0)) {
    errs.push('Quantity must be greater than 0');
  }
  if (row.order_date && row.due_date && row.due_date < row.order_date) {
    errs.push('Due date before order date');
  }
  return errs;
}

export function formatOrderNumber(year: number, seq: number): string {
  return `ORD-${year}-${String(seq).padStart(4, '0')}`;
}

/** Section 30.4.3: expected date on pending flags cannot be in the past (IST today). */
export function validatePendingExpectedDate(
  expectedDate: string | null | undefined,
  now: Date = new Date(),
): { ok: true } | { ok: false; message: string } {
  if (!expectedDate) return { ok: true };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(expectedDate)) {
    return { ok: false, message: 'Expected date must be a valid YYYY-MM-DD date.' };
  }
  const todayIst = toIstDateOnly(now);
  if (expectedDate < todayIst) {
    return { ok: false, message: 'Expected date cannot be in the past.' };
  }
  return { ok: true };
}

/**
 * Section 10.2 status-based editing rule for orders.
 * - Draft: all fields editable.
 * - Confirmed / Released: only priority, remarks, customer_po_no, advance_received_paise, and line due_date.
 * - Later statuses: read-only.
 */
export interface OrderSnapshotForEditCheck {
  status: string;
  customer_id: string;
  order_date: string;
  division_id: string;
  order_type: string;
  lines: { id: string; item_id: string; qty: number; unit_price_paise: number | null }[];
}

export interface OrderPatchForEditCheck {
  customer_id?: string;
  order_date?: string;
  division_id?: string;
  order_type?: string;
  lines?: { id?: string; item_id: string; qty: number; unit_price_paise?: number | null }[];
}

export function checkOrderEditableFields(
  current: OrderSnapshotForEditCheck,
  patch: OrderPatchForEditCheck,
): { ok: true } | { ok: false; message: string } {
  if (current.status === 'Draft') return { ok: true };
  if (!['Confirmed', 'Released', 'On hold'].includes(current.status)) {
    return { ok: false, message: `Orders in status ${current.status} cannot be edited.` };
  }
  if (patch.customer_id && patch.customer_id !== current.customer_id) {
    return { ok: false, message: `Customer cannot be changed while order is ${current.status}.` };
  }
  if (patch.order_date && patch.order_date !== current.order_date) {
    return { ok: false, message: `Order date cannot be changed while order is ${current.status}.` };
  }
  if (patch.division_id && patch.division_id !== current.division_id) {
    return { ok: false, message: `Division cannot be changed while order is ${current.status}.` };
  }
  if (patch.order_type && patch.order_type !== current.order_type) {
    return { ok: false, message: `Order type cannot be changed while order is ${current.status}.` };
  }
  if (patch.lines) {
    if (patch.lines.length !== current.lines.length) {
      return { ok: false, message: `Lines cannot be added or removed while order is ${current.status}.` };
    }
    const byId = new Map(current.lines.map((l) => [l.id, l]));
    for (const pl of patch.lines) {
      if (!pl.id || !byId.has(pl.id)) {
        return { ok: false, message: `Lines cannot be added or removed while order is ${current.status}.` };
      }
      const cl = byId.get(pl.id)!;
      if (pl.item_id !== cl.item_id) {
        return { ok: false, message: `Line items cannot be changed while order is ${current.status}.` };
      }
      if (Math.abs(Number(pl.qty) - Number(cl.qty)) > 1e-6) {
        return { ok: false, message: `Line quantities cannot be changed while order is ${current.status}.` };
      }
      const nextPrice = pl.unit_price_paise ?? null;
      const curPrice = cl.unit_price_paise ?? null;
      if (nextPrice !== curPrice) {
        return { ok: false, message: `Line prices cannot be changed while order is ${current.status}.` };
      }
    }
  }
  return { ok: true };
}

/** Section 24.1 informational notices for routing steps with no BOM materials. */
export function computeBomInfoWarnings(
  steps: { step_code: string }[],
  bomLines: { step_code: string }[],
): string[] {
  const used = new Set(bomLines.map((b) => (b.step_code || '').trim().toUpperCase()).filter(Boolean));
  return steps
    .filter((s) => !used.has((s.step_code || '').trim().toUpperCase()))
    .map((s) => `Step ${s.step_code} has no material.`);
}

/** Section 10.1 derived order health and days to due. */
export function deriveOrderHealth(
  status: string,
  firstDueDate: string | null,
  predictedFinish: string | null,
  todayIst: string = toIstDateOnly(new Date()),
): { health: 'Late' | 'At risk' | 'On track' | '—'; days_to_due: number | null } {
  if (!firstDueDate || ['Closed', 'Cancelled', 'Despatched'].includes(status)) {
    return { health: '—', days_to_due: null };
  }
  const [y1, m1, d1] = todayIst.split('-').map(Number);
  const [y2, m2, d2] = firstDueDate.split('-').map(Number);
  const daysToDue = Math.round((Date.UTC(y2, m2 - 1, d2) - Date.UTC(y1, m1 - 1, d1)) / 86_400_000);
  if (daysToDue < 0 || (predictedFinish && predictedFinish > firstDueDate)) {
    return { health: 'Late', days_to_due: daysToDue };
  }
  if (daysToDue <= 3) {
    return { health: 'At risk', days_to_due: daysToDue };
  }
  return { health: 'On track', days_to_due: daysToDue };
}

