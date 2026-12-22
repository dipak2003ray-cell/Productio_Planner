/**
 * Pure Stage 4 shared domain helpers:
 * - Exact Section 7.5 validation messages for drag-and-drop & proposals
 * - Shared schedule-move validator (calls engine calendar logic)
 * - Section 27.5 / T41 shift target calculator (exact sum across shifts)
 * - Section 30.8 / R27 available-to-plan filter (T53)
 * - Section 30.8 / R28 'Why here' templates (T54)
 * - Exact formatting for IST date/time display in messages
 */

import { formatIstShortDate, toIstDateOnly } from './orders.js';

export function formatIstDateTimeShort(isoOrDate: string | Date): string {
  const dt = isoOrDate instanceof Date ? isoOrDate : new Date(isoOrDate);
  if (Number.isNaN(dt.getTime())) return String(isoOrDate);
  const ist = new Date(dt.getTime() + 330 * 60_000);
  const datePart = formatIstShortDate(dt);
  const hh = String(ist.getUTCHours()).padStart(2, '0');
  const mm = String(ist.getUTCMinutes()).padStart(2, '0');
  return `${datePart} ${hh}:${mm}`;
}

export function snapToMinutes(dt: Date, snapMinutes: number, mode: 'floor' | 'round' | 'ceil' = 'round'): Date {
  const s = Math.max(1, snapMinutes || 15) * 60_000;
  const ms = dt.getTime();
  const snapped = mode === 'floor' ? Math.floor(ms / s) * s : mode === 'ceil' ? Math.ceil(ms / s) * s : Math.round(ms / s) * s;
  return new Date(snapped);
}

/** Exact Section 7.5 validation messages. */
export const MOVE_MESSAGES = {
  R1a: (prevOpName: string, finishTime: string) =>
    `This operation cannot start before ${prevOpName} finishes at ${finishTime}.`,
  R1b: (prevOpName: string, startTime: string) =>
    `This operation cannot start before ${prevOpName} starts at ${startTime}.`,
  R1c: (prevOpName: string, finishTime: string) =>
    `This operation cannot finish before ${prevOpName} finishes at ${finishTime}.`,
  R1d: (arrivedUnits: number, prevStepName: string, byTime: string, earliestTime: string) =>
    `Only ${arrivedUnits} units of ${prevStepName} will have arrived by ${byTime}. This operation cannot start before ${earliestTime}.`,
  R1f: (prevOpName: string, finishTime: string) =>
    `This operation cannot finish before ${prevOpName} finishes at ${finishTime}.`,
  R1aSucc: (succOpName: string, startTime: string) =>
    `This operation cannot finish after ${succOpName} starts at ${startTime}.`,
  R1bSucc: (succOpName: string, startTime: string) =>
    `This operation cannot start after ${succOpName} starts at ${startTime}.`,
  R1cSucc: (succOpName: string, finishTime: string) =>
    `This operation cannot finish after ${succOpName} finishes at ${finishTime}.`,
  R1dSucc: (arrivedUnits: number, opName: string, succOpName: string, succStartTime: string) =>
    `Only ${arrivedUnits} units of ${opName} will have arrived before ${succOpName} starts at ${succStartTime}. Move ${succOpName} later or start this operation earlier.`,
  R1dTailSucc: (succOpName: string, succFinishTime: string) =>
    `This operation cannot finish after ${succOpName} finishes at ${succFinishTime}.`,
  R1fSucc: (arrivedUnits: number, opName: string, succOpName: string, succStartTime: string) =>
    `Only ${arrivedUnits} units of ${opName} will have arrived before ${succOpName} starts at ${succStartTime}. Move ${succOpName} later or start this operation earlier.`,
  R1fTailSucc: (succOpName: string, succFinishTime: string) =>
    `This operation cannot finish after ${succOpName} finishes at ${succFinishTime}.`,
  R2: (otherOrderNo: string, machineName: string) =>
    `Overlaps ${otherOrderNo} on ${machineName}. Move that one first or choose another time.`,
  R3: (nextWorkingTime: string) =>
    `No working time at the chosen start. The next working time starts at ${nextWorkingTime}.`,
  R5: (neededGroupName: string, machineName: string, actualGroupName: string) =>
    `This operation needs a ${neededGroupName}. ${machineName} is a ${actualGroupName}.`,
  R7: (skillName: string, level: number, shortBy: number) =>
    `Not enough operators with ${skillName} level ${level} at this time. Short by ${shortBy}.`,
  R7Pool: (skillName: string, booked: number, cap: number, shiftCode: string) =>
    `Skill ${skillName} has ${booked} of ${cap} people booked in shift ${shiftCode}.`,
  R8: (itemName: string, needQty: number, uom: string, availQty: number) =>
    `Material short: ${itemName} needs ${needQty} ${uom}, ${availQty} available.`,
  R9: (frozenHours: number) =>
    `This starts inside the frozen window (next ${frozenHours} hours). Ask a Production Supervisor to approve.`,
  R18: () => 'Start time is in the past.',
};

