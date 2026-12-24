/**
 * Stage 6 — Shop Floor, Despatch, Capital Blocked, Dashboard, Metrics, Shifts & PDF Tests.
 * Covers acceptance tests T13–T16, T21–T26, T39–T41, T43, T45, T84, Section 26.9,
 * single-client sequential query guarantee, and client->server API contract coverage.
 */

import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {
  aggregateOtdMetrics,
  computeConstraintBatchThroughput,
  computeMachineOee,
  computeOnTimeDelivery,
  computeOpenOrderAgeing,
  computeOrderCapitalBlocked,
  computeOrderOtd,
  computePortfolioCapitalBlocked,
  deriveDespatchStatuses,
  formatInrPaise,
  getOeeHintIfDiffers,
} from '../src/shared/metrics.js';
import {
  formatFloorTemplate,
  getFloorStrings,
  translateFloorApiError,
} from '../src/shared/floorI18n.js';
import { apiFetch } from '../src/lib/api.js';
import { computeShiftTargets } from '../src/shared/planning.js';
import { buildPdfBuffer } from '../src/server/pdf.js';
import { createApiApp } from '../src/server/app.js';
import { canView } from '../src/shared/rbac.js';
import {
  computeAndPersistCapitalDailyRangeWithRunner,
  completeFloorOperationTx,
  createDespatchTx,
  deleteDespatchTx,
  getDueForDespatchList,
  getFloorMyJobs,
  pauseFloorOperationTx,
  reportFloorProblemTx,
  resumeFloorOperationTx,
  runDailyCapitalSnapshotJob,
  startFloorOperationTx,
  updateDespatchTx,
  updateFloorQuantityTx,
} from '../src/server/stage6/service.js';
import type { Role } from '../src/shared/constants.js';
import { query } from '../src/server/db/pool.js';
import { hashPassword, hashToken } from '../src/server/auth/password.js';
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, SESSION_COOKIE_NAME } from '../src/server/auth/cookies.js';

