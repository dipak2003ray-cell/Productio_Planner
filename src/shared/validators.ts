/**
 * Shared pure validation helpers used by both API routes, Excel importer, and UI forms.
 * Rules match Sections 4.6 (T65/T66), 22.4 (V1-V15), and 24.1 exact messages.
 */

export interface BreakRange {
  startMin: number; // minutes from midnight (0..1439)
  endMin: number;
  paid?: boolean;
}

export function parseTimeToMinutes(t: string): number {
  const m = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(t.trim());
  if (!m) throw new Error(`Invalid time "${t}". Use HH:MM.`);
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) {
    throw new Error(`Invalid time "${t}". Use 00:00 to 23:59.`);
  }
  return h * 60 + min;
}

/**
 * Normalizes a shift and its breaks onto a continuous timeline relative to 00:00 of the shift start weekday.
 * If endMin <= startMin, the shift ends on the next calendar day (Section 4.6, T65).
 */
export function normalizeShiftInterval(startMin: number, endMin: number): [number, number] {
  const end = endMin <= startMin ? endMin + 1440 : endMin;
  return [startMin, end];
}

export function validateShiftBreaks(
  shiftStartMin: number,
  shiftEndMin: number,
  breaks: BreakRange[],
): string[] {
  const errors: string[] = [];
  if (breaks.length > 3) {
    errors.push('A shift can have at most 3 breaks.');
    return errors;
  }
  const [sStart, sEnd] = normalizeShiftInterval(shiftStartMin, shiftEndMin);
  const intervals: [number, number][] = [];

  for (const brk of breaks) {
    let bStart = brk.startMin;
    let bEnd = brk.endMin;
    // Shift crossing midnight: lift early-morning break times onto next day
    if (sEnd > 1440 && bStart < shiftStartMin) {
      bStart += 1440;
      bEnd += 1440;
    } else if (bEnd <= bStart) {
      bEnd += 1440;
    }
    if (bStart < sStart || bEnd > sEnd || bEnd <= bStart) {
      errors.push('A break must be inside the shift.');
      continue;
    }
    intervals.push([bStart, bEnd]);
  }

  intervals.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  for (let i = 1; i < intervals.length; i++) {
    if (intervals[i][0] < intervals[i - 1][1]) {
      errors.push('Breaks must not overlap.');
      break;
    }
  }
  return errors;
}

export function computeShiftWorkingMinutes(
  shiftStartMin: number,
  shiftEndMin: number,
  breaks: BreakRange[],
): number {
  const [sStart, sEnd] = normalizeShiftInterval(shiftStartMin, shiftEndMin);
  const unpaidBreakMin = breaks
    .filter((b) => !b.paid)
    .reduce((sum, b) => {
      let bs = b.startMin;
      let be = b.endMin;
      if (sEnd > 1440 && bs < shiftStartMin) {
        bs += 1440;
        be += 1440;
      } else if (be <= bs) {
        be += 1440;
      }
      return sum + Math.max(0, be - bs);
    }, 0);
  return Math.max(0, sEnd - sStart - unpaidBreakMin);
}

export interface RoutingStepInput {
  step_code: string;
  seq: number;
  name: string;
  machine_group_id?: string | null;
  machine_group_name?: string | null;
  machine_group_available_count?: number;
  setup_min: number;
  repeat_setup_min: number;
  setup_family?: string | null;
  run_min_per_unit: number;
  yield_pct: number;
  output_item_id?: string | null;
  crew: { skill_id: string; skill_name?: string; role: 'Operator' | 'Helper'; count: number; min_skill_level?: number }[];
}

export interface RoutingLinkInput {
  predecessor_step: string;
  successor_step: string;
  link_type: 'FS' | 'SS' | 'FF' | 'OVERLAP' | 'SS_FF';
  lag_min: number;
  lag_basis: 'Working' | 'Elapsed';
  transfer_mode?: 'After units' | 'After percent' | 'End of each shift' | null;
  transfer_qty?: number | null;
  transfer_pct?: number | null;
  ff_lag_min?: number | null;
  release_set_qty?: number | null;
  qty_ratio: number;
}

