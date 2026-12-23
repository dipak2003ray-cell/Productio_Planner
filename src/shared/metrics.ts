/**
 * Single Source of Truth for Section 13 (Dashboard, Order-to-Despatch, Capital Blocked,
 * Other Metrics, OEE), Section 26.9 (Constraint Measures), Section 10.6 (Despatch math),
 * and Acceptance Tests T21–T26, T40.
 *
 * Pure TypeScript (zero DB or Express imports) so both backend services and
 * unit/integration tests call the exact same formulas.
 */

import { toIstDateOnly } from './orders.js';

export type DashboardPeriodKey = '7d' | '30d' | '90d' | 'month' | 'fy' | 'custom';

export function formatInrPaise(paise: number | null | undefined, options?: { lakhsAbove1L?: boolean; decimals?: number }): string {
  if (paise === null || paise === undefined || !Number.isFinite(paise)) return '—';
  const rupees = paise / 100;
  const absRupees = Math.abs(rupees);
  const sign = rupees < 0 ? '-' : '';
  if (options?.lakhsAbove1L && absRupees >= 100_000) {
    const lakhs = absRupees / 100_000;
    return `${sign}₹${lakhs.toFixed(2)} L`;
  }
  const dec = options?.decimals ?? (Math.abs(paise % 100) > 0 ? 2 : 0);
  return `${sign}₹${absRupees.toLocaleString('en-IN', { minimumFractionDigits: dec, maximumFractionDigits: dec })}`;
}

/**
 * Resolve a period key into inclusive IST calendar dates [from, to] (YYYY-MM-DD).
 */
export function resolveMetricPeriod(
  period: DashboardPeriodKey | string | undefined,
  now: Date = new Date(),
  fiscalYearStartMonth = 4,
  customFrom?: string | null,
  customTo?: string | null,
): { period: DashboardPeriodKey; from: string; to: string; days: number } {
  const today = toIstDateOnly(now);
  const p = (['7d', '30d', '90d', 'month', 'fy', 'custom'].includes(String(period || ''))
    ? String(period)
    : '30d') as DashboardPeriodKey;

  if (p === 'custom' && customFrom && customTo && /^\d{4}-\d{2}-\d{2}$/.test(customFrom) && /^\d{4}-\d{2}-\d{2}$/.test(customTo)) {
    const from = customFrom <= customTo ? customFrom : customTo;
    const to = customFrom <= customTo ? customTo : customFrom;
    return { period: 'custom', from, to, days: Math.max(1, istCalendarDaysBetween(from, to) + 1) };
  }

  let from = today;
  if (p === '7d') {
    from = addIstDays(today, -6);
  } else if (p === '30d') {
    from = addIstDays(today, -29);
  } else if (p === '90d') {
    from = addIstDays(today, -89);
  } else if (p === 'month') {
    from = `${today.slice(0, 8)}01`;
  } else if (p === 'fy') {
    const y = Number(today.slice(0, 4));
    const m = Number(today.slice(5, 7));
    const fyStartMonth = Math.min(12, Math.max(1, Math.floor(fiscalYearStartMonth || 4)));
    const fyYear = m >= fyStartMonth ? y : y - 1;
    from = `${fyYear}-${String(fyStartMonth).padStart(2, '0')}-01`;
  } else {
    from = addIstDays(today, -29);
  }
  return { period: p, from, to: today, days: Math.max(1, istCalendarDaysBetween(from, today) + 1) };
}

export function shiftPreviousPeriod(from: string, to: string): { from: string; to: string; days: number } {
  const days = Math.max(1, istCalendarDaysBetween(from, to) + 1);
  const prevTo = addIstDays(from, -1);
  const prevFrom = addIstDays(prevTo, -(days - 1));
  return { from: prevFrom, to: prevTo, days };
}

export function addIstDays(dateOnly: string, delta: number): string {
  const dt = new Date(`${dateOnly}T00:00:00Z`);
  dt.setUTCDate(dt.getUTCDate() + delta);
  return dt.toISOString().slice(0, 10);
}