export interface RuleFailure {
  code: 'R1a' | 'R1b' | 'R1c' | 'R1d' | 'R1f' | 'R2' | 'R3' | 'R5' | 'R7' | 'R8' | 'R9' | 'R18';
  message: string;
  soft: boolean;
}

export interface SuccessorLinkCheckInput {
  opName: string;
  opInputQty: number;
  plannedStartMs: number;
  plannedEndMs: number;
  links: Array<{
    id: string;
    succName: string;
    linkType: string;
    lagMin: number;
    transferQty: number | null;
    transferPct: number | null;
    ffLagMin: number | null;
    succStartMs: number | null;
    succEndMs: number | null;
  }>;
}

/**
 * Pure shared validator for outgoing (successor) links R1a–R1f when moving a predecessor operation.
 * Returns the first hard violation found (with exact message), or null if all links hold.
 */
export function checkSuccessorLinkViolations(input: SuccessorLinkCheckInput): {
  code: 'R1a' | 'R1b' | 'R1c' | 'R1d' | 'R1f';
  message: string;
  successorId: string;
} | null {
  const opDurMs = Math.max(60_000, input.plannedEndMs - input.plannedStartMs);
  const opQty = Math.max(1, input.opInputQty || 1);

  for (const lk of input.links) {
    const lagMs = Number(lk.lagMin || 0) * 60_000;
    const sStart = lk.succStartMs;
    const sEnd = lk.succEndMs;

    if (lk.linkType === 'FS' && sStart !== null) {
      if (sStart < input.plannedEndMs + lagMs) {
        return {
          code: 'R1a',
          successorId: lk.id,
          message: MOVE_MESSAGES.R1aSucc(lk.succName, formatIstDateTimeShort(new Date(sStart - lagMs))),
        };
      }
    } else if (lk.linkType === 'SS' && sStart !== null) {
      if (sStart < input.plannedStartMs + lagMs) {
        return {
          code: 'R1b',
          successorId: lk.id,
          message: MOVE_MESSAGES.R1bSucc(lk.succName, formatIstDateTimeShort(new Date(sStart - lagMs))),
        };
      }
    } else if (lk.linkType === 'FF' && sEnd !== null) {
      if (sEnd < input.plannedEndMs + lagMs) {
        return {
          code: 'R1c',
          successorId: lk.id,
          message: MOVE_MESSAGES.R1cSucc(lk.succName, formatIstDateTimeShort(new Date(sEnd - lagMs))),
        };
      }
    } else if (lk.linkType === 'OVERLAP') {
      const tQty = lk.transferQty !== null && lk.transferQty > 0
        ? lk.transferQty
        : lk.transferPct !== null && lk.transferPct > 0
          ? (opQty * lk.transferPct) / 100
          : 1;
      const frac = Math.min(1, Math.max(0, tQty / opQty));
      const minSuccStartMs = input.plannedStartMs + frac * opDurMs + lagMs;
      if (sStart !== null && sStart < minSuccStartMs - 60_000) {
        const arrived = Math.floor((Math.max(0, sStart - lagMs - input.plannedStartMs) / opDurMs) * opQty);
        return {
          code: 'R1d',
          successorId: lk.id,
          message: MOVE_MESSAGES.R1dSucc(arrived, input.opName, lk.succName, formatIstDateTimeShort(new Date(sStart))),
        };
      }
      const tailMs = lk.ffLagMin !== null ? Math.ceil(lk.ffLagMin) * 60_000 : lagMs;
      if (sEnd !== null && sEnd < input.plannedEndMs + tailMs - 60_000) {
        return {
          code: 'R1d',
          successorId: lk.id,
          message: MOVE_MESSAGES.R1dTailSucc(lk.succName, formatIstDateTimeShort(new Date(sEnd - tailMs))),
        };
      }
    } else if (lk.linkType === 'SS_FF') {
      const tQty = lk.transferQty !== null && lk.transferQty > 0
        ? lk.transferQty
        : lk.transferPct !== null && lk.transferPct > 0
          ? (opQty * lk.transferPct) / 100
          : 1;
      const frac = Math.min(1, Math.max(0, tQty / opQty));
      const minSuccStartMs = input.plannedStartMs + frac * opDurMs + lagMs;
      if (sStart !== null && sStart < minSuccStartMs - 60_000) {
        const arrived = Math.floor((Math.max(0, sStart - lagMs - input.plannedStartMs) / opDurMs) * opQty);
        return {
          code: 'R1f',
          successorId: lk.id,
          message: MOVE_MESSAGES.R1fSucc(arrived, input.opName, lk.succName, formatIstDateTimeShort(new Date(sStart))),
        };
      }
      if (lk.ffLagMin !== null && sEnd !== null) {
        const ffMs = Math.ceil(lk.ffLagMin) * 60_000;
        if (sEnd < input.plannedEndMs + ffMs - 60_000) {
          return {
            code: 'R1f',
            successorId: lk.id,
            message: MOVE_MESSAGES.R1fTailSucc(lk.succName, formatIstDateTimeShort(new Date(sEnd - ffMs))),
          };
        }
      }
    }
  }
  return null;
}