/**
 * Validations V1 to V15 from Section 22.4 with exact specification messages.
 */
export function validateRouting(
  steps: RoutingStepInput[],
  links: RoutingLinkInput[],
): { code: string; message: string }[] {
  const errors: { code: string; message: string }[] = [];

  // V2
  if (steps.length === 0) {
    errors.push({ code: 'V2', message: 'Add at least one step.' });
    return errors;
  }

  // V1: duplicate step codes
  const seen = new Set<string>();
  const stepMap = new Map<string, RoutingStepInput>();
  for (const s of steps) {
    const code = (s.step_code || '').trim();
    if (seen.has(code)) {
      errors.push({ code: 'V1', message: `Step code ${code} is used twice.` });
    }
    seen.add(code);
    stepMap.set(code, s);
  }

  // Step-level rules: V5, V6, V10, V11, V14, V15
  for (const s of steps) {
    if (!s.machine_group_id) {
      errors.push({ code: 'V5', message: `Step ${s.step_code} has no machine group.` });
    } else if (
      s.machine_group_available_count !== undefined &&
      s.machine_group_available_count <= 0
    ) {
      errors.push({
        code: 'V6',
        message: `Group ${s.machine_group_name || s.machine_group_id} has no available machine.`,
      });
    }
    if (!(s.yield_pct > 0 && s.yield_pct <= 100)) {
      errors.push({
        code: 'V10',
        message: `Yield of step ${s.step_code} must be above 0 and at most 100.`,
      });
    }
    if (s.repeat_setup_min > s.setup_min) {
      errors.push({
        code: 'V11',
        message: `Repeat setup of step ${s.step_code} cannot be more than its setup.`,
      });
    }
    const opCount = s.crew
      .filter((c) => c.role === 'Operator')
      .reduce((acc, c) => acc + c.count, 0);
    if (opCount < 1) {
      errors.push({
        code: 'V14',
        message: `Step ${s.step_code} needs at least one operator in its crew.`,
      });
    }
    const crewKeys = new Set<string>();
    for (const c of s.crew) {
      const ck = `${c.skill_id}|${c.role}`;
      if (crewKeys.has(ck)) {
        errors.push({
          code: 'V15',
          message: `Crew of step ${s.step_code} lists ${c.skill_name || c.skill_id} twice.`,
        });
      }
      crewKeys.add(ck);
    }
  }

  // Link-level rules: V7, V8, V9, V12, V13
  const pairSeen = new Set<string>();
  const adj = new Map<string, string[]>();
  const undir = new Map<string, string[]>();
  for (const code of stepMap.keys()) {
    adj.set(code, []);
    undir.set(code, []);
  }

  for (const l of links) {
    const a = l.predecessor_step;
    const b = l.successor_step;
    if (!stepMap.has(a) || !stepMap.has(b)) continue;

    const pk = `${a}->${b}`;
    if (pairSeen.has(pk)) {
      errors.push({
        code: 'V9',
        message: `Steps ${a} and ${b} have two links. Keep one. Use the link type SS_FF when a start link and a finish link are both needed.`,
      });
    }
    pairSeen.add(pk);

    if (l.link_type === 'OVERLAP') {
      if (l.transfer_mode === 'After units' && !(l.transfer_qty && l.transfer_qty > 0)) {
        errors.push({ code: 'V7', message: `Link ${a} to ${b} needs a transfer quantity.` });
      }
      if (l.transfer_mode === 'After percent') {
        if (l.transfer_pct === null || l.transfer_pct === undefined) {
          errors.push({ code: 'V7', message: `Link ${a} to ${b} needs a transfer percent.` });
        } else if (l.transfer_pct < 1 || l.transfer_pct > 99) {
          errors.push({
            code: 'V8',
            message: `Transfer percent on link ${a} to ${b} must be between 1 and 99.`,
          });
        }
      }
    }

    if (l.link_type === 'SS_FF') {
      if (
        !(l.transfer_qty && l.transfer_qty > 0) ||
        l.ff_lag_min === null ||
        l.ff_lag_min === undefined ||
        l.ff_lag_min < 0
      ) {
        errors.push({
          code: 'V12',
          message: `Link ${a} to ${b} needs a transfer quantity and a finish lag.`,
        });
      }
    }

    if (l.release_set_qty !== null && l.release_set_qty !== undefined && !(l.release_set_qty > 0)) {
      errors.push({ code: 'V13', message: `Set size on link ${a} to ${b} must be above 0.` });
    }

    adj.get(a)!.push(b);
    undir.get(a)!.push(b);
    undir.get(b)!.push(a);
  }

  // V3: cycle detection
  const color = new Map<string, number>(); // 0 unvisited, 1 visiting, 2 done
  const stack: string[] = [];
  let foundCycle: string[] | null = null;

  const dfs = (u: string) => {
    if (foundCycle) return;
    color.set(u, 1);
    stack.push(u);
    for (const v of adj.get(u) || []) {
      if (color.get(v) === 1) {
        const idx = stack.indexOf(v);
        foundCycle = [...stack.slice(idx), v];
        return;
      }
      if (!color.get(v)) dfs(v);
      if (foundCycle) return;
    }
    stack.pop();
    color.set(u, 2);
  };

  for (const code of stepMap.keys()) {
    if (!color.get(code)) dfs(code);
    if (foundCycle) break;
  }
  if (foundCycle) {
    errors.push({
      code: 'V3',
      message: `The routing has a loop: ${(foundCycle as string[]).join(' > ')}.`,
    });
  }

  // V4: connectivity
  if (steps.length > 1) {
    const first = steps[0].step_code;
    const visited = new Set<string>([first]);
    const queue = [first];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const nxt of undir.get(cur) || []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    for (const s of steps) {
      if (!visited.has(s.step_code)) {
        errors.push({
          code: 'V4',
          message: `Step ${s.step_code} is not connected to the other steps.`,
        });
      }
    }
  }

  return errors;
}

