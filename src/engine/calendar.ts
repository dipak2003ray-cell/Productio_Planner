import type {
  CalendarConfig,
  MachineBooking,
  MachineInput,
  Segment,
  ShiftDefinition,
} from './types.js';

const EPS = 1e-9;

/** Parse 'YYYY-MM-DD' into UTC midnight timestamp (ms). */
export function parseIsoDateUtc(isoDate: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!m) {
    throw new Error(`Invalid ISO date '${isoDate}'. Expected YYYY-MM-DD.`);
  }
  const y = Number(m[1]);
  const mo = Number(m[2]) - 1;
  const d = Number(m[3]);
  return Date.UTC(y, mo, d, 0, 0, 0, 0);
}

/** ISO weekday for day offset `day` from `baseDate`: 0 = Monday .. 6 = Sunday. */
export function isoWeekdayForDay(baseDate: string, day: number): number {
  const ms = parseIsoDateUtc(baseDate) + day * 86_400_000;
  const jsDay = new Date(ms).getUTCDay(); // 0=Sun..6=Sat
  return (jsDay + 6) % 7; // 0=Mon..6=Sun
}

/** Format a minute offset from baseDate 00:00 as e.g. 'Mon 14-Dec 08:00'. */
export function formatMinute(baseDate: string, minute: number | null): string {
  if (minute === null || !Number.isFinite(minute)) return '';
  const ms = parseIsoDateUtc(baseDate) + Math.floor(minute) * 60_000;
  const dt = new Date(ms);
  const wds = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const mos = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  const wd = wds[dt.getUTCDay()];
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  const mon = mos[dt.getUTCMonth()];
  const hh = String(dt.getUTCHours()).padStart(2, '0');
  const mm = String(dt.getUTCMinutes()).padStart(2, '0');
  return `${wd} ${dd}-${mon} ${hh}:${mm}`;
}

/** Subtract cut intervals from a single segment [a, b]. */
export function segMinus(seg: Segment, cuts: Segment[]): Segment[] {
  let out: Segment[] = [seg];
  for (const [c, d] of cuts) {
    const next: Segment[] = [];
    for (const [x, y] of out) {
      if (d <= x || c >= y) {
        next.push([x, y]);
        continue;
      }
      if (c > x) next.push([x, c]);
      if (d < y) next.push([d, y]);
    }
    out = next;
  }
  return out;
}

/** Add a segment and merge overlapping or adjacent intervals. */
export function mergeSegments(segments: Segment[]): Segment[] {
  if (segments.length === 0) return [];
  const sorted = [...segments]
    .filter(([a, b]) => b > a)
    .sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  const out: Segment[] = [];
  for (const [a, b] of sorted) {
    if (out.length === 0 || a > out[out.length - 1][1]) {
      out.push([a, b]);
    } else {
      out[out.length - 1][1] = Math.max(out[out.length - 1][1], b);
    }
  }
  return out;
}

/** Normalized shift bounds where overnight endMin <= startMin adds 1440. */
export function normalizeShiftBounds(shift: ShiftDefinition): {
  start: number;
  end: number;
  breaks: Segment[];
} {
  const start = shift.startMin;
  const end = shift.endMin > shift.startMin ? shift.endMin : shift.endMin + 1440;
  const norm = (t: number) => (t >= start ? t : t + 1440);
  const breaks: Segment[] = shift.breaks.map(([a, b]) => {
    const a2 = norm(a);
    let b2 = norm(b);
    if (b2 <= a2) b2 += 1440;
    return [a2, b2];
  });
  return { start, end, breaks };
}

/**
 * T66 / Section 4.6: Validate shift breaks.
 * Returns exact specification messages; empty array when valid.
 */
export function validateShiftBreaks(
  startMin: number,
  endMin: number,
  breaks: Array<[number, number]>,
): string[] {
  const end = endMin > startMin ? endMin : endMin + 1440;
  const norm = (t: number) => (t >= startMin ? t : t + 1440);
  const bs: Segment[] = breaks.map(([a, b]) => {
    const a2 = norm(a);
    let b2 = norm(b);
    if (b2 <= a2) b2 += 1440;
    return [a2, b2];
  });
  const msgs: string[] = [];
  if (bs.some(([a, b]) => a < startMin || b > end)) {
    msgs.push('A break must be inside the shift.');
  }
  bs.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  for (let i = 1; i < bs.length; i++) {
    if (bs[i][0] < bs[i - 1][1]) {
      msgs.push('Breaks must not overlap.');
      break;
    }
  }
  return msgs;
}

/** Normalize exception/downtime window to day-relative minutes, handling midnight crossing. */
function normalizeWindow(day: number, startMin: number, endMin: number): Segment {
  const end = endMin > startMin ? endMin : endMin + 1440;
  return [day * 1440 + startMin, day * 1440 + end];
}

