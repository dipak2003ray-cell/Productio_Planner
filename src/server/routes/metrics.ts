import { Router, type NextFunction, type Request, type Response } from 'express';
import { query } from '../db/pool.js';
import { requireAuth, requireCapability, requireCsrf } from '../auth/middleware.js';
import { canView } from '../../shared/rbac.js';
import { writeAuditLog } from '../audit.js';
import { HttpError } from '../orders/service.js';
import { buildPdfBuffer } from '../pdf.js';
import { formatInrPaise } from '../../shared/metrics.js';
import {
  getDashboardSummary,
  getMetricsCapital,
  getMetricsConstraint,
  getMetricsDelivery,
  getMetricsLeadTime,
  getMetricsMachines,
  getMetricsMaterials,
  getMetricsPeople,
  getOrderCapitalDetail,
} from '../stage6/service.js';

export const metricsRouter = Router();
const guard = [requireAuth, requireCsrf] as const;

function sendErr(res: Response, err: unknown, next: NextFunction) {
  if (err instanceof HttpError) {
    res.status(err.status).json({ error: { code: err.code, message: err.message } });
    return;
  }
  next(err);
}

function parseFilters(req: Request) {
  return {
    period: typeof req.query.period === 'string' ? req.query.period : undefined,
    from: typeof req.query.from === 'string' ? req.query.from : undefined,
    to: typeof req.query.to === 'string' ? req.query.to : undefined,
    division: typeof req.query.division === 'string' ? req.query.division : undefined,
    customer: typeof req.query.customer === 'string' ? req.query.customer : undefined,
    family: typeof req.query.family === 'string' ? req.query.family : undefined,
    group: typeof req.query.group === 'string' ? req.query.group : undefined,
    compare: req.query.compare === 'true',
  };
}