describe('Stage 6 — Pure Math & Spec Acceptance Tests (T21–T26, T40, T41, T84, 26.9)', () => {
  it('T21: Order-to-despatch period stages S1..S4, target_days, delay_days, and partial vs last batch', () => {
    const res = computeOrderOtd({
      order_no: 'SO-26-0001',
      confirmed_at: '2026-12-01',
      released_at: '2026-12-02',
      first_start: '2026-12-04',
      last_op_end: '2026-12-08',
      first_despatch: '2026-12-09',
      last_despatch: '2026-12-11',
      earliest_due_date: '2026-12-10',
      latest_due_date: '2026-12-10',
      order_value_paise: 1_000_000,
    });
    assert.ok(res);
    assert.equal(res.s1, 1); // 01 -> 02
    assert.equal(res.s2, 2); // 02 -> 04
    assert.equal(res.s3, 4); // 04 -> 08
    assert.equal(res.s4, 3); // 08 -> 11
    assert.equal(res.otd_days, 10); // 01 -> 11
    assert.equal(res.target_days, 9); // 01 -> 10
    assert.equal(res.delay_days, 1); // 10 -> 11
    assert.equal(res.first_batch_otd, 8); // 01 -> 09
    assert.equal(res.last_batch_otd, 10);
    assert.equal(res.s1! + res.s2! + res.s3! + res.s4!, res.otd_days);
  });

  it('T22: OTD aggregates (avg, weighted avg, median, P90, min/max) and open-order ageing buckets', () => {
    const agg = aggregateOtdMetrics([
      { otd_days: 5, value_paise: 10_000 },
      { otd_days: 10, value_paise: 20_000 },
      { otd_days: 12, value_paise: 30_000 },
      { otd_days: 15, value_paise: 40_000 },
      { otd_days: 20, value_paise: 100_000 },
    ]);
    assert.equal(agg.orders_counted, 5);
    assert.equal(agg.avg_otd_days, 12.4);
    assert.equal(agg.median, 12);
    assert.equal(agg.p90, 20);
    assert.equal(agg.min, 5);
    assert.equal(agg.max, 20);
    // Weighted: (5*10k + 10*20k + 12*30k + 15*40k + 20*100k) / 200k = 3210k / 200k = 16.05 -> 16.1
    assert.equal(agg.weighted_otd_days, 16.1);

    const ageing = computeOpenOrderAgeing(
      [
        { confirmed_at: '2026-12-18', blocked_paise: 100_000 }, // 2d -> 0-7
        { confirmed_at: '2026-12-10', blocked_paise: 200_000 }, // 10d -> 8-14
        { confirmed_at: '2026-11-25', blocked_paise: 300_000 }, // 25d -> 15-30
        { confirmed_at: '2026-11-01', blocked_paise: 400_000 }, // 49d -> 31-60
        { confirmed_at: '2026-09-01', blocked_paise: 500_000 }, // 110d -> 60+
      ],
      '2026-12-20',
    );
    assert.deepEqual(
      ageing.map((b) => [b.bucket, b.open_orders, b.blocked_paise]),
      [
        ['0-7', 1, 100_000],
        ['8-14', 1, 200_000],
        ['15-30', 1, 300_000],
        ['31-60', 1, 400_000],
        ['60+', 1, 500_000],
      ],
    );
  });

  it('T23: Capital blocked daily series, partial despatch release, idle RM, advance offset & cost of capital', () => {
    const cap = computeOrderCapitalBlocked(
      {
        order_id: 'ord-t23',
        order_no: 'SO-26-0023',
        order_status: 'Despatched',
        confirmed_at: '2026-12-01',
        advance_received_paise: 2_000_000, // ₹20,000
        batches: [
          {
            batch_id: 'b-1',
            batch_qty: 100,
            first_op_actual_start_date: '2026-12-03',
            issues: [{ issued_date: '2026-12-02', cost_paise: 10_000_000 }], // ₹1,00,000 RM on 02-Dec
            conv_daily_additions_paise: {
              '2026-12-03': 750_000, // ₹7,500
              '2026-12-04': 750_000, // ₹7,500
            },
            last_op_completed_qty_by_date: {
              '2026-12-04': 100,
            },
            despatches: [
              { despatch_date: '2026-12-05', qty: 50 }, // 50% despatched on 05-Dec -> blocked drops from 06-Dec
              { despatch_date: '2026-12-09', qty: 50 }, // 100% despatched on 09-Dec -> ends span on 09-Dec
            ],
          },
        ],
      },
      '2026-12-15',
      12,
    );

    assert.equal(cap.first_issue_date, '2026-12-02');
    assert.equal(cap.end_date, '2026-12-09');
    assert.equal(cap.span_days, 8); // Dec 2..9 inclusive

    const byDate = new Map(cap.daily.map((r) => [r.date, r]));
    // 02-Dec: before first op start -> RM ₹1,00,000 is idle material!
    assert.equal(byDate.get('2026-12-02')?.blocked_paise, 10_000_000);
    assert.equal(byDate.get('2026-12-02')?.idle_rm_paise, 10_000_000);
    assert.equal(byDate.get('2026-12-02')?.net_paise, 8_000_000); // less ₹20,000 advance

    // 03-Dec: op started -> idle_rm = 0, conv = ₹7,500 -> blocked = ₹1,07,500
    assert.equal(byDate.get('2026-12-03')?.blocked_paise, 10_750_000);
    assert.equal(byDate.get('2026-12-03')?.idle_rm_paise, 0);

    // 04-Dec: conv = ₹15,000 -> cost = ₹1,15,000, completed qty = 100 -> FG waiting = ₹1,15,000
    assert.equal(byDate.get('2026-12-04')?.blocked_paise, 11_500_000);
    assert.equal(byDate.get('2026-12-04')?.fg_waiting_paise, 11_500_000);

    // 05-Dec: despatched on 05-Dec applies from 06-Dec; on 05-Dec still ₹1,15,000
    assert.equal(byDate.get('2026-12-05')?.blocked_paise, 11_500_000);

    // 06-Dec..09-Dec: 50% despatched -> blocked = ₹57,500
    for (const d of ['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09']) {
      assert.equal(byDate.get(d)?.blocked_paise, 5_750_000, `Expected half blocked on ${d}`);
      assert.equal(byDate.get(d)?.despatched_paise, 5_750_000);
    }

    // Capital-days = 10_000_000 + 10_750_000 + 11_500_000*2 + 5_750_000*4 = 66_750_000 paise (₹6,67,500)
    assert.equal(cap.summary.capital_days_paise, 66_750_000);
    assert.equal(cap.summary.peak_paise, 11_500_000);
    assert.equal(cap.summary.avg_blocked_paise, Math.round(66_750_000 / 8));
    assert.equal(cap.summary.cost_of_capital_paise, Math.round((66_750_000 * 0.12) / 365));
  });

  it('T24: Portfolio capital blocked sums daily values across orders and divides by D calendar days in window', () => {
    const port = computePortfolioCapitalBlocked(
      [
        { date: '2026-12-01', order_id: 'o1', blocked_paise: 10_000_000, advance_paise: 0 },
        { date: '2026-12-02', order_id: 'o1', blocked_paise: 10_000_000, advance_paise: 0 },
        { date: '2026-12-02', order_id: 'o2', blocked_paise: 6_000_000, advance_paise: 1_000_000 },
        { date: '2026-12-03', order_id: 'o2', blocked_paise: 6_000_000, advance_paise: 1_000_000 },
      ],
      '2026-12-01',
      '2026-12-04', // 4 calendar days (day 4 has ₹0)
      12,
    );
    assert.equal(port.days, 4);
    assert.equal(port.total_capital_days_paise, 32_000_000);
    assert.equal(port.avg_blocked_paise, 8_000_000); // ₹3,20,000 / 4 days = ₹80,000/day
    assert.equal(port.peak_paise, 16_000_000); // 02-Dec
    assert.equal(port.peak_date, '2026-12-02');
    assert.equal(formatInrPaise(8_000_000), '₹80,000');
  });

  it('T25: On-time delivery % respects tolerance, excludes open from avg_delay_days, counts open_past_due', () => {
    const res = computeOnTimeDelivery(
      [
        { batch_id: '1', batch_code: 'B1', order_no: 'SO1', due_date: '2026-12-10', qty: 10, despatched_qty: 10, last_despatch_date: '2026-12-10', status: 'Despatched' },
        { batch_id: '2', batch_code: 'B2', order_no: 'SO2', due_date: '2026-12-10', qty: 10, despatched_qty: 10, last_despatch_date: '2026-12-11', status: 'Despatched' }, // within +1 tol
        { batch_id: '3', batch_code: 'B3', order_no: 'SO3', due_date: '2026-12-10', qty: 10, despatched_qty: 10, last_despatch_date: '2026-12-14', status: 'Despatched' }, // 4d late
        { batch_id: '4', batch_code: 'B4', order_no: 'SO4', due_date: '2026-12-10', qty: 10, despatched_qty: 5, last_despatch_date: null, status: 'Partly despatched' }, // open past due (5d)
      ],
      '2026-12-15',
      1,
    );
    assert.equal(res.total_due, 4);
    assert.equal(res.on_time, 2);
    assert.equal(res.late_done, 1);
    assert.equal(res.open_past_due, 1);
    assert.equal(res.late_batches, 2);
    assert.equal(res.on_time_pct, 50);
    // Average delay ONLY over despatched late batches (4 days, NOT including open 5d)
    assert.equal(res.avg_delay_days, 4);
  });

  it('T26: Machine OEE = Availability * Performance * Quality, null when qty_done=0, and 5% drift hint', () => {
    const oee = computeMachineOee({
      scheduled_working_min: 1000,
      downtime_in_working_min: 100, // Avail = 90%
      standard_min_completed: 720,
      run_min_actual: 900, // Perf = 80%
      qty_done: 100,
      qty_scrap: 5, // Qual = 95%
    });
    assert.equal(oee.availability_pct, 90);
    assert.equal(oee.performance_pct, 80);
    assert.equal(oee.quality_pct, 95);
    assert.equal(oee.oee_pct, 68.4); // 0.9 * 0.8 * 0.95 = 0.684

    const zero = computeMachineOee({
      scheduled_working_min: 480,
      downtime_in_working_min: 48,
      standard_min_completed: 0,
      run_min_actual: 0,
      qty_done: 0,
      qty_scrap: 0,
    });
    assert.equal(zero.availability_pct, 90);
    assert.equal(zero.oee_pct, null);

    assert.equal(getOeeHintIfDiffers(83, 85), null);
    assert.equal(
      getOeeHintIfDiffers(68.4, 85),
      'Measured OEE over the last 90 days is 68 percent; planning OEE is 85 percent.',
    );
  });

  it('Section 26.9: Throughput (T) and Throughput per constraint hour', () => {
    const r = computeConstraintBatchThroughput({
      batch_code: 'B-TH',
      despatched_qty: 50,
      batch_qty: 100,
      unit_price_paise: 100_000, // ₹1,000 -> rev = ₹50,000 (5_000_000p)
      rm_cost_paise: 4_000_000, // ₹40,000 full -> ₹20,000 (2_000_000p) despatched
      constraint_minutes: 120, // 2 constraint hours
    });
    assert.ok(r);
    assert.equal(r.throughput_paise, 3_000_000);
    assert.equal(r.per_constraint_hour_paise, 1_500_000);
    assert.equal(
      computeConstraintBatchThroughput({
        batch_code: 'B-NOPRICE',
        despatched_qty: 10,
        batch_qty: 10,
        unit_price_paise: null,
        rm_cost_paise: 100_000,
        constraint_minutes: 60,
      }),
      null,
    );
  });

  it('T40: deriveDespatchStatuses derives batch and order status across partial & full despatches', () => {
    const ready = deriveDespatchStatuses({
      batches: [
        { id: 'b1', qty: 50, despatched_qty: 0, completed_all_ops: true, started_any_op: true, released: true },
        { id: 'b2', qty: 50, despatched_qty: 0, completed_all_ops: true, started_any_op: true, released: true },
      ],
    });
    assert.equal(ready.orderStatus, 'Ready to despatch');

    const partial = deriveDespatchStatuses({
      batches: [
        { id: 'b1', qty: 50, despatched_qty: 50, completed_all_ops: true, started_any_op: true, released: true },
        { id: 'b2', qty: 50, despatched_qty: 20, completed_all_ops: true, started_any_op: true, released: true },
      ],
    });
    assert.equal(partial.batchStatuses.get('b1'), 'Despatched');
    assert.equal(partial.batchStatuses.get('b2'), 'Partly despatched');
    assert.equal(partial.orderStatus, 'Partly despatched');

    const full = deriveDespatchStatuses({
      batches: [
        { id: 'b1', qty: 50, despatched_qty: 50, completed_all_ops: true, started_any_op: true, released: true },
        { id: 'b2', qty: 50, despatched_qty: 50, completed_all_ops: true, started_any_op: true, released: true },
      ],
    });
    assert.equal(full.orderStatus, 'Despatched');
  });

  it('T41: computeShiftTargets splits whole units cleanly without drift across shifts', () => {
    const t0 = Date.parse('2026-12-21T08:00:00+05:30');
    const curve = computeShiftTargets(100, true, [
      { shift_code: 'A', date: '2026-12-21', start_ms: t0, end_ms: t0 + 8 * 3_600_000, op_working_min_in_shift: 180 },
      { shift_code: 'B', date: '2026-12-21', start_ms: t0 + 8 * 3_600_000, end_ms: t0 + 16 * 3_600_000, op_working_min_in_shift: 300 },
      { shift_code: 'A', date: '2026-12-22', start_ms: t0 + 24 * 3_600_000, end_ms: t0 + 32 * 3_600_000, op_working_min_in_shift: 120 },
    ]);
    assert.equal(curve.reduce((s, r) => s + r.target, 0), 100);
    assert.deepEqual(curve.map((r) => r.target), [30, 50, 20]);
  });

  it('T84: Operator UI supports en/hi/bn translations with English fallback and template formatting', () => {
    const en = getFloorStrings('en');
    const hi = getFloorStrings('hi');
    const bn = getFloorStrings('bn');
    const unknown = getFloorStrings('fr');

    assert.equal(en.title, 'My Jobs');
    assert.equal(unknown.title, 'My Jobs');
    assert.notEqual(hi.title, en.title);
    assert.notEqual(bn.title, en.title);

    for (const k of Object.keys(en.apiErrors)) {
      assert.ok(hi.apiErrors[k], `Missing hi apiErrors.${k}`);
      assert.ok(bn.apiErrors[k], `Missing bn apiErrors.${k}`);
    }
    for (const k of Object.keys(en.statuses)) {
      assert.ok(hi.statuses[k] && hi.statuses[k] !== en.statuses[k], `Missing or untranslated hi statuses.${k}`);
      assert.ok(bn.statuses[k] && bn.statuses[k] !== en.statuses[k], `Missing or untranslated bn statuses.${k}`);
    }
    assert.notEqual(hi.loading, en.loading);
    assert.notEqual(bn.loading, en.loading);
    assert.equal(
      translateFloorApiError('en', 'waiting_for_material', 'fallback'),
      'Waiting for material',
    );
    assert.equal(
      formatFloorTemplate(en.stepCompletedNext, { nextOp: 'Milling', machine: 'VMC-1' }),
      'Step completed. Next: Milling on VMC-1.',
    );
  });

  it('apiFetch handles 204 No Content empty responses without trying to parse JSON', async () => {
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(null, {
        status: 204,
        headers: { 'content-type': 'application/json' },
      })) as typeof fetch;
    try {
      const result = await apiFetch<void>('/api/despatches/00000000-0000-0000-0000-000000000001', {
        method: 'DELETE',
        body: JSON.stringify({ reason: 'Reverse test' }),
      });
      assert.equal(result, undefined);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it('PDF generator produces valid multi-section %PDF-1.4 documents for portrait & landscape reports', () => {
    const pdf = buildPdfBuffer({
      title: 'Shift Plan Test',
      subtitle: 'Grouped by Department',
      filterSummary: 'Period: 2026-12-01 to 2026-12-30',
      orientation: 'portrait',
      pageBreakBetweenSections: true,
      sections: [
        {
          heading: 'Machining',
          columns: [
            { header: 'Machine', width: 100 },
            { header: 'Target', width: 80, align: 'right' },
          ],
          rows: [['LATHE-1', '50 nos']],
          signatureLine: 'Supervisor:',
        },
        {
          heading: 'Assembly',
          columns: [
            { header: 'Machine', width: 100 },
            { header: 'Target', width: 80, align: 'right' },
          ],
          rows: [['ASM-1', '50 nos']],
        },
      ],
    });
    const text = pdf.toString('latin1');
    assert.ok(text.startsWith('%PDF-1.4'));
    assert.ok(text.trimEnd().endsWith('%%EOF'));
    assert.match(text, /Shift Plan Test/);
    assert.match(text, /Supervisor:/);
  });
});

describe('Stage 6 — Client API Route Parity & Single-Client Overlap Guard', () => {
  interface CollectedRoute {
    method: string;
    regex: RegExp;
  }

  function extractExpressRoutes(stack: unknown[], prefix = ''): CollectedRoute[] {
    const routes: CollectedRoute[] = [];
    for (const rawLayer of stack) {
      const layer = rawLayer as {
        route?: { path: string | string[]; methods: Record<string, boolean> };
        name?: string;
        regexp?: RegExp & { fast_slash?: boolean };
        handle?: { stack?: unknown[] };
      };
      if (layer.route) {
        const paths = Array.isArray(layer.route.path) ? layer.route.path : [layer.route.path];
        for (const p of paths) {
          const full = `${prefix}${p === '/' ? '' : p}`.replace(/\/+/g, '/') || '/';
          const pattern = full
            .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            .replace(/:[A-Za-z0-9_]+/g, '[^/]+');
          const re = new RegExp(`^${pattern}/?$`);
          for (const [m, enabled] of Object.entries(layer.route.methods)) {
            if (enabled) routes.push({ method: m.toUpperCase(), regex: re });
          }
        }
      } else if (layer.name === 'router' && layer.handle?.stack) {
        let mountPrefix = prefix;
        if (layer.regexp && !layer.regexp.fast_slash) {
          const src = layer.regexp.source
            .replace(/^\^/, '')
            .replace(/\\\/\?\(\?=\\\/\|\$\)\$?$/, '')
            .replace(/\(\?:\\\/\)\?\$$/, '')
            .replace(/\\\//g, '/');
          if (src && !src.includes('(')) {
            mountPrefix = `${prefix}${src}`.replace(/\/+/g, '/');
          }
        }
        routes.push(...extractExpressRoutes(layer.handle.stack, mountPrefix));
      }
    }
    return routes;
  }

  function walkClientFiles(dir: string): string[] {
    const out: string[] = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (full.includes(`${path.sep}src${path.sep}server`)) continue;
        out.push(...walkClientFiles(full));
      } else if (/\.(ts|tsx)$/.test(entry.name)) {
        out.push(full);
      }
    }
    return out;
  }

  it('every Stage 6 client fetch, downloadWithAuth, and href="/api/..." call matches a mounted Express route', () => {
    const app = createApiApp() as unknown as { _router?: { stack?: unknown[] } };
    assert.ok(app._router?.stack);
    const routes = extractExpressRoutes(app._router.stack);
    const files = walkClientFiles(path.resolve('src'));
    const calls: Array<{ file: string; method: string; url: string }> = [];

    const callRe = /(?:apiFetch|fetch|downloadWithAuth)\s*(?:<[\s\S]*?>)?\s*\(\s*([`'"])(\/api\/[^`'"]*)\1(?:\s*,\s*(?:[^,{)]*,\s*)?\{([^}]*)\})?/g;
    const hrefRe = /href\s*=\s*\{?\s*([`'"])(\/api\/[^`'"]*)\1/g;

    for (const file of files) {
      const code = fs.readFileSync(file, 'utf8');
      let m: RegExpExecArray | null;
      while ((m = callRe.exec(code)) !== null) {
        const rawUrl = m[2];
        const opts = m[3] || '';
        const methodTernary = /method\s*:\s*[^,}]*\?\s*['"]([A-Za-z]+)['"]\s*:\s*['"]([A-Za-z]+)['"]/.exec(opts);
        const methodLiteral = /method\s*:\s*['"]([A-Za-z]+)['"]/.exec(opts);
        const methods = methodTernary
          ? [methodTernary[1].toUpperCase(), methodTernary[2].toUpperCase()]
          : [methodLiteral ? methodLiteral[1].toUpperCase() : 'GET'];
        const urls = rawUrl.includes('/flags/${kind}')
          ? [
              rawUrl.replace('${kind}', 'bom-pending'),
              rawUrl.replace('${kind}', 'route-pending'),
              rawUrl.replace('${kind}', 'material'),
            ]
          : [rawUrl];
        for (const method of methods) {
          for (const url of urls) {
            calls.push({ file: path.relative(process.cwd(), file), method, url });
          }
        }
      }
      while ((m = hrefRe.exec(code)) !== null) {
        calls.push({ file: path.relative(process.cwd(), file), method: 'GET', url: m[2] });
      }
    }

    const missing: string[] = [];
    for (const c of calls) {
      const normalized = c.url
        .replace(/\$\{(?:qs|query)[^/]*$/, '')
        .split('?')[0]
        .replace(/\$\{[^}]*\}/g, '00000000-0000-0000-0000-000000000001')
        .replace(/\/+$/, '');
      const matched = routes.some((r) => (r.method === c.method || r.method === 'ALL') && r.regex.test(normalized));
      if (!matched) {
        missing.push(`${c.method} ${c.url} (in ${c.file})`);
      }
    }
    assert.deepEqual(missing, []);
  });

  it('Stage 6 multi-step service functions never execute overlapping queries on a single pg client', async () => {
    const srcCode = fs.readFileSync(path.resolve('src/server/stage6/service.ts'), 'utf8');
    assert.equal(/\bPromise\.all\b/.test(srcCode), false, 'stage6/service.ts must not use Promise.all on DB calls');

    let inFlight = 0;
    let maxInFlight = 0;
    const mockClient = {
      async query<T extends Record<string, unknown> = Record<string, unknown>>(text: string) {
        inFlight += 1;
        if (inFlight > maxInFlight) maxInFlight = inFlight;
        if (inFlight > 1) {
          inFlight -= 1;
          throw new Error(`Overlapping query on single client: ${text.slice(0, 80)}`);
        }
        await new Promise((r) => setImmediate(r));
        inFlight -= 1;
        return { rows: [] as T[], rowCount: 0, command: 'SELECT', oid: 0, fields: [] } as unknown as import('pg').QueryResult<T>;
      },
    } as unknown as import('pg').PoolClient;

    // Exercising computeAndPersistCapitalDailyRangeWithRunner with empty DB confirms sequential runner compliance
    const out = await computeAndPersistCapitalDailyRangeWithRunner(mockClient, '2026-12-01', '2026-12-02');
    assert.equal(out.rows_written, 0);
    assert.equal(maxInFlight, 1);
  });

  it('T16 RBAC matrix blocks Sales/Planner/Supervisor/Operator/Store/Purchase from capital and allows Admin/Finance/Mgmt', () => {
    for (const r of ['Admin', 'Finance', 'Mgmt'] as Role[]) {
      assert.equal(canView(r, 'capital'), true, `${r} should view capital`);
    }
    for (const r of ['Planner', 'Supervisor', 'Operator', 'Store', 'Purchase', 'Sales'] as Role[]) {
      assert.equal(canView(r, 'capital'), false, `${r} must not view capital`);
    }
  });
});

// Conditional PostgreSQL integration suite (mandatory in CI via REQUIRE_DB_TESTS=1)
const hasTestDb = Boolean(process.env.TEST_DATABASE_URL);
const requireDb = process.env.REQUIRE_DB_TESTS === '1';

describe('Stage 6 — DB Integration (T13–T16, T39, T45, Daily Capital & PDF/Despatch)', { skip: !hasTestDb && !requireDb }, () => {
  after(async () => {
    const { closeTestDatabasePool } = await import('./helpers/cleanTestDb.js');
    await closeTestDatabasePool();
  });

  it('verifies 006 tables and T13–T15, T39, T45, Daily Capital snapshot in a transaction/isolated DB', async () => {
    if (!hasTestDb) assert.fail('TEST_DATABASE_URL is required when REQUIRE_DB_TESTS=1');
    const { withTestDbTransaction } = await import('./helpers/cleanTestDb.js');

    await withTestDbTransaction(async (client) => {
      const tblRes = await client.query<{ tablename: string }>(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename IN ('floor_problem_reports','capital_daily','despatch_number_counters')`,
      );
      assert.equal(tblRes.rows.length, 3);

      // Build clean Stage 6 fixture strictly matching migrations 001–006
      const scenId = (await client.query<{ id: string }>(`SELECT id FROM scenarios WHERE is_live = true LIMIT 1`)).rows[0].id;
      const divId = (await client.query<{ id: string }>(`INSERT INTO divisions (code, name) VALUES ('S6-D', 'S6 Div') RETURNING id`)).rows[0].id;
      const deptId = (await client.query<{ id: string }>(`INSERT INTO departments (code, name, division_id) VALUES ('S6-DP', 'S6 Dept', $1) RETURNING id`, [divId])).rows[0].id;
      const calId = (await client.query<{ id: string }>(`INSERT INTO shift_calendars (code, name) VALUES ('S6-CAL', 'S6 Cal') RETURNING id`)).rows[0].id;
      for (let wd = 0; wd < 7; wd++) {
        await client.query(`INSERT INTO shifts (calendar_id, shift_code, weekday, start_time, end_time) VALUES ($1, 'A', $2, '08:00', '16:00')`, [calId, wd]);
      }
      const empId = (await client.query<{ id: string }>(`INSERT INTO employees (code, name, division_id, department_id, calendar_id, hourly_cost_paise, status) VALUES ('S6-E1', 'Op One', $1, $2, $3, 50000, 'Active') RETURNING id`, [divId, deptId, calId])).rows[0].id;
      const empOtherId = (await client.query<{ id: string }>(`INSERT INTO employees (code, name, division_id, department_id, calendar_id, status) VALUES ('S6-E2', 'Op Two', $1, $2, $3, 'Active') RETURNING id`, [divId, deptId, calId])).rows[0].id;

      const opUser = (await client.query<{ id: string; role: string; employee_id: string | null; name: string }>(
        `INSERT INTO users (name, email, role, employee_id, status) VALUES ('S6 Operator', 's6-op@example.test', 'Operator', $1, 'Active') RETURNING id, role, employee_id, name`,
        [empId],
      )).rows[0];
      const otherOpUser = (await client.query<{ id: string; role: string; employee_id: string | null; name: string }>(
        `INSERT INTO users (name, email, role, employee_id, status) VALUES ('S6 Other', 's6-op2@example.test', 'Operator', $1, 'Active') RETURNING id, role, employee_id, name`,
        [empOtherId],
      )).rows[0];
      const adminUser = (await client.query<{ id: string; role: string; employee_id: string | null; name: string }>(
        `INSERT INTO users (name, email, role, employee_id, status) VALUES ('S6 Admin', 's6-adm@example.test', 'Admin', NULL, 'Active') RETURNING id, role, employee_id, name`,
      )).rows[0];

      const skillId = (await client.query<{ id: string }>(`INSERT INTO skills (code, name) VALUES ('S6-SK', 'Turn Skill') RETURNING id`)).rows[0].id;
      const mgId = (await client.query<{ id: string }>(`INSERT INTO machine_groups (code, name, division_id) VALUES ('S6-MG', 'Turn', $1) RETURNING id`, [divId])).rows[0].id;
      const machId = (await client.query<{ id: string }>(`INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, hourly_cost_paise, status) VALUES ('S6-M1', 'Lathe S6', $1, $2, $3, 120000, 'Available') RETURNING id`, [mgId, deptId, calId])).rows[0].id;
      const mach2Id = (await client.query<{ id: string }>(`INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, hourly_cost_paise, status) VALUES ('S6-M2', 'Lathe S6-2', $1, $2, $3, 120000, 'Available') RETURNING id`, [mgId, deptId, calId])).rows[0].id;
      const custId = (await client.query<{ id: string }>(`INSERT INTO customers (code, name, priority_class) VALUES ('S6-CU', 'S6 Customer', 'A') RETURNING id`)).rows[0].id;
      const fgId = (await client.query<{ id: string }>(`INSERT INTO items (code, name, item_type, uom, division_id) VALUES ('S6-FG', 'S6 Product', 'FG', 'nos', $1) RETURNING id`, [divId])).rows[0].id;
      const rmId = (await client.query<{ id: string }>(`INSERT INTO items (code, name, item_type, uom, std_cost_paise) VALUES ('S6-RM', 'S6 Steel', 'RM', 'kg', 10000) RETURNING id`)).rows[0].id;

      const ordId = (await client.query<{ id: string }>(
        `INSERT INTO orders (order_no, order_type, customer_id, division_id, order_date, priority, status, confirmed_at, advance_received_paise, created_by, updated_by)
         VALUES ('S6-ORD-1', 'Regular', $1, $2, CURRENT_DATE - 3, 'High', 'Released', now() - interval '3 days', 100000, $3, $3) RETURNING id`,
        [custId, divId, adminUser.id],
      )).rows[0].id;
      const olId = (await client.query<{ id: string }>(
        `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, unit_price_paise, created_by, updated_by)
         VALUES ($1, 1, $2, 100, 'nos', CURRENT_DATE + 1, 50000, $3, $3) RETURNING id`,
        [ordId, fgId, adminUser.id],
      )).rows[0].id;
      const jobId = (await client.query<{ id: string }>(
        `INSERT INTO jobs (job_no, order_line_id, qty, due_date, status, released_at, created_by, updated_by)
         VALUES ('S6-J1', $1, 100, CURRENT_DATE + 1, 'Released', now() - interval '2 days', $2, $2) RETURNING id`,
        [olId, adminUser.id],
      )).rows[0].id;
      const batchId = (await client.query<{ id: string }>(
        `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status, created_by, updated_by)
         VALUES ($1, 1, 'S6-B1', 100, CURRENT_DATE + 1, 'Released', $2, $2) RETURNING id`,
        [jobId, adminUser.id],
      )).rows[0].id;

      const op1Id = (await client.query<{ id: string }>(
        `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, planned_minutes, input_qty, output_qty, status, created_by, updated_by)
         VALUES ($1, 'S10', 10, 'Rough Cut', $2, 120, 100, 100, 'Ready', $3, $3) RETURNING id`,
        [batchId, mgId, adminUser.id],
      )).rows[0].id;
      const op2Id = (await client.query<{ id: string }>(
        `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, planned_minutes, input_qty, output_qty, status, created_by, updated_by)
         VALUES ($1, 'S20', 20, 'Finish Cut', $2, 60, 100, 100, 'Scheduled', $3, $3) RETURNING id`,
        [batchId, mgId, adminUser.id],
      )).rows[0].id;
      await client.query(
        `INSERT INTO operation_links (batch_id, predecessor_operation_id, successor_operation_id, link_type, lag_min, transfer_mode, transfer_qty, created_by, updated_by)
         VALUES ($1, $2, $3, 'OVERLAP', 0, 'after_units', 40, $4, $4)`,
        [batchId, op1Id, op2Id, adminUser.id],
      );
      await client.query(
        `INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end)
         VALUES ($1, $3, $4, now(), now() + interval '2 hours'), ($2, $3, $5, now() + interval '1 hour', now() + interval '2 hours')`,
        [op1Id, op2Id, scenId, machId, mach2Id],
      );
      await client.query(
        `INSERT INTO assignments (operation_id, scenario_id, skill_id, employee_id, role, created_by, updated_by)
         VALUES ($1, $3, $4, $5, 'Operator', $6, $6), ($2, $3, $4, $5, 'Operator', $6, $6)`,
        [op1Id, op2Id, scenId, skillId, empId, adminUser.id],
      );

      // Material requirement short -> T13 must block start with 'Waiting for material'
      const mrId = (await client.query<{ id: string }>(
        `INSERT INTO material_requirements (job_id, batch_id, step_code, rm_item_id, required_qty, issued_qty, status, needed_by, created_by, updated_by)
         VALUES ($1, $2, 'S10', $3, 50, 0, 'Short', now(), $4, $4) RETURNING id`,
        [jobId, batchId, rmId, adminUser.id],
      )).rows[0].id;

      await assert.rejects(
        () => startFloorOperationTx(client, op1Id, opUser),
        (err: { status?: number; code?: string; message?: string }) => {
          assert.equal(err.status, 422);
          assert.equal(err.code, 'waiting_for_material');
          assert.equal(err.message, 'Waiting for material');
          return true;
        },
      );

      // Non-assigned operator blocked (403)
      await assert.rejects(
        () => startFloorOperationTx(client, op1Id, otherOpUser),
        (err: { status?: number; code?: string }) => err.status === 403 && err.code === 'forbidden',
      );

      // Issue material -> start op1 succeeds, op2 still blocked on OVERLAP transfer qty 40
      await client.query(`UPDATE material_requirements SET issued_qty = 50, status = 'Issued' WHERE id = $1`, [mrId]);
      await client.query(
        `INSERT INTO material_issues (job_id, batch_id, rm_item_id, qty, issued_by, cost_paise, issued_at, created_by, updated_by)
         VALUES ($1, $2, $3, 50, $4, 500000, now() - interval '2 days', $4, $4)`,
        [jobId, batchId, rmId, adminUser.id],
      );

      const started = await startFloorOperationTx(client, op1Id, opUser, new Date(Date.now() - 3_600_000).toISOString());
      assert.equal(started.status, 'Running');

      // Pause & resume
      const paused = await pauseFloorOperationTx(client, op1Id, opUser, 'Tool change');
      assert.equal(paused.status, 'Paused');
      const resumed = await resumeFloorOperationTx(client, op1Id, opUser);
      assert.equal(resumed.status, 'Running');

      // Op2 blocked waiting for 40 units from Rough Cut
      await assert.rejects(
        () => startFloorOperationTx(client, op2Id, opUser),
        (err: { code?: string }) => err.code === 'transfer_lot_waiting',
      );

      // T14: Partial completion (60/100) without close_short keeps Running!
      const partialComp = await completeFloorOperationTx(client, op1Id, opUser, {
        qty_done: 60,
        qty_scrap: 0,
        close_short: false,
      });
      assert.equal(partialComp.completed, false);
      assert.equal(partialComp.status, 'Running');
      assert.equal(partialComp.warning, 'Less than the planned quantity. The rest will stay open.');

      // Full completion -> Completed, returns next operation info
      const fullComp = await completeFloorOperationTx(client, op1Id, opUser, {
        qty_done: 100,
        qty_scrap: 0,
      });
      assert.equal(fullComp.completed, true);
      assert.equal(fullComp.status, 'Completed');
      assert.equal(fullComp.next_operation?.name, 'Finish Cut');

      // Update qty check & finish op2
      await startFloorOperationTx(client, op2Id, opUser);
      await updateFloorQuantityTx(client, op2Id, opUser, { qty_done: 50, qty_scrap: 0 });
      await assert.rejects(
        () => updateFloorQuantityTx(client, op2Id, opUser, { qty_done: 30, qty_scrap: 0 }),
        (err: { code?: string }) => err.code === 'invalid_qty',
      );
      await completeFloorOperationTx(client, op2Id, opUser, { qty_done: 100, qty_scrap: 0 });

      // Order & batch should now be Ready to despatch
      const ordRow = (await client.query<{ status: string }>(`SELECT status FROM orders WHERE id = $1`, [ordId])).rows[0];
      assert.equal(ordRow.status, 'Ready to despatch');

      // Report problem raises A15 + creates Breakdown downtime
      const prob = await reportFloorProblemTx(client, op2Id, opUser, {
        type: 'Machine breakdown',
        machine_stopped: true,
        note: 'Spindle trip',
      });
      assert.equal(prob.alert_raised, 'A15');
      assert.ok(prob.downtime_id);

      // T15: Despatch partial -> over-despatch refused -> second despatch -> edit version_conflict & delete
      const todayIso = new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10);
      await assert.rejects(
        () => createDespatchTx(client, 'S6-ORD-1', {
          despatch_date: todayIso,
          lines: [{ batch_id: batchId, qty: 120 }],
        }, adminUser.id),
        (err: { status?: number; code?: string; message?: string }) =>
          err.status === 422 && err.code === 'despatch_over' && /cannot be more than 100/.test(err.message || ''),
      );

      const d1 = await createDespatchTx(client, 'S6-ORD-1', {
        despatch_date: todayIso,
        vehicle_no: 'MH12AB1234',
        lines: [{ batch_id: batchId, qty: 40 }],
      }, adminUser.id);
      assert.match(d1.despatch_no, /^DSP-\d{4}-0001$/);
      assert.equal(d1.version, 1);

      const ordPart = (await client.query<{ status: string }>(`SELECT status FROM orders WHERE id = $1`, [ordId])).rows[0];
      assert.equal(ordPart.status, 'Partly despatched');

      // Admin edit increments version; stale version rejected 409
      const d1Upd = await updateDespatchTx(client, d1.id, 1, {
        vehicle_no: 'MH12AB9999',
        reason: 'Corrected truck number',
      }, adminUser.id);
      assert.equal(d1Upd.version, 2);

      await assert.rejects(
        () => updateDespatchTx(client, d1.id, 1, { vehicle_no: 'X', reason: 'Stale edit test' }, adminUser.id),
        (err: { status?: number; code?: string }) => err.status === 409 && err.code === 'version_conflict',
      );

      const d2 = await createDespatchTx(client, 'S6-ORD-1', {
        despatch_date: todayIso,
        lines: [{ batch_id: batchId, qty: 60 }],
      }, adminUser.id);
      const d1Seq = Number(d1.despatch_no.split('-')[2]);
      const d2Seq = Number(d2.despatch_no.split('-')[2]);
      assert.equal(d2Seq, d1Seq + 1, `Expected sequential despatch number after ${d1.despatch_no}, got ${d2.despatch_no}`);
      const ordFull = (await client.query<{ status: string }>(`SELECT status FROM orders WHERE id = $1`, [ordId])).rows[0];
      assert.equal(ordFull.status, 'Despatched');

      // Admin delete restores Partly despatched
      await deleteDespatchTx(client, d2.id, d2.version, 'Cancelled gate pass', adminUser.id);
      const ordAfterDel = (await client.query<{ status: string }>(`SELECT status FROM orders WHERE id = $1`, [ordId])).rows[0];
      assert.equal(ordAfterDel.status, 'Partly despatched');

      // Daily capital snapshot calculation & upsert
      const capSnap = await computeAndPersistCapitalDailyRangeWithRunner(client, todayIso, todayIso, adminUser.id, true);
      assert.ok(capSnap.rows_written >= 1);
      const capRows = await client.query<{ blocked_paise: string }>(`SELECT blocked_paise FROM capital_daily WHERE order_id = $1`, [ordId]);
      assert.ok(capRows.rows.length >= 1);
    }, { cleanBefore: true, cleanAfter: true });
  });

  it('T16, T39, T45 & Recompute Job: HTTP endpoints enforce exact RBAC (Sales 403 / Finance 200), update receipts, and support unlinked operators', async () => {
    if (!hasTestDb) assert.fail('TEST_DATABASE_URL is required when REQUIRE_DB_TESTS=1');
    const { withTestDatabase } = await import('./helpers/cleanTestDb.js');

    await withTestDatabase(async () => {
      const app = createApiApp();
      const server: http.Server = app.listen(0);
      await new Promise<void>((resolve) => server.once('listening', () => resolve()));
      const addr = server.address() as { port: number };
      const baseUrl = `http://127.0.0.1:${addr.port}`;

      const makeSession = async (role: string, employeeId: string | null = null) => {
        const pwHash = await hashPassword('Stage6TestPass9');
        const u = (await query<{ id: string }>(
          `INSERT INTO users (name, email, password_hash, role, employee_id, status)
           VALUES ($1, $2, $3, $4, $5, 'Active') RETURNING id`,
          [`S6 ${role}`, `s6_${role}_${crypto.randomBytes(3).toString('hex')}@example.test`, pwHash, role, employeeId],
        )).rows[0];
        const raw = crypto.randomBytes(16).toString('base64url');
        const csrf = crypto.randomBytes(16).toString('base64url');
        await query(`INSERT INTO sessions (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '4 hours')`, [u.id, hashToken(raw)]);
        return {
          id: u.id,
          cookie: `${SESSION_COOKIE_NAME}=${encodeURIComponent(raw)}; ${CSRF_COOKIE_NAME}=${encodeURIComponent(csrf)}`,
          csrf,
        };
      };

      const call = async (s: { cookie: string; csrf: string }, method: string, p: string, body?: unknown) => {
        const headers: Record<string, string> = { cookie: s.cookie };
        if (method !== 'GET') headers[CSRF_HEADER_NAME] = s.csrf;
        if (body !== undefined) headers['content-type'] = 'application/json';
        const r = await fetch(`${baseUrl}${p}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
        const txt = await r.text();
        let json: Record<string, unknown> = {};
        try { json = JSON.parse(txt) as Record<string, unknown>; } catch { json = {}; }
        return { status: r.status, json, txt };
      };

      try {
        const divId = (await query<{ id: string }>(`INSERT INTO divisions (code, name) VALUES ('H6-D', 'HTTP Div') RETURNING id`)).rows[0].id;
        const custId = (await query<{ id: string }>(`INSERT INTO customers (code, name, priority_class) VALUES ('H6-CU', 'HTTP Cust', 'B') RETURNING id`)).rows[0].id;
        const fgId = (await query<{ id: string }>(`INSERT INTO items (code, name, item_type, uom, division_id) VALUES ('H6-FG', 'HTTP FG', 'FG', 'nos', $1) RETURNING id`, [divId])).rows[0].id;
        const rmId = (await query<{ id: string }>(`INSERT INTO items (code, name, item_type, uom, std_cost_paise) VALUES ('H6-RM', 'HTTP RM', 'RM', 'kg', 5000) RETURNING id`)).rows[0].id;

        const admin = await makeSession('Admin');
        const sales = await makeSession('Sales');
        const finance = await makeSession('Finance');
        const unlinkedOp = await makeSession('Operator', null);

        const ordId = (await query<{ id: string }>(
          `INSERT INTO orders (order_no, order_type, customer_id, division_id, order_date, priority, status, confirmed_at, created_by, updated_by)
           VALUES ('H6-ORD-1', 'Regular', $1, $2, CURRENT_DATE, 'Normal', 'Confirmed', now(), $3, $3) RETURNING id`,
          [custId, divId, admin.id],
        )).rows[0].id;
        await query(
          `INSERT INTO order_lines (order_id, line_no, item_id, qty, uom, due_date, created_by, updated_by)
           VALUES ($1, 1, $2, 10, 'nos', CURRENT_DATE + 3, $3, $3)`,
          [ordId, fgId, admin.id],
        );

        // T16: Sales -> 403 'You do not have access.'; Finance -> 200
        const salesCap = await call(sales, 'GET', '/api/orders/H6-ORD-1/capital');
        assert.equal(salesCap.status, 403);
        assert.equal((salesCap.json.error as { message?: string })?.message, 'You do not have access.');
        const finCap = await call(finance, 'GET', '/api/orders/H6-ORD-1/capital');
        assert.equal(finCap.status, 200);
        const salesMetricsCap = await call(sales, 'GET', '/api/metrics/capital');
        assert.equal(salesMetricsCap.status, 403);

        // T39: PATCH /api/materials/receipts/:id updates date & qty
        const rcpt = (await query<{ id: string }>(
          `INSERT INTO purchase_receipts_expected (item_id, po_no, supplier, qty, expected_date, status, created_by, updated_by)
           VALUES ($1, 'PO-T39', 'Supplier A', 25, CURRENT_DATE + 4, 'Open', $2, $2) RETURNING id`,
          [rmId, admin.id],
        )).rows[0];
        const nextDate = new Date(Date.now() + 8 * 86_400_000).toISOString().slice(0, 10);
        const rcptUpd = await call(admin, 'PATCH', `/api/materials/receipts/${rcpt.id}`, {
          expected_date: nextDate,
          qty: 40,
        });
        assert.equal(rcptUpd.status, 200, rcptUpd.txt);
        assert.equal((rcptUpd.json.item as { qty?: number })?.qty, 40);

        // T45: Unlinked operator gets empty list + employee null; language preference persists
        const myJobs = await getFloorMyJobs({ userId: unlinkedOp.id, employeeId: null, role: 'Operator', range: 'today' });
        assert.equal(myJobs.employee, null);
        assert.equal(myJobs.items.length, 0);
        const langRes = await call(unlinkedOp, 'PUT', '/api/me/language', { language: 'hi' });
        assert.equal(langRes.status, 200);
        assert.equal(langRes.json.language, 'hi');

        // Two-operator strict isolation & close_short despatch cap via HTTP
        const scenId = (await query<{ id: string }>(`SELECT id FROM scenarios WHERE is_live = true LIMIT 1`)).rows[0].id;
        const deptId = (await query<{ id: string }>(`INSERT INTO departments (code, name, division_id) VALUES ('H6-DP', 'HTTP Dept', $1) RETURNING id`, [divId])).rows[0].id;
        const calId = (await query<{ id: string }>(`INSERT INTO shift_calendars (code, name) VALUES ('H6-CAL', 'HTTP Cal') RETURNING id`)).rows[0].id;
        for (let wd = 0; wd < 7; wd++) {
          await query(`INSERT INTO shifts (calendar_id, shift_code, weekday, start_time, end_time) VALUES ($1, 'A', $2, '00:00', '23:59')`, [calId, wd]);
        }
        const skillId = (await query<{ id: string }>(`INSERT INTO skills (code, name) VALUES ('H6-SK', 'HTTP Skill') RETURNING id`)).rows[0].id;
        const mgId = (await query<{ id: string }>(`INSERT INTO machine_groups (code, name, division_id) VALUES ('H6-MG', 'HTTP MG', $1) RETURNING id`, [divId])).rows[0].id;
        const m1Id = (await query<{ id: string }>(`INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, hourly_cost_paise, status) VALUES ('H6-M1', 'HTTP M1', $1, $2, $3, 100000, 'Available') RETURNING id`, [mgId, deptId, calId])).rows[0].id;
        const m2Id = (await query<{ id: string }>(`INSERT INTO machines (code, name, machine_group_id, department_id, calendar_id, hourly_cost_paise, status) VALUES ('H6-M2', 'HTTP M2', $1, $2, $3, 100000, 'Available') RETURNING id`, [mgId, deptId, calId])).rows[0].id;
        const emp1Id = (await query<{ id: string }>(`INSERT INTO employees (code, name, division_id, department_id, calendar_id, hourly_cost_paise, status) VALUES ('H6-E1', 'HTTP Op 1', $1, $2, $3, 50000, 'Active') RETURNING id`, [divId, deptId, calId])).rows[0].id;
        const emp2Id = (await query<{ id: string }>(`INSERT INTO employees (code, name, division_id, department_id, calendar_id, hourly_cost_paise, status) VALUES ('H6-E2', 'HTTP Op 2', $1, $2, $3, 50000, 'Active') RETURNING id`, [divId, deptId, calId])).rows[0].id;
        const opUser1 = await makeSession('Operator', emp1Id);
        const opUser2 = await makeSession('Operator', emp2Id);

        const job2Id = (await query<{ id: string }>(
          `INSERT INTO jobs (job_no, order_line_id, qty, due_date, status, released_at, created_by, updated_by)
           SELECT 'H6-J1', id, 100, CURRENT_DATE + 1, 'Released', now(), $2, $2 FROM order_lines WHERE order_id = $1 LIMIT 1 RETURNING id`,
          [ordId, admin.id],
        )).rows[0].id;
        const b1Id = (await query<{ id: string }>(
          `INSERT INTO batches (job_id, batch_no, batch_code, qty, due_date, status, created_by, updated_by)
           VALUES ($1, 1, 'H6-B1', 100, CURRENT_DATE + 1, 'Released', $2, $2) RETURNING id`,
          [job2Id, admin.id],
        )).rows[0].id;
        const op1Id = (await query<{ id: string }>(
          `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, planned_minutes, input_qty, output_qty, status, created_by, updated_by)
           VALUES ($1, 'S10', 10, 'Op For E1', $2, 60, 100, 100, 'Ready', $3, $3) RETURNING id`,
          [b1Id, mgId, admin.id],
        )).rows[0].id;
        const op2Id = (await query<{ id: string }>(
          `INSERT INTO operations (batch_id, step_code, routing_seq, name, machine_group_id, planned_minutes, input_qty, output_qty, status, created_by, updated_by)
           VALUES ($1, 'S20', 20, 'Op For E2', $2, 60, 100, 100, 'Ready', $3, $3) RETURNING id`,
          [b1Id, mgId, admin.id],
        )).rows[0].id;
        await query(
          `INSERT INTO operation_schedules (operation_id, scenario_id, machine_id, planned_start, planned_end)
           VALUES ($1, $3, $4, now(), now() + interval '1 hour'), ($2, $3, $5, now(), now() + interval '1 hour')`,
          [op1Id, op2Id, scenId, m1Id, m2Id],
        );
        await query(
          `INSERT INTO assignments (operation_id, scenario_id, skill_id, employee_id, role, created_by, updated_by)
           VALUES ($1, $3, $4, $5, 'Operator', $7, $7), ($2, $3, $4, $6, 'Operator', $7, $7)`,
          [op1Id, op2Id, scenId, skillId, emp1Id, emp2Id, admin.id],
        );

        const jobs1 = await call(opUser1, 'GET', '/api/floor/my-jobs?range=today');
        assert.equal(jobs1.status, 200);
        const ids1 = ((jobs1.json.items as Array<{ operation_id: string }>) || []).map((x) => x.operation_id);
        assert.deepEqual(ids1, [op1Id]);
        const jobs2 = await call(opUser2, 'GET', '/api/floor/my-jobs?range=today');
        assert.equal(jobs2.status, 200);
        const ids2 = ((jobs2.json.items as Array<{ operation_id: string }>) || []).map((x) => x.operation_id);
        assert.deepEqual(ids2, [op2Id]);
        const crossStart = await call(opUser2, 'POST', `/api/operations/${op1Id}/start`, {});
        assert.equal(crossStart.status, 403);

        // close_short at 80 out of 100 caps ready_to_despatch at 80
        assert.equal((await call(opUser1, 'POST', `/api/operations/${op1Id}/start`, {})).status, 201);
        assert.equal((await call(opUser1, 'POST', `/api/operations/${op1Id}/complete`, { qty_done: 80, qty_scrap: 0, close_short: true })).status, 201);
        assert.equal((await call(opUser2, 'POST', `/api/operations/${op2Id}/start`, {})).status, 201);
        assert.equal((await call(opUser2, 'POST', `/api/operations/${op2Id}/complete`, { qty_done: 80, qty_scrap: 0, close_short: true })).status, 201);

        const despCtx = await call(admin, 'GET', '/api/orders/H6-ORD-1/despatches');
        assert.equal(despCtx.status, 200);
        const b1Ctx = ((despCtx.json.batches as Array<{ batch_id: string; ready_to_despatch: number }>) || []).find((b) => b.batch_id === b1Id);
        assert.equal(b1Ctx?.ready_to_despatch, 80);
        const overShortDesp = await call(admin, 'POST', '/api/orders/H6-ORD-1/despatches', {
          despatch_date: new Date(Date.now() + 330 * 60_000).toISOString().slice(0, 10),
          lines: [{ batch_id: b1Id, qty: 81 }],
        });
        assert.equal(overShortDesp.status, 422);

        // Dashboard HTTP RBAC: Sales gets avg_capital_blocked_paise === null; Finance gets a number
        const dashSales = await call(sales, 'GET', '/api/dashboard?period=30d');
        assert.equal(dashSales.status, 200);
        assert.equal((dashSales.json.tiles as { avg_capital_blocked_paise?: unknown })?.avg_capital_blocked_paise, null);
        const dashFin = await call(finance, 'GET', '/api/dashboard?period=30d');
        assert.equal(dashFin.status, 200);
        assert.equal(typeof (dashFin.json.tiles as { avg_capital_blocked_paise?: unknown })?.avg_capital_blocked_paise, 'number');

        // Due for despatch helper & daily capital snapshot runner
        const dueList = await getDueForDespatchList(7);
        assert.ok(Array.isArray(dueList));
        const snapRes = await runDailyCapitalSnapshotJob();
        assert.ok(snapRes.dates >= 1);
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    }, { cleanBefore: true, cleanAfter: true });
  });
});