export class MachineCalendar {
  readonly id: string;
  readonly group: string;
  readonly activeShifts: string[];
  readonly oee: number;
  readonly speedFactor: number;
  readonly infoSkill: string | null;
  readonly horizonDays: number;
  readonly baseDate: string;
  /** Working segments sorted ascending, non-overlapping. */
  readonly segs: Segment[];
  private readonly starts: number[];
  /** Unbroken shift spans (excluding breaks only if not R21d) used for 'End of each shift' overlap rules. */
  readonly shiftSpans: Segment[];
  book: MachineBooking[] = [];

  constructor(machine: MachineInput, cal: CalendarConfig, oeeOn = true) {
    this.id = machine.id;
    this.group = machine.group;
    this.activeShifts = [...machine.activeShifts];
    this.oee = oeeOn ? machine.oee : 1.0;
    this.speedFactor = machine.speedFactor || 1.0;
    this.infoSkill = machine.infoSkill ?? null;
    this.horizonDays = cal.horizonDays;
    this.baseDate = cal.baseDate;

    const shiftMap = new Map<string, ShiftDefinition>();
    for (const s of cal.shifts) shiftMap.set(s.code, s);
    const holidays = new Set(cal.holidays);
    const skipBreaks =
      Boolean(cal.constraintRunsThroughBreaks) &&
      Boolean(cal.constraintGroupForBreaks) &&
      cal.constraintGroupForBreaks === machine.group;

    let rawSegs: Segment[] = [];
    const shiftSpans: Segment[] = [];

    for (let d = 0; d < cal.horizonDays; d++) {
      if (holidays.has(d)) continue;
      const wd = isoWeekdayForDay(cal.baseDate, d);
      for (const code of machine.activeShifts) {
        const shift = shiftMap.get(code);
        if (!shift) continue;
        const allowedWeekdays =
          machine.shiftWeekdays?.[code] ?? shift.weekdays ?? [0, 1, 2, 3, 4, 5];
        if (!allowedWeekdays.includes(wd)) continue;
        const norm = normalizeShiftBounds(shift);
        const span: Segment = [d * 1440 + norm.start, d * 1440 + norm.end];
        shiftSpans.push(span);
        if (skipBreaks || norm.breaks.length === 0) {
          rawSegs.push(span);
        } else {
          const cuts: Segment[] = norm.breaks.map(([a, b]) => [d * 1440 + a, d * 1440 + b]);
          rawSegs.push(...segMinus(span, cuts));
        }
      }
    }

    // Apply Calendar Exceptions (Section 26.7): Extra time adds, Closed subtracts.
    const exceptions = (cal.exceptions ?? []).filter(
      (ex) =>
        (ex.machineId && ex.machineId === machine.id) ||
        (!ex.machineId && ex.machineGroup && ex.machineGroup === machine.group),
    );
    const closedCuts: Segment[] = [];
    for (const ex of exceptions) {
      const win = normalizeWindow(ex.day, ex.startMin, ex.endMin);
      if (ex.type === 'Extra time') {
        rawSegs.push(win);
        shiftSpans.push(win);
      } else {
        closedCuts.push(win);
      }
    }

    // Merge after Extra time so overlaps don't double-count capacity.
    rawSegs = mergeSegments(rawSegs);

    // Subtract Closed exceptions and planned machine downtime.
    const downs: Segment[] = cal.downtime
      .filter((dn) => dn.machineId === machine.id)
      .map((dn) => normalizeWindow(dn.day, dn.startMin, dn.endMin));
    const allCuts = [...closedCuts, ...downs];
    if (allCuts.length > 0) {
      const afterCuts: Segment[] = [];
      for (const seg of rawSegs) {
        afterCuts.push(...segMinus(seg, allCuts));
      }
      rawSegs = afterCuts;
    }

    rawSegs.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
    this.segs = rawSegs;
    this.starts = rawSegs.map((s) => s[0]);
    this.shiftSpans = mergeSegments(shiftSpans);
  }