// GET /api/dashboard
metricsRouter.get('/dashboard', ...guard, requireCapability('dashboard', 'view'), async (req, res, next) => {
  try {
    const data = await getDashboardSummary({
      period: typeof req.query.period === 'string' ? req.query.period : '30d',
      canViewCapital: canView(req.user!.role, 'capital'),
      userRole: req.user!.role,
    });
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// GET /api/orders/:orderNo/capital (T16 strict RBAC: 403 'You do not have access.')
metricsRouter.get('/orders/:orderNo/capital', ...guard, async (req, res, next) => {
  try {
    if (!canView(req.user!.role, 'capital')) {
      res.status(403).json({ error: { code: 'forbidden', message: 'You do not have access.' } });
      return;
    }
    const data = await getOrderCapitalDetail(String(req.params.orderNo));
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// GET /api/metrics/filters (filter dropdown options)
metricsRouter.get('/metrics/filters', ...guard, requireCapability('metrics', 'view'), async (_req, res, next) => {
  try {
    const [divs, custs, fams, groups] = await Promise.all([
      query<{ id: string; code: string; name: string }>(`SELECT id, code, name FROM divisions WHERE is_active = true ORDER BY name`),
      query<{ id: string; code: string; name: string }>(`SELECT id, code, name FROM customers WHERE is_active = true ORDER BY name`),
      query<{ family: string }>(`SELECT DISTINCT product_family AS family FROM items WHERE is_active = true AND product_family IS NOT NULL AND product_family <> '' ORDER BY family`),
      query<{ id: string; code: string; name: string }>(`SELECT id, code, name FROM machine_groups WHERE is_active = true ORDER BY name`),
    ]);
    res.json({
      divisions: divs.rows,
      customers: custs.rows,
      families: fams.rows.map((r) => r.family),
      groups: groups.rows,
    });
  } catch (err) {
    sendErr(res, err, next);
  }
});

metricsRouter.get('/metrics/lead-time', ...guard, requireCapability('metrics', 'view'), async (req, res, next) => {
  try {
    const data = await getMetricsLeadTime(parseFilters(req));
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

metricsRouter.get('/metrics/capital', ...guard, async (req, res, next) => {
  try {
    if (!canView(req.user!.role, 'capital')) {
      res.status(403).json({ error: { code: 'forbidden', message: 'You do not have access.' } });
      return;
    }
    const data = await getMetricsCapital(parseFilters(req));
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

metricsRouter.get('/metrics/delivery', ...guard, requireCapability('metrics', 'view'), async (req, res, next) => {
  try {
    const data = await getMetricsDelivery(parseFilters(req));
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

metricsRouter.get('/metrics/machines', ...guard, requireCapability('metrics', 'view'), async (req, res, next) => {
  try {
    const data = await getMetricsMachines(parseFilters(req));
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

metricsRouter.get('/metrics/people', ...guard, requireCapability('metrics', 'view'), async (req, res, next) => {
  try {
    const data = await getMetricsPeople(parseFilters(req));
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

metricsRouter.get('/metrics/materials', ...guard, requireCapability('metrics', 'view'), async (req, res, next) => {
  try {
    const data = await getMetricsMaterials(parseFilters(req));
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

metricsRouter.get('/metrics/constraint', ...guard, async (req, res, next) => {
  try {
    if (!canView(req.user!.role, 'metrics_constraint')) {
      res.status(403).json({ error: { code: 'forbidden', message: 'You do not have access.' } });
      return;
    }
    const data = await getMetricsConstraint(parseFilters(req));
    res.json(data);
  } catch (err) {
    sendErr(res, err, next);
  }
});

// GET /api/metrics/:tab/export.pdf (A4 Landscape PDF with active filters)
metricsRouter.get('/metrics/:tab/export.pdf', ...guard, requireCapability('metrics', 'view'), async (req, res, next) => {
  try {
    const tab = String(req.params.tab);
    if (tab === 'capital' && !canView(req.user!.role, 'capital')) {
      res.status(403).json({ error: { code: 'forbidden', message: 'You do not have access.' } });
      return;
    }
    if (tab === 'constraint' && !canView(req.user!.role, 'metrics_constraint')) {
      res.status(403).json({ error: { code: 'forbidden', message: 'You do not have access.' } });
      return;
    }

    const filters = parseFilters(req);
    let pdfTitle = `Metrics - ${tab}`;
    let rangeLabel = '';
    const sections: Array<{
      heading?: string;
      subheading?: string;
      columns: Array<{ header: string; width: number; align?: 'left' | 'right' }>;
      rows: string[][];
    }> = [];

    if (tab === 'lead-time') {
      const d = await getMetricsLeadTime(filters);
      pdfTitle = 'Metrics - Order-to-Despatch Lead Time';
      rangeLabel = `${d.range.from} to ${d.range.to}`;
      sections.push({
        heading: 'Summary',
        columns: [
          { header: 'Orders', width: 80, align: 'right' },
          { header: 'Avg OTD (d)', width: 100, align: 'right' },
          { header: 'Weighted OTD (d)', width: 120, align: 'right' },
          { header: 'Median OTD (d)', width: 110, align: 'right' },
          { header: 'P90 OTD (d)', width: 100, align: 'right' },
        ],
        rows: [[
          String(d.summary.orders_counted),
          String(d.summary.avg_otd_days ?? '-'),
          String(d.summary.weighted_otd_days ?? '-'),
          String(d.summary.median ?? '-'),
          String(d.summary.p90 ?? '-'),
        ]],
      });
      sections.push({
        heading: 'Orders',
        columns: [
          { header: 'Order', width: 85 },
          { header: 'Customer', width: 130 },
          { header: 'Confirmed', width: 75 },
          { header: 'Last Despatch', width: 80 },
          { header: 'S1', width: 45, align: 'right' },
          { header: 'S2', width: 45, align: 'right' },
          { header: 'S3', width: 45, align: 'right' },
          { header: 'S4', width: 45, align: 'right' },
          { header: 'OTD', width: 55, align: 'right' },
          { header: 'Delay', width: 55, align: 'right' },
        ],
        rows: d.orders.items.map((o) => [
          o.order_no,
          o.customer.name,
          o.confirmed,
          o.last_despatch,
          String(o.s1 ?? '-'),
          String(o.s2 ?? '-'),
          String(o.s3 ?? '-'),
          String(o.s4 ?? '-'),
          String(o.otd_days),
          String(o.delay_days),
        ]),
      });
    } else if (tab === 'capital') {
      const d = await getMetricsCapital(filters);
      pdfTitle = 'Metrics - Capital Blocked';
      rangeLabel = `${d.range.from} to ${d.range.to}`;
      sections.push({
        heading: 'Portfolio Summary',
        columns: [
          { header: 'Avg Blocked', width: 140, align: 'right' },
          { header: 'Peak Blocked', width: 140, align: 'right' },
          { header: 'Peak Date', width: 110 },
          { header: 'Cost of Capital', width: 140, align: 'right' },
          { header: 'Idle Issued Today', width: 140, align: 'right' },
        ],
        rows: [[
          formatInrPaise(d.series.summary.avg_blocked_paise),
          formatInrPaise(d.series.summary.peak_paise),
          d.series.summary.peak_date || '-',
          formatInrPaise(d.series.summary.cost_of_capital_paise),
          formatInrPaise(d.idle_issued_material_paise),
        ]],
      });
      sections.push({
        heading: 'By Order',
        columns: [
          { header: 'Order', width: 95 },
          { header: 'Customer', width: 150 },
          { header: 'Days Blocked', width: 85, align: 'right' },
          { header: 'Avg Blocked', width: 120, align: 'right' },
          { header: 'Peak', width: 120, align: 'right' },
          { header: 'Cost', width: 110, align: 'right' },
        ],
        rows: d.by_order.map((o) => [
          o.order_no,
          o.customer_name,
          String(o.days_blocked),
          formatInrPaise(o.avg_blocked_paise),
          formatInrPaise(o.peak_paise),
          formatInrPaise(o.cost_of_capital_paise),
        ]),
      });
    } else if (tab === 'delivery') {
      const d = await getMetricsDelivery(filters);
      pdfTitle = 'Metrics - On-Time Delivery';
      rangeLabel = `${d.range.from} to ${d.range.to}`;
      sections.push({
        heading: `Summary (On-Time: ${d.on_time_pct ?? '-'}%, Late Batches: ${d.late_batches})`,
        columns: [
          { header: 'Order', width: 90 },
          { header: 'Batch', width: 100 },
          { header: 'Item', width: 160 },
          { header: 'Due Date', width: 80 },
          { header: 'Despatched', width: 80 },
          { header: 'Delay (d)', width: 70, align: 'right' },
          { header: 'Reason', width: 120 },
        ],
        rows: d.late.map((l) => [
          l.order_no,
          l.batch_code,
          l.item.name,
          l.due,
          l.despatched || 'Not yet',
          String(l.delay_days),
          l.reason,
        ]),
      });
    } else if (tab === 'machines') {
      const d = await getMetricsMachines(filters);
      pdfTitle = 'Metrics - Machines & OEE';
      rangeLabel = `${d.range.from} to ${d.range.to}`;
      sections.push({
        heading: 'Machine Performance',
        columns: [
          { header: 'Code', width: 80 },
          { header: 'Machine', width: 150 },
          { header: 'Util %', width: 75, align: 'right' },
          { header: 'Avail %', width: 75, align: 'right' },
          { header: 'Perf %', width: 75, align: 'right' },
          { header: 'Qual %', width: 75, align: 'right' },
          { header: 'OEE %', width: 75, align: 'right' },
          { header: 'Downtime (h)', width: 85, align: 'right' },
        ],
        rows: d.rows.map((r) => [
          r.machine.code,
          r.machine.name,
          String(r.utilisation_pct),
          String(r.availability_pct ?? '-'),
          String(r.performance_pct ?? '-'),
          String(r.quality_pct ?? '-'),
          String(r.oee_pct ?? '-'),
          String(r.downtime_h),
        ]),
      });
    } else if (tab === 'people') {
      const d = await getMetricsPeople(filters);
      pdfTitle = 'Metrics - People';
      rangeLabel = `${d.range.from} to ${d.range.to}`;
      sections.push({
        heading: 'Operator Activity',
        columns: [
          { header: 'Code', width: 90 },
          { header: 'Employee', width: 200 },
          { header: 'Booked (h)', width: 90, align: 'right' },
          { header: 'Utilisation %', width: 100, align: 'right' },
          { header: 'Ops Done', width: 90, align: 'right' },
          { header: 'Qty Done', width: 90, align: 'right' },
        ],
        rows: d.rows.map((r) => [
          r.employee.code,
          r.employee.name,
          String(r.booked_h),
          String(r.utilisation_pct),
          String(r.operations_done),
          String(r.qty_done),
        ]),
      });
    } else if (tab === 'materials') {
      const d = await getMetricsMaterials(filters);
      pdfTitle = 'Metrics - Materials';
      rangeLabel = `${d.range.from} to ${d.range.to}`;
      sections.push({
        heading: 'Material Health',
        columns: [
          { header: 'Item Code', width: 95 },
          { header: 'Item Name', width: 200 },
          { header: 'Shortage Days', width: 90, align: 'right' },
          { header: 'Orders Delayed', width: 90, align: 'right' },
          { header: 'Avg Cover (d)', width: 90, align: 'right' },
          { header: 'Idle Issued', width: 120, align: 'right' },
        ],
        rows: d.rows.map((r) => [
          r.item.code,
          r.item.name,
          String(r.shortage_days),
          String(r.orders_delayed),
          String(r.avg_days_of_cover ?? '-'),
          formatInrPaise(r.idle_issued_paise),
        ]),
      });
    } else if (tab === 'constraint') {
      const d = await getMetricsConstraint(filters);
      pdfTitle = 'Metrics - Constraint & Throughput Accounting';
      rangeLabel = `${d.range.from} to ${d.range.to}`;
      sections.push({
        heading: 'Throughput Summary',
        columns: [
          { header: 'Throughput (T)', width: 130, align: 'right' },
          { header: 'T / Day', width: 120, align: 'right' },
          { header: 'Inventory (I)', width: 130, align: 'right' },
          { header: 'OE', width: 120, align: 'right' },
          { header: 'T - OE', width: 130, align: 'right' },
        ],
        rows: [[
          formatInrPaise(d.throughput_paise),
          formatInrPaise(d.throughput_per_day_paise),
          formatInrPaise(d.inventory_paise),
          formatInrPaise(d.operating_expense_paise),
          formatInrPaise(d.throughput_less_oe_paise),
        ]],
      });
      sections.push({
        heading: 'By Batch',
        columns: [
          { header: 'Batch', width: 160 },
          { header: 'Throughput (T)', width: 160, align: 'right' },
          { header: 'Constraint Min', width: 120, align: 'right' },
          { header: 'T / Constraint Hr', width: 180, align: 'right' },
        ],
        rows: d.by_batch.map((b) => [
          b.batch_code,
          formatInrPaise(b.throughput_paise),
          String(b.constraint_minutes),
          b.per_constraint_hour_paise !== null ? formatInrPaise(b.per_constraint_hour_paise) : '-',
        ]),
      });
    } else {
      res.status(404).json({ error: { code: 'not_found', message: 'Unknown metrics tab.' } });
      return;
    }

    const activeFilterParts = [`Period: ${rangeLabel}`];
    if (filters.division) activeFilterParts.push(`Division: ${filters.division}`);
    if (filters.customer) activeFilterParts.push(`Customer: ${filters.customer}`);
    if (filters.family) activeFilterParts.push(`Family: ${filters.family}`);
    if (filters.group) activeFilterParts.push(`Group: ${filters.group}`);
    if (filters.compare) activeFilterParts.push('Compare: Previous Period');

    const buf = buildPdfBuffer({
      title: pdfTitle,
      subtitle: 'Production Planner Metrics Report',
      filterSummary: activeFilterParts.join(' | '),
      orientation: 'landscape',
      sections,
    });

    await writeAuditLog({
      userId: req.user!.id,
      entity: 'metrics',
      entityId: tab,
      action: 'Export',
      after: { tab, format: 'pdf', filters },
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="metrics-${tab}.pdf"`);
    res.send(buf);
  } catch (err) {
    sendErr(res, err, next);
  }
});