/**
 * Whole calendar day difference (b - a) in IST YYYY-MM-DD dates.
 */
export function istCalendarDaysBetween(dateA: string | null | undefined, dateB: string | null | undefined): number {
  if (!dateA || !dateB) return 0;
  const aMs = Date.parse(`${dateA.slice(0, 10)}T00:00:00Z`);
  const bMs = Date.parse(`${dateB.slice(0, 10)}T00:00:00Z`);
  if (!Number.isFinite(aMs) || !Number.isFinite(bMs)) return 0;
  return Math.round((bMs - aMs) / 86_400_000);
}

export function enumerateIstDates(from: string, to: string): string[] {
  const out: string[] = [];
  if (!from || !to || from > to) return out;
  let cur = from.slice(0, 10);
  const end = to.slice(0, 10);
  let guard = 0;
  while (cur <= end && guard < 3660) {
    out.push(cur);
    cur = addIstDays(cur, 1);
    guard += 1;
  }
  return out;
}

// ============================================================
// 13.2 Order-to-despatch period (T21, T22)
// ============================================================
export interface OrderOtdInput {
  order_no: string;
  confirmed_at: string | null; // YYYY-MM-DD IST
  released_at: string | null;
  first_start: string | null;
  last_op_end: string | null;
  first_despatch: string | null;
  last_despatch: string | null;
  earliest_due_date: string | null;
  latest_due_date: string | null;
  order_value_paise?: number | null;
}

export interface OrderOtdResult {
  s1: number | null;
  s2: number | null;
  s3: number | null;
  s4: number | null;
  otd_days: number;
  target_days: number | null;
  delay_days: number;
  first_batch_otd: number | null;
  last_batch_otd: number;
}

export function computeOrderOtd(input: OrderOtdInput): OrderOtdResult | null {
  if (!input.confirmed_at || !input.last_despatch) return null;
  const conf = input.confirmed_at.slice(0, 10);
  const lastD = input.last_despatch.slice(0, 10);
  const rel = input.released_at ? input.released_at.slice(0, 10) : null;
  const fStart = input.first_start ? input.first_start.slice(0, 10) : null;
  const lEnd = input.last_op_end ? input.last_op_end.slice(0, 10) : null;
  const firstD = input.first_despatch ? input.first_despatch.slice(0, 10) : null;

  const otdDays = istCalendarDaysBetween(conf, lastD);
  const s1 = rel ? istCalendarDaysBetween(conf, rel) : null;
  const s2 = rel && fStart ? istCalendarDaysBetween(rel, fStart) : null;
  const s3 = fStart && lEnd ? istCalendarDaysBetween(fStart, lEnd) : null;
  const s4 = lEnd ? istCalendarDaysBetween(lEnd, lastD) : null;
  const targetDays = input.earliest_due_date ? istCalendarDaysBetween(conf, input.earliest_due_date.slice(0, 10)) : null;
  const delayDays = input.latest_due_date ? Math.max(0, istCalendarDaysBetween(input.latest_due_date.slice(0, 10), lastD)) : 0;
  const firstBatchOtd = firstD ? istCalendarDaysBetween(conf, firstD) : null;

  return {
    s1,
    s2,
    s3,
    s4,
    otd_days: otdDays,
    target_days: targetDays,
    delay_days: delayDays,
    first_batch_otd: firstBatchOtd,
    last_batch_otd: otdDays,
  };
}