/**
 * Shared R27 availability check for Machine by machine mode (Section 30.8 / T53).
 */
export interface R27OpCandidate {
  id: string;
  machine_group_id: string;
  status: string;
  locked: boolean;
  is_frozen: boolean;
  has_actual_start: boolean;
  order_status: string;
  route_pending: boolean;
  all_predecessors_planned_or_done: boolean;
}

export function isOpAvailableForMachine(
  op: R27OpCandidate,
  machineGroupId: string,
  opts: {
    includePlanned?: boolean;
    includeUnplannedPredecessors?: boolean;
    showHeldOrders?: boolean;
  },
): { available: boolean; heldGreyed: boolean } {
  if (op.machine_group_id !== machineGroupId) return { available: false, heldGreyed: false };
  if (op.status === 'Cancelled' || op.route_pending) return { available: false, heldGreyed: false };
  const isHeld = op.order_status === 'On hold';
  if (isHeld) {
    if (!opts.showHeldOrders) return { available: false, heldGreyed: false };
  } else if (!['Confirmed', 'Released', 'In production'].includes(op.order_status)) {
    return { available: false, heldGreyed: false };
  }

  const isUnsched = op.status === 'Unscheduled';
  const isReplannable =
    Boolean(opts.includePlanned) &&
    op.status === 'Scheduled' &&
    !op.locked &&
    !op.is_frozen &&
    !op.has_actual_start;
  if (!isUnsched && !isReplannable) return { available: false, heldGreyed: false };

  if (!op.all_predecessors_planned_or_done && opts.includeUnplannedPredecessors === false) {
    return { available: false, heldGreyed: false };
  }

  return { available: true, heldGreyed: isHeld };
}