export interface BomLineInput {
  step_code: string;
  material_item_id: string;
  material_label?: string;
  qty_per_unit: number;
  scrap_pct: number;
  supply: 'Stock' | 'Earlier step';
  from_step_code?: string | null;
  issue_timing: 'At step start' | 'In daily lots';
}

/**
 * Exact Section 24.1 BOM validations.
 */
export function validateBom(
  lines: BomLineInput[],
  steps: { step_code: string; output_item_id?: string | null }[],
  links: { predecessor_step: string; successor_step: string }[],
): string[] {
  const errors: string[] = [];
  const stepMap = new Map(steps.map((s) => [s.step_code, s]));
  const seen = new Set<string>();

  const predsOf = (target: string): Set<string> => {
    const out = new Set<string>();
    const stack = [target];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const l of links) {
        if (l.successor_step === cur && !out.has(l.predecessor_step)) {
          out.add(l.predecessor_step);
          stack.push(l.predecessor_step);
        }
      }
    }
    return out;
  };

  for (const line of lines) {
    if (!line.step_code) {
      errors.push('Material line needs a step.');
      continue;
    }
    if (!stepMap.has(line.step_code)) {
      errors.push(`Step ${line.step_code} is not in the routing.`);
      continue;
    }
    const key = `${line.step_code}|${line.material_item_id}`;
    if (seen.has(key)) {
      errors.push(
        `Material ${line.material_label || line.material_item_id} is listed twice for step ${line.step_code}.`,
      );
    }
    seen.add(key);

    if (line.supply === 'Earlier step') {
      const preds = predsOf(line.step_code);
      if (!line.from_step_code || !preds.has(line.from_step_code)) {
        errors.push(
          `Material ${line.material_label || line.material_item_id} must come from an earlier step.`,
        );
      } else {
        const producer = stepMap.get(line.from_step_code);
        if (!producer || producer.output_item_id !== line.material_item_id) {
          errors.push(
            `Step ${line.from_step_code} does not make ${line.material_label || line.material_item_id}.`,
          );
        }
      }
    }
  }
  return errors;
}

export function formatCodeUpper(value: string): string {
  return value.trim().toUpperCase();
}