export function aggregateOtdMetrics(rows: Array<{ otd_days: number; value_paise?: number | null }>): {
  avg_otd_days: number | null;
  weighted_otd_days: number | null;
  median: number | null;
  p90: number | null;
  min: number | null;
  max: number | null;
  orders_counted: number;
} {
  if (rows.length === 0) {
    return {
      avg_otd_days: null,
      weighted_otd_days: null,
      median: null,
      p90: null,
      min: null,
      max: null,
      orders_counted: 0,
    };
  }
  const sorted = [...rows.map((r) => r.otd_days)].sort((a, b) => a - b);
  const n = sorted.length;
  const sum = sorted.reduce((acc, v) => acc + v, 0);
  const avg = Math.round((sum / n) * 10) / 10;

  // Nearest-rank median & P90 per Section 13.2 & T22 (median of odd = middle; even = average of middle two or nearest rank)
  const median =
    n % 2 === 1
      ? sorted[(n - 1) / 2]
      : Math.round(((sorted[n / 2 - 1] + sorted[n / 2]) / 2) * 10) / 10;
  const p90Rank = Math.max(1, Math.ceil(0.9 * n));
  const p90 = sorted[p90Rank - 1];

  const priced = rows.filter((r) => r.value_paise !== null && r.value_paise !== undefined && Number(r.value_paise) > 0);
  const totalVal = priced.reduce((acc, r) => acc + Number(r.value_paise || 0), 0);
  const weighted =
    totalVal > 0
      ? Math.round((priced.reduce((acc, r) => acc + r.otd_days * Number(r.value_paise || 0), 0) / totalVal) * 10) / 10
      : null;

  return {
    avg_otd_days: avg,
    weighted_otd_days: weighted,
    median,
    p90,
    min: sorted[0],
    max: sorted[n - 1],
    orders_counted: n,
  };
}

export type AgeingBucketKey = '0-7' | '8-14' | '15-30' | '31-60' | '60+';

export function classifyAgeBucket(ageDays: number): AgeingBucketKey {
  if (ageDays <= 7) return '0-7';
  if (ageDays <= 14) return '8-14';
  if (ageDays <= 30) return '15-30';
  if (ageDays <= 60) return '31-60';
  return '60+';
}

export function computeOpenOrderAgeing(
  openOrders: Array<{ confirmed_at: string | null; blocked_paise?: number }>,
  today: string,
): Array<{ bucket: AgeingBucketKey; open_orders: number; blocked_paise: number }> {
  const buckets: AgeingBucketKey[] = ['0-7', '8-14', '15-30', '31-60', '60+'];
  const map = new Map<AgeingBucketKey, { open_orders: number; blocked_paise: number }>(
    buckets.map((b) => [b, { open_orders: 0, blocked_paise: 0 }]),
  );
  for (const o of openOrders) {
    if (!o.confirmed_at) continue;
    const age = Math.max(0, istCalendarDaysBetween(o.confirmed_at.slice(0, 10), today));
    const bk = classifyAgeBucket(age);
    const cur = map.get(bk)!;
    cur.open_orders += 1;
    cur.blocked_paise += Math.round(o.blocked_paise || 0);
  }
  return buckets.map((b) => ({ bucket: b, ...map.get(b)! }));
}

// ============================================================
// 13.3 Capital blocked (T23, T24)
// ============================================================
export interface BatchCapitalIssueInput {
  issued_date: string; // YYYY-MM-DD IST
  cost_paise: number;  // can be negative for returns
}

export interface BatchCapitalConvIntervalInput {
  start_ms: number;
  end_ms: number;
  hourly_rate_paise: number; // machine hourly + assigned operators hourly
}

export interface BatchCapitalDespatchInput {
  despatch_date: string; // YYYY-MM-DD IST
  qty: number;
}

export interface BatchCapitalInput {
  batch_id: string;
  batch_qty: number;
  first_op_actual_start_date: string | null; // YYYY-MM-DD IST
  last_op_completed_qty_by_date?: Record<string, number>; // cumulative completed qty at last step by end of date
  last_op_completed_qty_events?: Array<{ date: string; qty_done: number }>;
  issues: BatchCapitalIssueInput[];
  /** Daily incremental conversion cost or timestamps of intervals */
  conv_intervals?: BatchCapitalConvIntervalInput[];
  /** Optional direct daily conversion additions (in paise) for deterministic testing / fallback */
  conv_daily_additions_paise?: Record<string, number>;
  /** Fallback for Completed ops without log intervals: completion date + planned_minutes * rate */
  fallback_completed_conv?: Array<{ completed_date: string; cost_paise: number }>;
  despatches: BatchCapitalDespatchInput[];
}

export interface OrderCapitalInput {
  order_id: string;
  order_no: string;
  order_status: string;
  confirmed_at: string | null; // YYYY-MM-DD IST
  advance_received_paise: number;
  batches: BatchCapitalInput[];
}