/**
 * Section 27.5 / T41: Shift target calculator.
 * Splits an operation's output quantity across overlapping shift windows proportionally
 * to productive working minutes inside each shift. The final shift receives any rounding remainder
 * so targets across all shifts sum exactly to outputQty.
 */
export interface ShiftWindowInput {
  shift_code: string;
  date: string; // YYYY-MM-DD
  start_ms: number;
  end_ms: number;
  /** Working minutes of this op overlapping [start_ms, end_ms]. */
  op_working_min_in_shift: number;
}

export function computeShiftTargets(
  outputQty: number,
  isWholeUnit: boolean,
  shifts: ShiftWindowInput[],
): { shift_code: string; date: string; target: number }[] {
  if (shifts.length === 0) return [];
  const totalMin = shifts.reduce((s, x) => s + Math.max(0, x.op_working_min_in_shift), 0);
  if (totalMin <= 0) {
    return shifts.map((s, i) => ({
      shift_code: s.shift_code,
      date: s.date,
      target: i === shifts.length - 1 ? outputQty : 0,
    }));
  }
  const results: { shift_code: string; date: string; target: number }[] = [];
  let allocated = 0;
  for (let i = 0; i < shifts.length; i++) {
    const sh = shifts[i];
    if (i === shifts.length - 1) {
      const rem = isWholeUnit ? Math.round(outputQty - allocated) : Math.round((outputQty - allocated) * 1000) / 1000;
      results.push({ shift_code: sh.shift_code, date: sh.date, target: Math.max(0, rem) });
    } else {
      const raw = (outputQty * Math.max(0, sh.op_working_min_in_shift)) / totalMin;
      const val = isWholeUnit ? Math.floor(raw + 1e-9) : Math.round(raw * 1000) / 1000;
      allocated += val;
      results.push({ shift_code: sh.shift_code, date: sh.date, target: val });
    }
  }
  return results;
}

/**
 * Section 30.8 / R28 / T54 'Why here' explanation templates.
 */
export function formatWhyHere(params: {
  position: number;
  total: number;
  dueDate: string;
  prevOrderNo?: string | null;
  setupSavedMin?: number;
  waitingForStep?: string | null;
  waitingForMaterial?: string | null;
  higherPriorityOrderNo?: string | null;
  startTimeStr?: string;
}): string {
  if (params.setupSavedMin && params.setupSavedMin > 0 && params.prevOrderNo) {
    return `Follows ${params.prevOrderNo} to save ${Math.round(params.setupSavedMin)} min of setup.`;
  }
  if (params.waitingForStep && params.startTimeStr) {
    return `Starts ${params.startTimeStr}: waits for ${params.waitingForStep} to finish.`;
  }
  if (params.waitingForMaterial && params.startTimeStr) {
    return `Starts ${params.startTimeStr}: waits for ${params.waitingForMaterial} to arrive.`;
  }
  if (params.higherPriorityOrderNo) {
    return `Placed after ${params.higherPriorityOrderNo} because it has a higher priority.`;
  }
  return `Placed ${params.position} of ${params.total}: due ${formatIstShortDate(params.dueDate)}, earliest due among the available orders.`;
}

/**
 * Section 30.8 / T54 deterministic campaign-aware single-machine sequencing heuristic.
 * Sequences selected operations to minimise lateness while pulling forward matching item/setup_family
 * operations inside campaignWindowDays when doing so creates no lateness.
 */
export interface MachineSequenceCandidate {
  operation_id: string;
  order_no: string;
  item_id: string;
  setup_family?: string | null;
  priority_rank: number; // Urgent=0, High=1, Normal=2, Low=3
  due_date: string; // YYYY-MM-DD
  duration_min: number;
  setup_min: number;
  repeat_setup_min: number;
  ready_from_ms: number;
  use_family?: boolean;
}