  private idxAtOrAfter(t: number): number {
    // bisect_right(this.starts, t) - 1
    let lo = 0;
    let hi = this.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid] <= t) lo = mid + 1;
      else hi = mid;
    }
    const i = lo - 1;
    if (i >= 0 && this.segs[i][1] > t) return i;
    return i + 1;
  }

  private bisectLeftStarts(t: number): number {
    let lo = 0;
    let hi = this.starts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.starts[mid] < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  nextWork(t: number): number {
    if (!Number.isFinite(t)) return t;
    const i = this.idxAtOrAfter(t);
    if (i >= this.segs.length) return Number.POSITIVE_INFINITY;
    return Math.max(this.segs[i][0], t);
  }

  advance(s: number, durationMin: number): number {
    if (!Number.isFinite(s)) return s;
    if (durationMin <= EPS) return this.nextWork(s);
    let i = this.idxAtOrAfter(s);
    if (i >= this.segs.length) return Number.POSITIVE_INFINITY;
    let t = Math.max(this.segs[i][0], s);
    let rem = durationMin;
    while (i < this.segs.length) {
      const [a, b] = this.segs[i];
      if (t < a) t = a;
      const use = Math.min(rem, b - t);
      t += use;
      rem -= use;
      if (rem <= EPS) return t;
      i += 1;
      if (i < this.segs.length) t = this.segs[i][0];
    }
    return Number.POSITIVE_INFINITY;
  }

  retreat(tEnd: number, durationMin: number): number {
    if (!Number.isFinite(tEnd)) return tEnd;
    if (durationMin <= EPS) return tEnd;
    let i = this.bisectLeftStarts(tEnd) - 1;
    let rem = durationMin;
    let t = tEnd;
    while (i >= 0) {
      const [a, b] = this.segs[i];
      const hi = Math.min(b, t);
      if (hi <= a) {
        i -= 1;
        t = Number.POSITIVE_INFINITY;
        continue;
      }
      const use = Math.min(rem, hi - a);
      if (use >= rem - EPS) return hi - rem;
      rem -= use;
      i -= 1;
      t = Number.POSITIVE_INFINITY;
    }
    return Number.NEGATIVE_INFINITY;
  }

  /** End of the shift span containing or immediately following `t` (for 'End of each shift' overlap). */
  shiftEndAfter(t: number): number {
    for (const [a, b] of this.shiftSpans) {
      if (b > t && a <= t) return b;
      if (a > t) return b;
    }
    return Number.POSITIVE_INFINITY;
  }

  conflicts(s: number, f: number): MachineBooking[] {
    return this.book.filter((b) => b.start < f && b.end > s);
  }

  workingMinutes(a: number, b: number): number {
    if (b <= a) return 0;
    let total = 0;
    for (const [x, y] of this.segs) {
      if (y <= a) continue;
      if (x >= b) break;
      const overlap = Math.min(y, b) - Math.max(x, a);
      if (overlap > 0) total += overlap;
    }
    return total;
  }

  workingSegmentsIn(a: number, b: number): Segment[] {
    const out: Segment[] = [];
    for (const [x, y] of this.segs) {
      if (y <= a) continue;
      if (x >= b) break;
      const lo = Math.max(x, a);
      const hi = Math.min(y, b);
      if (hi > lo) out.push([lo, hi]);
    }
    return out;
  }

  worksOnDay(d: number): boolean {
    const lo = d * 1440;
    const hi = (d + 1) * 1440;
    return this.segs.some(([a]) => a >= lo && a < hi);
  }

  /** n working days before day d on this machine's calendar (D37). */
  dayBack(d: number, n: number): number {
    let cur = d;
    let rem = n;
    while (rem > 0 && cur > 0) {
      cur -= 1;
      if (this.worksOnDay(cur)) rem -= 1;
    }
    return Math.max(cur, 0);
  }

  /** n working days after day d on this machine's calendar (D39). */
  dayForward(d: number, n: number): number {
    let cur = d;
    let rem = n;
    while (rem > 0 && cur < this.horizonDays - 1) {
      cur += 1;
      if (this.worksOnDay(cur)) rem -= 1;
    }
    return cur;
  }

  /** Earliest shift start time-of-day (in minutes since midnight) on this calendar. */
  earliestWorkingTimeOnDay(d: number): number | null {
    const lo = d * 1440;
    const hi = (d + 1) * 1440;
    const seg = this.segs.find(([a]) => a >= lo && a < hi);
    return seg ? seg[0] - lo : null;
  }
}

/**
 * Compute whether a plant day is a working day under any shift in the calendar config
 * (excluding holidays). Used by ropeGates when calculating batch spans across machines.
 */
export function isCalendarWorkingDay(cal: CalendarConfig, day: number): boolean {
  if (cal.holidays.includes(day)) return false;
  const wd = isoWeekdayForDay(cal.baseDate, day);
  return cal.shifts.some((s) => (s.weekdays ?? [0, 1, 2, 3, 4, 5]).includes(wd));
}

/** Earliest shift start (minutes since midnight) across the configured shifts. */
export function earliestShiftStartMin(cal: CalendarConfig): number {
  if (cal.shifts.length === 0) return 0;
  return Math.min(...cal.shifts.map((s) => s.startMin));
}