export interface OrderCapitalDayRow {
  date: string;
  rm_paise: number;
  conv_paise: number;
  despatched_paise: number;
  blocked_paise: number;
  fg_waiting_paise: number;
  wip_paise: number;
  idle_rm_paise: number;
  advance_paise: number;
  net_paise: number;
}

export interface OrderCapitalResult {
  first_issue_date: string | null;
  end_date: string | null;
  span_days: number;
  daily: OrderCapitalDayRow[];
  summary: {
    avg_blocked_paise: number;
    peak_paise: number;
    peak_date: string | null;
    capital_days_paise: number;
    cost_of_capital_paise: number;
    days_blocked: number;
    idle_rm_today_paise: number;
  };
}

/**
 * Overlap minutes between an interval [startMs, endMs] and IST calendar day `dateStr` [00:00:00+05:30, 23:59:59.999+05:30].
 */
function intervalMinutesUpToIstDayEnd(interval: BatchCapitalConvIntervalInput, dayEndMs: number): number {
  const effectiveEnd = Math.min(interval.end_ms, dayEndMs);
  if (effectiveEnd <= interval.start_ms) return 0;
  return (effectiveEnd - interval.start_ms) / 60_000;
}

export function computeOrderCapitalBlocked(
  order: OrderCapitalInput,
  today: string,
  capitalCostRatePct = 12,
): OrderCapitalResult {
  // Find first material issue date & last despatch date across all batches
  const allIssueDates: string[] = [];
  const allDespatchDates: string[] = [];
  for (const b of order.batches) {
    for (const iss of b.issues) {
      if (iss.issued_date) allIssueDates.push(iss.issued_date.slice(0, 10));
    }
    for (const dsp of b.despatches) {
      if (dsp.despatch_date && dsp.qty > 0) allDespatchDates.push(dsp.despatch_date.slice(0, 10));
    }
  }

  if (allIssueDates.length === 0) {
    return {
      first_issue_date: null,
      end_date: null,
      span_days: 0,
      daily: [],
      summary: {
        avg_blocked_paise: 0,
        peak_paise: 0,
        peak_date: null,
        capital_days_paise: 0,
        cost_of_capital_paise: 0,
        days_blocked: 0,
        idle_rm_today_paise: 0,
      },
    };
  }

  allIssueDates.sort();
  allDespatchDates.sort();
  const firstIssueDate = allIssueDates[0];
  const isDespatchedOrClosed = order.order_status === 'Despatched' || order.order_status === 'Closed';
  const lastDespatchDate = allDespatchDates.length > 0 ? allDespatchDates[allDespatchDates.length - 1] : null;
  const spanEnd = isDespatchedOrClosed && lastDespatchDate ? lastDespatchDate : today;
  const calcEnd = spanEnd >= firstIssueDate ? spanEnd : firstIssueDate;

  // For closed/despatched orders, we stop the active span on `lastDespatchDate` (T23: 02-Dec to 09-Dec => N=8; day after last despatch is 0).
  const dates = enumerateIstDates(firstIssueDate, calcEnd);
  const daily: OrderCapitalDayRow[] = [];

  for (const d of dates) {
    const dayEndMs = Date.parse(`${d}T23:59:59.999+05:30`);
    let orderRm = 0;
    let orderConv = 0;
    let orderLessDesp = 0;
    let orderBlocked = 0;
    let orderFg = 0;
    let orderWip = 0;
    let orderIdleRm = 0;

    for (const b of order.batches) {
      const batchQty = Math.max(0.0001, Number(b.batch_qty || 0));
      // RM(B,d): cumulative material issues up to end of day d
      let rm = 0;
      for (const iss of b.issues) {
        if (iss.issued_date.slice(0, 10) <= d) rm += Number(iss.cost_paise || 0);
      }

      // Conv(B,d): conversion cost up to end of day d
      let conv = 0;
      if (b.conv_daily_additions_paise) {
        for (const [dtKey, val] of Object.entries(b.conv_daily_additions_paise)) {
          if (dtKey.slice(0, 10) <= d) conv += Number(val || 0);
        }
      }
      if (b.conv_intervals) {
        for (const iv of b.conv_intervals) {
          const mins = intervalMinutesUpToIstDayEnd(iv, dayEndMs);
          if (mins > 0) conv += Math.round((mins / 60) * Number(iv.hourly_rate_paise || 0));
        }
      }
      if (b.fallback_completed_conv) {
        for (const fc of b.fallback_completed_conv) {
          if (fc.completed_date.slice(0, 10) <= d) conv += Math.round(Number(fc.cost_paise || 0));
        }
      }

      const cost = rm + conv;

      // Desp(B,d): cumulative despatched up to end of d-1 (strictly < d)
      let cumDespBeforeD = 0;
      let cumDespUpToD = 0;
      for (const dsp of b.despatches) {
        const dt = dsp.despatch_date.slice(0, 10);
        if (dt < d) cumDespBeforeD += Number(dsp.qty || 0);
        if (dt <= d) cumDespUpToD += Number(dsp.qty || 0);
      }

      const prevFullyDespatched = cumDespBeforeD + 1e-6 >= batchQty;
      const share = Math.min(1, Math.max(0, cumDespBeforeD / batchQty));
      const blocked = prevFullyDespatched ? 0 : Math.max(0, Math.round(cost * (1 - share)));
      const lessDesp = Math.max(0, Math.round(cost * share));

      // Completed qty at last operation up to end of day d
      let completedQtyOnD = 0;
      if (b.last_op_completed_qty_by_date) {
        const keys = Object.keys(b.last_op_completed_qty_by_date).filter((k) => k <= d).sort();
        if (keys.length > 0) completedQtyOnD = Number(b.last_op_completed_qty_by_date[keys[keys.length - 1]] || 0);
      }
      if (b.last_op_completed_qty_events) {
        for (const ev of b.last_op_completed_qty_events) {
          if (ev.date.slice(0, 10) <= d) completedQtyOnD = Math.max(completedQtyOnD, Number(ev.qty_done || 0));
        }
      }
      // If batch was despatched already, at least that qty must have completed
      completedQtyOnD = Math.max(completedQtyOnD, cumDespUpToD);
      const fgShare = Math.min(1 - share, Math.max(0, (completedQtyOnD - cumDespBeforeD) / batchQty));
      const fgWaiting = prevFullyDespatched ? 0 : Math.min(blocked, Math.max(0, Math.round(cost * fgShare)));
      const wip = Math.max(0, blocked - fgWaiting);

      // Idle material: RM on batch whose first operation had not started on or before d
      const firstStarted = b.first_op_actual_start_date ? b.first_op_actual_start_date.slice(0, 10) : null;
      const idleRm = !firstStarted || d < firstStarted ? Math.max(0, Math.round(rm)) : 0;

      orderRm += Math.round(rm);
      orderConv += Math.round(conv);
      orderLessDesp += lessDesp;
      orderBlocked += blocked;
      orderFg += fgWaiting;
      orderWip += wip;
      orderIdleRm += idleRm;
    }

    const advanceOnD =
      order.confirmed_at && d >= order.confirmed_at.slice(0, 10)
        ? Math.max(0, Math.round(order.advance_received_paise || 0))
        : 0;
    const netBlocked = Math.max(0, orderBlocked - advanceOnD);

    daily.push({
      date: d,
      rm_paise: orderRm,
      conv_paise: orderConv,
      despatched_paise: orderLessDesp,
      blocked_paise: orderBlocked,
      fg_waiting_paise: orderFg,
      wip_paise: orderWip,
      idle_rm_paise: orderIdleRm,
      advance_paise: advanceOnD,
      net_paise: netBlocked,
    });
  }

  const capitalDays = daily.reduce((s, r) => s + r.blocked_paise, 0);
  const daysBlocked = daily.length;
  const avgBlocked = daysBlocked > 0 ? Math.round(capitalDays / daysBlocked) : 0;
  let peakPaise = 0;
  let peakDate: string | null = null;
  for (const r of daily) {
    if (r.blocked_paise > peakPaise) {
      peakPaise = r.blocked_paise;
      peakDate = r.date;
    }
  }
  const costOfCapital = Math.round((capitalDays * (capitalCostRatePct / 100)) / 365);
  const idleTodayRow = daily.find((r) => r.date === today);

  return {
    first_issue_date: firstIssueDate,
    end_date: calcEnd,
    span_days: daysBlocked,
    daily,
    summary: {
      avg_blocked_paise: avgBlocked,
      peak_paise: peakPaise,
      peak_date: peakDate,
      capital_days_paise: capitalDays,
      cost_of_capital_paise: costOfCapital,
      days_blocked: daysBlocked,
      idle_rm_today_paise: idleTodayRow?.idle_rm_paise ?? 0,
    },
  };
}

