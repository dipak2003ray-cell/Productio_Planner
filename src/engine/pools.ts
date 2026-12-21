import { normalizeShiftBounds } from './calendar.js';
import type { Segment, ShiftDefinition, SkillPoolInput } from './types.js';

interface ShiftWindowBound {
  code: string;
  start: number; // >= 0
  end: number;   // > start (may exceed 1440 for overnight)
  wrapStart: number; // normalized modulo 1440
  wrapEnd: number;   // if > 1440, (end - 1440)
}

interface PoolReservation {
  start: number;
  end: number;
  count: number;
}

/**
 * Operator / crew headcount pools (D24, D25, D26).
 * Shift boundaries and capacities are derived exclusively from the supplied ShiftDefinition[]
 * and SkillPoolInput[] — never hard-coded to specific shift start/end times.
 */
export class SkillPools {
  private readonly cap = new Map<string, Record<string, number>>();
  private readonly shiftWindows: ShiftWindowBound[];
  private readonly shiftBoundaryMinutes: number[];
  private readonly res = new Map<string, PoolReservation[]>();

  constructor(skills: SkillPoolInput[], shifts: ShiftDefinition[]) {
    for (const s of skills) {
      this.cap.set(s.skill, { ...s.capacityByShift });
    }
    this.shiftWindows = shifts.map((sh) => {
      const { start, end } = normalizeShiftBounds(sh);
      return {
        code: sh.code,
        start,
        end,
        wrapStart: ((start % 1440) + 1440) % 1440,
        wrapEnd: end > 1440 ? end - 1440 : -1,
      };
    });
    const bounds = new Set<number>();
    for (const sw of this.shiftWindows) {
      bounds.add(sw.wrapStart);
      if (sw.end <= 1440) {
        bounds.add(sw.end % 1440);
      } else {
        bounds.add(0);
        bounds.add(sw.wrapEnd);
      }
    }
    this.shiftBoundaryMinutes = Array.from(bounds).sort((a, b) => a - b);
  }

  /** Capacity of `skill` at minute `t` (determined by matching input shift window). */
  capAt(skill: string, t: number): number {
    const byShift = this.cap.get(skill);
    if (!byShift) return 0;
    const x = ((t % 1440) + 1440) % 1440;
    for (const sw of this.shiftWindows) {
      if (sw.end <= 1440) {
        if (x >= sw.start && x < sw.end) {
          return byShift[sw.code] ?? 0;
        }
      } else {
        // Overnight shift (e.g. 16:30 to 00:30 => x >= 990 || x < 30)
        if (x >= sw.start || x < sw.wrapEnd) {
          return byShift[sw.code] ?? 0;
        }
      }
    }
    return 0;
  }

  /**
   * Check whether `n` crew of `skill` are available across ALL working segments `segs`
   * (including waiting minutes of the whole block, D26).
   * Splits every segment at existing reservation endpoints and shift boundaries.
   */
  check(skill: string, segs: Segment[], n: number): { ok: boolean; blockerEnd: number | null } {
    if (n <= 0) return { ok: true, blockerEnd: null };
    const existing = this.res.get(skill) ?? [];
    for (const [a, b] of segs) {
      if (b <= a || !Number.isFinite(a) || !Number.isFinite(b)) continue;
      const pts = new Set<number>([a, b]);
      for (const r of existing) {
        if (r.start < b && r.end > a) {
          pts.add(Math.max(a, r.start));
          pts.add(Math.min(b, r.end));
        }
      }
      const d0 = Math.floor(a / 1440);
      const d1 = Math.floor(b / 1440);
      for (let dd = d0; dd <= d1 + 1; dd++) {
        for (const bound of this.shiftBoundaryMinutes) {
          const p = dd * 1440 + bound;
          if (a < p && p < b) pts.add(p);
        }
      }
      const sorted = Array.from(pts).sort((u, v) => u - v);
      for (let i = 0; i < sorted.length - 1; i++) {
        const p = sorted[i];
        const q = sorted[i + 1];
        if (q <= p) continue;
        const mid = (p + q) / 2;
        let used = 0;
        let minBlockerEnd: number | null = null;
        for (const r of existing) {
          if (r.start <= mid && mid < r.end) {
            used += r.count;
            if (minBlockerEnd === null || r.end < minBlockerEnd) {
              minBlockerEnd = r.end;
            }
          }
        }
        if (used + n > this.capAt(skill, mid)) {
          return { ok: false, blockerEnd: minBlockerEnd ?? q };
        }
      }
    }
    return { ok: true, blockerEnd: null };
  }

  add(skill: string, start: number, end: number, count: number): void {
    if (count <= 0 || end <= start) return;
    let list = this.res.get(skill);
    if (!list) {
      list = [];
      this.res.set(skill, list);
    }
    list.push({ start, end, count });
  }

  usedSkills(): string[] {
    return Array.from(this.res.keys()).sort();
  }

  snapshotReservations(): Record<string, PoolReservation[]> {
    const out: Record<string, PoolReservation[]> = {};
    for (const key of Array.from(this.res.keys()).sort()) {
      out[key] = this.res.get(key)!.map((r) => ({ ...r }));
    }
    return out;
  }
}