export function sequenceMachineCandidates(
  candidates: MachineSequenceCandidate[],
  campaignWindowDays: number,
  windowStartMs: number,
): {
  ordered: MachineSequenceCandidate[];
  setupSavedTotalMin: number;
  whyByOpId: Record<string, string>;
} {
  const remaining = [...candidates].sort(
    (a, b) =>
      a.priority_rank - b.priority_rank ||
      a.due_date.localeCompare(b.due_date) ||
      a.ready_from_ms - b.ready_from_ms ||
      a.operation_id.localeCompare(b.operation_id),
  );
  const ordered: MachineSequenceCandidate[] = [];
  const whyByOpId: Record<string, string> = {};
  let setupSavedTotalMin = 0;
  let cursorMs = windowStartMs;

  while (remaining.length > 0) {
    let pickIdx = 0;
    const prev = ordered[ordered.length - 1];
    let savedByPick = 0;

    if (prev && campaignWindowDays > 0) {
      const sameIdx = remaining.findIndex((c) => {
        const matches = prev.use_family && prev.setup_family
          ? c.setup_family === prev.setup_family
          : c.item_id === prev.item_id;
        if (!matches) return false;
        const dueA = Date.parse(`${remaining[0].due_date}T23:59:00+05:30`);
        const dueC = Date.parse(`${c.due_date}T23:59:00+05:30`);
        const diffDays = (dueC - dueA) / 86_400_000;
        if (diffDays > campaignWindowDays) return false;
        // Check pulling C before remaining[0] doesn't make remaining[0] late
        const cSetup = c.repeat_setup_min;
        const cEnd = Math.max(cursorMs, c.ready_from_ms) + (c.duration_min + cSetup) * 60_000;
        const firstEnd = cEnd + (remaining[0].duration_min + remaining[0].setup_min) * 60_000;
        return firstEnd <= dueA;
      });
      if (sameIdx > 0) {
        pickIdx = sameIdx;
        savedByPick = Math.max(0, remaining[sameIdx].setup_min - remaining[sameIdx].repeat_setup_min);
      }
    }

    const chosen = remaining.splice(pickIdx, 1)[0];
    const startMs = Math.max(cursorMs, chosen.ready_from_ms);
    const appliedSetup = savedByPick > 0 ? chosen.repeat_setup_min : chosen.setup_min;
    cursorMs = startMs + (chosen.duration_min + appliedSetup) * 60_000;
    setupSavedTotalMin += savedByPick;
    ordered.push(chosen);
    whyByOpId[chosen.operation_id] = formatWhyHere({
      position: ordered.length,
      total: candidates.length,
      dueDate: chosen.due_date,
      prevOrderNo: prev?.order_no,
      setupSavedMin: savedByPick,
    });
  }

  return { ordered, setupSavedTotalMin, whyByOpId };
}

/**
 * Helper: determine default IST calendar window [from, to].
 */
export function defaultPlanningWindow(horizonDays = 14, now: Date = new Date()): { from: string; to: string } {
  const from = toIstDateOnly(now);
  const dt = new Date(`${from}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + Math.max(1, horizonDays));
  return { from, to: dt.toISOString().slice(0, 10) };
}

/**
 * Load colour class helper per Section 27.3 / 30.5.
 */
export function loadZone(pct: number): 'green' | 'amber' | 'red' {
  if (pct > 90) return 'red';
  if (pct >= 70) return 'amber';
  return 'green';
}

/**
 * Status colour token map per Section 6.2 & 7.3.
 */
export function statusColorHex(status: string): string {
  switch (status) {
    case 'Scheduled': return '#2563eb';
    case 'Ready': return '#0d9488';
    case 'Running': return '#16a34a';
    case 'Paused': return '#d97706';
    case 'Completed': return '#64748b';
    case 'On hold': return '#6b7280';
    case 'Cancelled': return '#dc2626';
    default: return '#475569';
  }
}