/**
 * Section 13.3 & T24 Portfolio figure over [periodFrom, periodTo]:
 * Sum over all orders, over all days d in [from, to] of V(O,d), divided by D calendar days in [from, to].
 */
export function computePortfolioCapitalBlocked(
  dailyRows: Array<{
    date: string;
    order_id: string;
    blocked_paise: number;
    advance_paise?: number;
    idle_rm_paise?: number;
  }>,
  periodFrom: string,
  periodTo: string,
  capitalCostRatePct = 12,
): {
  days: number;
  total_capital_days_paise: number;
  avg_blocked_paise: number;
  peak_paise: number;
  peak_date: string | null;
  cost_of_capital_paise: number;
  daily_totals: Array<{ date: string; blocked_paise: number; net_paise: number; idle_rm_paise: number }>;
} {
  const dates = enumerateIstDates(periodFrom, periodTo);
  const D = Math.max(1, dates.length);
  const byDate = new Map<string, { blocked: number; net: number; idle: number }>();
  for (const dt of dates) byDate.set(dt, { blocked: 0, net: 0, idle: 0 });

  for (const r of dailyRows) {
    const dt = r.date.slice(0, 10);
    const cur = byDate.get(dt);
    if (!cur) continue;
    const b = Math.max(0, Math.round(r.blocked_paise || 0));
    const adv = Math.max(0, Math.round(r.advance_paise || 0));
    cur.blocked += b;
    cur.net += Math.max(0, b - adv);
    cur.idle += Math.max(0, Math.round(r.idle_rm_paise || 0));
  }

  let totalCapitalDays = 0;
  let peakPaise = 0;
  let peakDate: string | null = null;
  const dailyTotals: Array<{ date: string; blocked_paise: number; net_paise: number; idle_rm_paise: number }> = [];

  for (const dt of dates) {
    const v = byDate.get(dt)!;
    totalCapitalDays += v.blocked;
    if (v.blocked > peakPaise) {
      peakPaise = v.blocked;
      peakDate = dt;
    }
    dailyTotals.push({ date: dt, blocked_paise: v.blocked, net_paise: v.net, idle_rm_paise: v.idle });
  }

  const avgBlocked = Math.round(totalCapitalDays / D);
  const costOfCapital = Math.round((totalCapitalDays * (capitalCostRatePct / 100)) / 365);

  return {
    days: D,
    total_capital_days_paise: totalCapitalDays,
    avg_blocked_paise: avgBlocked,
    peak_paise: peakPaise,
    peak_date: peakDate,
    cost_of_capital_paise: costOfCapital,
    daily_totals: dailyTotals,
  };
}

// ============================================================
// 13.4 On-time delivery (T25)
// ============================================================
export interface DeliveryBatchInput {
  batch_id: string;
  batch_code: string;
  order_no: string;
  due_date: string; // YYYY-MM-DD
  qty: number;
  despatched_qty: number;
  last_despatch_date: string | null; // YYYY-MM-DD when full qty was reached
  status: string;
}

export function computeOnTimeDelivery(
  batchesDueInPeriod: DeliveryBatchInput[],
  today: string,
  toleranceDays = 0,
): {
  total_due: number;
  on_time: number;
  late_batches: number;
  late_done: number;
  open_past_due: number;
  on_time_pct: number | null;
  avg_delay_days: number | null;
  late_details: Array<{
    batch_id: string;
    batch_code: string;
    order_no: string;
    due_date: string;
    despatched_date: string | null;
    delay_days: number;
  }>;
} {
  const active = batchesDueInPeriod.filter((b) => b.status !== 'Cancelled');
  const totalDue = active.length;
  if (totalDue === 0) {
    return {
      total_due: 0,
      on_time: 0,
      late_batches: 0,
      late_done: 0,
      open_past_due: 0,
      on_time_pct: null,
      avg_delay_days: null,
      late_details: [],
    };
  }

  let onTime = 0;
  let lateDone = 0;
  let openPastDue = 0;
  const lateDoneDelays: number[] = [];
  const lateDetails: Array<{
    batch_id: string;
    batch_code: string;
    order_no: string;
    due_date: string;
    despatched_date: string | null;
    delay_days: number;
  }> = [];

  for (const b of active) {
    const due = b.due_date.slice(0, 10);
    const tolDate = addIstDays(due, Math.max(0, toleranceDays));
    const fullyDespatched = b.despatched_qty + 1e-6 >= b.qty && b.last_despatch_date !== null;

    if (fullyDespatched) {
      const ld = b.last_despatch_date!.slice(0, 10);
      if (ld <= tolDate) {
        onTime += 1;
      } else {
        lateDone += 1;
        const delay = Math.max(0, istCalendarDaysBetween(due, ld));
        lateDoneDelays.push(delay);
        lateDetails.push({
          batch_id: b.batch_id,
          batch_code: b.batch_code,
          order_no: b.order_no,
          due_date: due,
          despatched_date: ld,
          delay_days: delay,
        });
      }
    } else if (today > tolDate) {
      openPastDue += 1;
      const delay = Math.max(0, istCalendarDaysBetween(due, today));
      lateDetails.push({
        batch_id: b.batch_id,
        batch_code: b.batch_code,
        order_no: b.order_no,
        due_date: due,
        despatched_date: null,
        delay_days: delay,
      });
    }
  }

  const lateBatches = lateDone + openPastDue;
  const onTimePct = Math.round((onTime / totalDue) * 1000) / 10;
  // Section 13.4 & T25: Average delay days is computed over the despatched late batches only
  const avgDelayDays =
    lateDoneDelays.length > 0
      ? Math.round((lateDoneDelays.reduce((s, d) => s + d, 0) / lateDoneDelays.length) * 10) / 10
      : null;

  return {
    total_due: totalDue,
    on_time: onTime,
    late_batches: lateBatches,
    late_done: lateDone,
    open_past_due: openPastDue,
    on_time_pct: onTimePct,
    avg_delay_days: avgDelayDays,
    late_details: lateDetails,
  };
}

// ============================================================
// 13.5 OEE (T26)
// ============================================================
export interface MachineOeeInput {
  scheduled_working_min: number;
  downtime_in_working_min: number;
  standard_min_completed: number; // sum of (setup_min + run_min_per_unit * qty_done) / speed_factor
  run_min_actual: number;         // actual Started->Paused/Completed minutes
  qty_done: number;
  qty_scrap: number;
}

export interface MachineOeeResult {
  availability_pct: number | null;
  performance_pct: number | null;
  quality_pct: number | null;
  oee_pct: number | null;
  oee_raw_pct: number | null;
}

export function computeMachineOee(input: MachineOeeInput): MachineOeeResult {
  const sched = Math.max(0, input.scheduled_working_min);
  const dt = Math.max(0, Math.min(sched, input.downtime_in_working_min));
  const availability = sched > 0 ? (sched - dt) / sched : null;

  if (input.qty_done <= 0) {
    return {
      availability_pct: availability !== null ? Math.round(availability * 1000) / 10 : null,
      performance_pct: null,
      quality_pct: null,
      oee_pct: null,
      oee_raw_pct: null,
    };
  }

  const performance = input.run_min_actual > 0 ? Math.min(1, input.standard_min_completed / input.run_min_actual) : null;
  const quality = input.qty_done > 0 ? Math.max(0, (input.qty_done - Math.max(0, input.qty_scrap)) / input.qty_done) : null;
  const oee = availability !== null && performance !== null && quality !== null ? availability * performance * quality : null;

  return {
    availability_pct: availability !== null ? Math.round(availability * 1000) / 10 : null,
    performance_pct: performance !== null ? Math.round(performance * 1000) / 10 : null,
    quality_pct: quality !== null ? Math.round(quality * 1000) / 10 : null,
    oee_pct: oee !== null ? Math.round(oee * 1000) / 10 : null,
    oee_raw_pct: oee !== null ? Math.round(oee * 10000) / 100 : null,
  };
}

export function getOeeHintIfDiffers(measured90dPct: number | null, planningOeePct: number): string | null {
  if (measured90dPct === null) return null;
  if (Math.abs(measured90dPct - planningOeePct) <= 5) return null;
  return `Measured OEE over the last 90 days is ${Math.round(measured90dPct)} percent; planning OEE is ${Math.round(planningOeePct)} percent.`;
}

// ============================================================
// 26.9 Constraint measures
// ============================================================
export interface ConstraintBatchThroughputInput {
  batch_code: string;
  despatched_qty: number;
  batch_qty: number;
  unit_price_paise: number | null;
  rm_cost_paise: number;
  constraint_minutes: number;
}

export function computeConstraintBatchThroughput(b: ConstraintBatchThroughputInput): {
  batch_code: string;
  throughput_paise: number;
  constraint_minutes: number;
  per_constraint_hour_paise: number | null;
} | null {
  if (b.unit_price_paise === null || b.unit_price_paise === undefined) return null;
  const batchQty = Math.max(0.0001, b.batch_qty);
  const share = Math.min(1, Math.max(0, b.despatched_qty / batchQty));
  const revenue = Math.round(b.despatched_qty * b.unit_price_paise);
  const rmDespatched = Math.round(b.rm_cost_paise * share);
  const T = revenue - rmDespatched;
  const perHour = b.constraint_minutes > 0 ? Math.round(T / (b.constraint_minutes / 60)) : null;
  return {
    batch_code: b.batch_code,
    throughput_paise: T,
    constraint_minutes: b.constraint_minutes,
    per_constraint_hour_paise: perHour,
  };
}

// ============================================================
// 10.6 Despatch status helpers (T40)
// ============================================================
export function deriveDespatchStatuses(params: {
  batches: Array<{ id: string; qty: number; despatched_qty: number; completed_all_ops: boolean; started_any_op: boolean; released: boolean }>;
}): {
  batchStatuses: Map<string, string>;
  orderStatus: string;
} {
  const batchStatuses = new Map<string, string>();
  let totalBatches = 0;
  let despatchedFull = 0;
  let anyDespatched = 0;
  let allReadyOrDespatched = 0;

  for (const b of params.batches) {
    totalBatches += 1;
    let st = 'Planned';
    if (b.despatched_qty + 1e-6 >= b.qty && b.qty > 0) {
      st = 'Despatched';
      despatchedFull += 1;
      anyDespatched += 1;
      allReadyOrDespatched += 1;
    } else if (b.despatched_qty > 1e-6) {
      st = 'Partly despatched';
      anyDespatched += 1;
      if (b.completed_all_ops) allReadyOrDespatched += 1;
    } else if (b.completed_all_ops) {
      st = 'Completed';
      allReadyOrDespatched += 1;
    } else if (b.started_any_op) {
      st = 'In progress';
    } else if (b.released) {
      st = 'Released';
    }
    batchStatuses.set(b.id, st);
  }

  let orderStatus = 'In production';
  if (totalBatches > 0 && despatchedFull === totalBatches) {
    orderStatus = 'Despatched';
  } else if (anyDespatched > 0) {
    orderStatus = 'Partly despatched';
  } else if (totalBatches > 0 && allReadyOrDespatched === totalBatches) {
    orderStatus = 'Ready to despatch';
  }

  return { batchStatuses, orderStatus };
}
