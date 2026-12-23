import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Download, Image as ImageIcon, FileText } from 'lucide-react';
import { apiFetch, downloadWithAuth, exportRowsToCsv } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { formatInrPaise } from '../shared/metrics';

type MetricsTab =
  | 'lead-time'
  | 'capital'
  | 'delivery'
  | 'machines'
  | 'people'
  | 'materials'
  | 'constraint';

interface FilterOptions {
  divisions: Array<{ id: string; code: string; name: string }>;
  customers: Array<{ id: string; code: string; name: string }>;
  families: string[];
  groups: Array<{ id: string; code: string; name: string }>;
}

interface LeadTimeData {
  range: { from: string; to: string; period: string };
  summary: {
    avg_otd_days: number | null;
    weighted_avg_otd_days: number | null;
    median_otd_days: number | null;
    p90_otd_days: number | null;
    min_otd_days: number | null;
    max_otd_days: number | null;
    orders_count: number;
    previous?: {
      avg_otd_days: number | null;
      weighted_avg_otd_days: number | null;
      median_otd_days: number | null;
      p90_otd_days: number | null;
      orders_count: number;
    } | null;
  };
  orders: {
    items: Array<{
      order_no: string;
      customer: { id: string; name: string };
      division: { id: string; name: string };
      confirmed: string;
      last_despatch: string;
      s1: number | null;
      s2: number | null;
      s3: number | null;
      s4: number | null;
      otd_days: number;
      target_days: number | null;
      delay_days: number;
      value_paise: number | null;
    }>;
    total: number;
  };
  monthly_trend: Array<{ month: string; avg_otd_days: number }>;
  stage_avg_by_division: Array<{
    division: { id: string; name: string };
    s1: number;
    s2: number;
    s3: number;
    s4: number;
  }>;
  ageing: Array<{ bucket: string; open_orders: number }>;
  batches: {
    items: Array<{ batch_code: string; order_no: string; due_date: string; despatched: string; otd_days: number }>;
    total: number;
  };
}

interface CapitalData {
  range: { from: string; to: string; period: string };
  series: {
    summary: {
      avg_blocked_paise: number;
      peak_paise: number;
      peak_date: string | null;
      capital_days: number;
      cost_of_capital_paise: number;
      days_blocked: number;
      previous?: {
        avg_blocked_paise: number;
        peak_paise: number;
        capital_days: number;
        cost_of_capital_paise: number;
      } | null;
    };
    daily: Array<{ date: string; blocked_paise: number; net_paise: number; idle_rm_paise: number }>;
  };
  idle_issued_material_paise: number;
  by_division: Array<{ name: string; avg_blocked_paise: number; peak_paise: number; capital_days: number; share_pct: number }>;
  by_customer: Array<{ name: string; avg_blocked_paise: number; peak_paise: number; capital_days: number; share_pct: number }>;
  by_family: Array<{ name: string; avg_blocked_paise: number; peak_paise: number; capital_days: number; share_pct: number }>;
  by_order: Array<{
    order_no: string;
    customer_name: string;
    first_issue_date: string;
    end_date: string;
    days_blocked: number;
    avg_blocked_paise: number;
    peak_paise: number;
    capital_days: number;
    cost_of_capital_paise: number;
    idle_rm_paise: number;
  }>;
  ageing: Array<{ bucket: string; orders: number; blocked_paise: number }>;
}

interface DeliveryData {
  range: { from: string; to: string; period: string };
  on_time_pct: number | null;
  late_batches: number;
  avg_delay_days: number | null;
  total_due: number;
  previous?: { on_time_pct: number | null; late_batches: number; avg_delay_days: number | null } | null;
  late: Array<{
    order_no: string;
    batch_code: string;
    item: { code: string; name: string };
    due: string;
    despatched: string | null;
    delay_days: number;
    reason: string;
  }>;
  monthly: Array<{ month: string; on_time_pct: number }>;
}

interface MachinesData {
  range: { from: string; to: string; period: string };
  rows: Array<{
    machine: { id: string; code: string; name: string };
    utilisation_pct: number;
    availability_pct: number | null;
    performance_pct: number | null;
    quality_pct: number | null;
    oee_pct: number | null;
    planning_oee_pct: number;
    oee_hint: string | null;
    downtime_h: number;
    downtime_by_reason: Record<string, number>;
    late_operations: number;
  }>;
}

interface PeopleData {
  range: { from: string; to: string; period: string };
  rows: Array<{
    employee: { id: string; code: string; name: string };
    booked_h: number;
    utilisation_pct: number;
    operations_done: number;
    qty_done: number;
  }>;
}

interface MaterialsData {
  range: { from: string; to: string; period: string };
  rows: Array<{
    item: { id: string; code: string; name: string; uom: string };
    shortage_days: number;
    orders_delayed: number;
    avg_days_of_cover: number | null;
    idle_issued_paise: number;
  }>;
}

interface ConstraintData {
  range: { from: string; to: string; period: string };
  constraint: { name: string; load_pct: number } | null;
  throughput_paise: number;
  throughput_per_day_paise: number;
  inventory_paise: number;
  operating_expense_paise: number;
  throughput_less_oe_paise: number;
  utilisation_pct: number | null;
  idle_minutes: Record<string, number>;
  zone_mix: Array<{ date: string; green: number; yellow: number; red: number }>;
  by_batch: Array<{
    batch_code: string;
    throughput_paise: number;
    constraint_minutes: number;
    per_constraint_hour_paise: number | null;
  }>;
}

async function downloadSvgAsPng(svgEl: SVGSVGElement | null, filename: string) {
  if (!svgEl) return;
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  const vb = svgEl.viewBox.baseVal;
  const width = vb && vb.width ? vb.width : svgEl.clientWidth || 720;
  const height = vb && vb.height ? vb.height : svgEl.clientHeight || 220;
  clone.setAttribute('width', String(width));
  clone.setAttribute('height', String(height));
  clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg');

  const xml = new XMLSerializer().serializeToString(clone);
  const svgBlob = new Blob([xml], { type: 'image/svg+xml;charset=utf-8' });
  const url = URL.createObjectURL(svgBlob);
  try {
    const img = new Image();
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('PNG export failed.'));
      img.src = url;
    });
    const canvas = document.createElement('canvas');
    canvas.width = width * 2;
    canvas.height = height * 2;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.scale(2, 2);
    ctx.drawImage(img, 0, 0, width, height);
    const pngBlob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!pngBlob) return;
    const pngUrl = URL.createObjectURL(pngBlob);
    const a = document.createElement('a');
    a.href = pngUrl;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(pngUrl);
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function MetricsPage() {
  const { canView, showToast } = useAuth();
  const [searchParams, setSearchParams] = useSearchParams();
  const canCapital = canView('capital');
  const canConstraint = canView('metrics_constraint');

  const allTabs: Array<{ key: MetricsTab; label: string; allowed: boolean }> = [
    { key: 'lead-time', label: 'Lead time', allowed: true },
    { key: 'capital', label: 'Capital', allowed: canCapital },
    { key: 'delivery', label: 'Delivery', allowed: true },
    { key: 'machines', label: 'Machines', allowed: true },
    { key: 'people', label: 'People', allowed: true },
    { key: 'materials', label: 'Materials', allowed: true },
    { key: 'constraint', label: 'Constraint', allowed: canConstraint },
  ];

  const requestedTab = searchParams.get('tab') as MetricsTab | null;
  const tab: MetricsTab =
    requestedTab && allTabs.some((t) => t.key === requestedTab) ? requestedTab : 'lead-time';

  const setTab = (next: MetricsTab) => {
    setSearchParams({ tab: next }, { replace: true });
  };

  const [period, setPeriod] = useState('30d');
  const [customFrom, setCustomFrom] = useState('');
  const [customTo, setCustomTo] = useState('');
  const [division, setDivision] = useState('');
  const [customer, setCustomer] = useState('');
  const [family, setFamily] = useState('');
  const [group, setGroup] = useState('');
  const [compare, setCompare] = useState(false);

  const [filters, setFilters] = useState<FilterOptions>({
    divisions: [],
    customers: [],
    families: [],
    groups: [],
  });

  const [loading, setLoading] = useState(false);
  const [forbidden, setForbidden] = useState(false);
  const [leadTime, setLeadTime] = useState<LeadTimeData | null>(null);
  const [capital, setCapital] = useState<CapitalData | null>(null);
  const [delivery, setDelivery] = useState<DeliveryData | null>(null);
  const [machines, setMachines] = useState<MachinesData | null>(null);
  const [people, setPeople] = useState<PeopleData | null>(null);
  const [materials, setMaterials] = useState<MaterialsData | null>(null);
  const [constraint, setConstraint] = useState<ConstraintData | null>(null);

  const [leadSubTab, setLeadSubTab] = useState<'orders' | 'batches'>('orders');
  const [capSubTab, setCapSubTab] = useState<'order' | 'customer' | 'division' | 'family'>('order');
  const [hoverInfo, setHoverInfo] = useState<string | null>(null);

  const chartSvgRef = useRef<SVGSVGElement | null>(null);
  const stageChartRef = useRef<SVGSVGElement | null>(null);

  useEffect(() => {
    apiFetch<FilterOptions>('/api/metrics/filters')
      .then((res) => setFilters(res))
      .catch(() => {
        // non-blocking metadata
      });
  }, []);

  const queryString = useMemo(() => {
    const p = new URLSearchParams();
    p.set('period', period);
    if (period === 'custom') {
      if (customFrom) p.set('from', customFrom);
      if (customTo) p.set('to', customTo);
    }
    if (division) p.set('division', division);
    if (customer) p.set('customer', customer);
    if (family) p.set('family', family);
    if (group) p.set('group', group);
    if (compare) p.set('compare', 'true');
    return p.toString();
  }, [period, customFrom, customTo, division, customer, family, group, compare]);

  useEffect(() => {
    const tabMeta = allTabs.find((t) => t.key === tab);
    if (tabMeta && !tabMeta.allowed) {
      setForbidden(true);
      return;
    }
    setForbidden(false);
    setLoading(true);
    setHoverInfo(null);

    const loadTab = async () => {
      try {
        if (tab === 'lead-time') {
          setLeadTime(await apiFetch<LeadTimeData>(`/api/metrics/lead-time?${queryString}`));
        } else if (tab === 'capital') {
          setCapital(await apiFetch<CapitalData>(`/api/metrics/capital?${queryString}`));
        } else if (tab === 'delivery') {
          setDelivery(await apiFetch<DeliveryData>(`/api/metrics/delivery?${queryString}`));
        } else if (tab === 'machines') {
          setMachines(await apiFetch<MachinesData>(`/api/metrics/machines?${queryString}`));
        } else if (tab === 'people') {
          setPeople(await apiFetch<PeopleData>(`/api/metrics/people?${queryString}`));
        } else if (tab === 'materials') {
          setMaterials(await apiFetch<MaterialsData>(`/api/metrics/materials?${queryString}`));
        } else if (tab === 'constraint') {
          setConstraint(await apiFetch<ConstraintData>(`/api/metrics/constraint?${queryString}`));
        }
      } catch (err) {
        if (err && typeof err === 'object' && 'status' in err && (err as { status: number }).status === 403) {
          setForbidden(true);
        } else {
          showToast(err instanceof Error ? err.message : 'Unable to load metrics.', 'error');
        }
      } finally {
        setLoading(false);
      }
    };
    loadTab();
  }, [tab, queryString, canCapital, canConstraint]);

  const handleExportPdf = async () => {
    try {
      await downloadWithAuth(`/api/metrics/${tab}/export.pdf?${queryString}`, `metrics-${tab}.pdf`);
      showToast('PDF exported.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Export PDF failed.', 'error');
    }
  };

  return (
    <div className="space-y-4 text-xs">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-bold m-0">Metrics &amp; Financial Reports</h1>
          <p className="text-[var(--mu)] m-0 mt-0.5">
            Order-to-despatch lead time, working capital blocked, delivery performance, machine OEE, and constraint throughput.
          </p>
        </div>
        {!forbidden && (
          <button
            type="button"
            onClick={handleExportPdf}
            className="h-8 px-3 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1.5 font-medium cursor-pointer"
          >
            <FileText className="w-3.5 h-3.5" /> Export PDF
          </button>
        )}
      </div>

      {/* Filter Bar */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-2.5 flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Period</span>
          <select value={period} onChange={(e) => setPeriod(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="7d">Last 7 days</option>
            <option value="30d">Last 30 days</option>
            <option value="90d">Last 90 days</option>
            <option value="month">This month</option>
            <option value="fy">Fiscal year</option>
            <option value="custom">Custom range</option>
          </select>
        </label>

        {period === 'custom' && (
          <>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-[var(--mu)]">From</span>
              <input type="date" value={customFrom} onChange={(e) => setCustomFrom(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-0.5">
              <span className="text-[10px] text-[var(--mu)]">To</span>
              <input type="date" value={customTo} onChange={(e) => setCustomTo(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
          </>
        )}

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Division</span>
          <select value={division} onChange={(e) => setDivision(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All divisions</option>
            {filters.divisions.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Customer</span>
          <select value={customer} onChange={(e) => setCustomer(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All customers</option>
            {filters.customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Product family</span>
          <select value={family} onChange={(e) => setFamily(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All families</option>
            {filters.families.map((f) => <option key={f} value={f}>{f}</option>)}
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Machine group</span>
          <select value={group} onChange={(e) => setGroup(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All groups</option>
            {filters.groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
          </select>
        </label>

        <label className="inline-flex items-center gap-1.5 h-8 px-2 cursor-pointer ml-auto">
          <input type="checkbox" checked={compare} onChange={(e) => setCompare(e.target.checked)} />
          <span>Compare to previous period</span>
        </label>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-[var(--ln)]">
        {allTabs
          .filter((t) => t.allowed)
          .map((t) => (
            <button
              key={t.key}
              type="button"
              onClick={() => setTab(t.key)}
              className={`px-3 py-2 border-b-2 -mb-px cursor-pointer ${
                tab === t.key ? 'border-[var(--ac)] text-[var(--ink)] font-semibold' : 'border-transparent text-[var(--mu)] hover:text-[var(--ink)]'
              }`}
            >
              {t.label}
            </button>
          ))}
      </div>

      {forbidden ? (
        <div className="p-6 bg-[var(--sf)] border border-[var(--ln)] rounded-md text-xs text-[var(--bad)] font-medium">
          You do not have access.
        </div>
      ) : loading ? (
        <div className="p-8 text-center text-[var(--mu)] bg-[var(--sf)] border border-[var(--ln)] rounded-md">Loading metrics...</div>
      ) : (
        <>
          {/* 1. LEAD TIME TAB (13.2) */}
          {tab === 'lead-time' && leadTime && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {[
                  ['Avg order-to-despatch', leadTime.summary.avg_otd_days !== null ? `${leadTime.summary.avg_otd_days} d` : '—', leadTime.summary.previous?.avg_otd_days !== undefined && leadTime.summary.previous?.avg_otd_days !== null ? `Prev: ${leadTime.summary.previous.avg_otd_days} d` : null],
                  ['Value-weighted OTD', leadTime.summary.weighted_avg_otd_days !== null ? `${leadTime.summary.weighted_avg_otd_days} d` : '—', null],
                  ['Median OTD', leadTime.summary.median_otd_days !== null ? `${leadTime.summary.median_otd_days} d` : '—', null],
                  ['90th percentile', leadTime.summary.p90_otd_days !== null ? `${leadTime.summary.p90_otd_days} d` : '—', null],
                  ['Despatched orders', String(leadTime.summary.orders_count), leadTime.summary.previous ? `Prev: ${leadTime.summary.previous.orders_count}` : null],
                ].map(([label, val, sub]) => (
                  <div key={String(label)} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                    <div className="text-[var(--mu)]">{label}</div>
                    <div className="text-lg font-bold tabular-nums mt-0.5">{val}</div>
                    {sub && <div className="text-[11px] text-[var(--mu)] tabular-nums">{sub}</div>}
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
                {/* Monthly Trend Line Chart */}
                <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-semibold">Monthly Order-to-Despatch Trend (days)</span>
                    <button
                      type="button"
                      onClick={() => downloadSvgAsPng(chartSvgRef.current, 'lead-time-trend.png')}
                      className="px-2 py-1 border border-[var(--ln)] rounded inline-flex items-center gap-1 hover:bg-[var(--muted-bg)] cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5" /> Download PNG
                    </button>
                  </div>
                  {leadTime.monthly_trend.length === 0 ? (
                    <div className="py-10 text-center text-[var(--mu)]">No despatched orders in period.</div>
                  ) : (
                    (() => {
                      const pts = leadTime.monthly_trend;
                      const maxVal = Math.max(1, ...pts.map((p) => p.avg_otd_days));
                      const w = 480;
                      const h = 180;
                      const padL = 36;
                      const padB = 26;
                      const plotW = w - padL - 16;
                      const plotH = h - padB - 14;
                      const coords = pts.map((p, idx) => ({
                        ...p,
                        x: padL + (pts.length === 1 ? plotW / 2 : (idx / (pts.length - 1)) * plotW),
                        y: 14 + plotH - (p.avg_otd_days / maxVal) * plotH,
                      }));
                      const poly = coords.map((c) => `${c.x},${c.y}`).join(' ');
                      return (
                        <svg ref={chartSvgRef} viewBox={`0 0 ${w} ${h}`} className="w-full h-44">
                          <line x1={padL} y1={14} x2={padL} y2={14 + plotH} stroke="#cbd5e1" />
                          <line x1={padL} y1={14 + plotH} x2={w - 16} y2={14 + plotH} stroke="#cbd5e1" />
                          <text x={4} y={22} fontSize="10" fill="#64748b">{maxVal}d</text>
                          <text x={4} y={14 + plotH} fontSize="10" fill="#64748b">0</text>
                          <polyline fill="none" stroke="#2563eb" strokeWidth="2.5" points={poly} />
                          {coords.map((c) => (
                            <g key={c.month}>
                              <circle
                                cx={c.x}
                                cy={c.y}
                                r={4.5}
                                fill="#2563eb"
                                className="cursor-pointer"
                                onMouseEnter={() => setHoverInfo(`${c.month}: ${c.avg_otd_days} days avg OTD`)}
                              />
                              <text x={c.x} y={h - 6} textAnchor="middle" fontSize="10" fill="#475569">{c.month}</text>
                            </g>
                          ))}
                        </svg>
                      );
                    })()
                  )}
                  {hoverInfo && <div className="text-[11px] text-[var(--ac)] font-medium mt-1">{hoverInfo}</div>}
                </div>

                {/* S1-S4 Stacked Bar by Division */}
                <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                  <div className="flex items-center justify-between mb-2">
                    <span className="font-semibold">Stage Breakdown by Division (S1–S4 days)</span>
                    <button
                      type="button"
                      onClick={() => downloadSvgAsPng(stageChartRef.current, 'lead-time-stages.png')}
                      className="px-2 py-1 border border-[var(--ln)] rounded inline-flex items-center gap-1 hover:bg-[var(--muted-bg)] cursor-pointer"
                    >
                      <ImageIcon className="w-3.5 h-3.5" /> Download PNG
                    </button>
                  </div>
                  {leadTime.stage_avg_by_division.length === 0 ? (
                    <div className="py-10 text-center text-[var(--mu)]">No division data available.</div>
                  ) : (
                    (() => {
                      const divs = leadTime.stage_avg_by_division;
                      const maxTotal = Math.max(1, ...divs.map((d) => d.s1 + d.s2 + d.s3 + d.s4));
                      const w = 480;
                      const rowH = 26;
                      const h = Math.max(90, divs.length * rowH + 34);
                      const labelW = 110;
                      const barMaxW = w - labelW - 30;
                      return (
                        <svg ref={stageChartRef} viewBox={`0 0 ${w} ${h}`} className="w-full h-44">
                          {divs.map((d, i) => {
                            const y = 8 + i * rowH;
                            const s1w = (d.s1 / maxTotal) * barMaxW;
                            const s2w = (d.s2 / maxTotal) * barMaxW;
                            const s3w = (d.s3 / maxTotal) * barMaxW;
                            const s4w = (d.s4 / maxTotal) * barMaxW;
                            return (
                              <g key={d.division.id || d.division.name} onMouseEnter={() => setHoverInfo(`${d.division.name}: S1 ${d.s1}d, S2 ${d.s2}d, S3 ${d.s3}d, S4 ${d.s4}d`)}>
                                <text x={4} y={y + 13} fontSize="10" fill="#334155">{d.division.name.slice(0, 16)}</text>
                                <rect x={labelW} y={y + 2} width={s1w} height={14} fill="#94a3b8" />
                                <rect x={labelW + s1w} y={y + 2} width={s2w} height={14} fill="#f59e0b" />
                                <rect x={labelW + s1w + s2w} y={y + 2} width={s3w} height={14} fill="#2563eb" />
                                <rect x={labelW + s1w + s2w + s3w} y={y + 2} width={s4w} height={14} fill="#16a34a" />
                              </g>
                            );
                          })}
                          <g transform={`translate(${labelW}, ${h - 14})`} fontSize="10" fill="#475569">
                            <rect x="0" y="-8" width="8" height="8" fill="#94a3b8" /><text x="11" y="0">S1 Order→Rel</text>
                            <rect x="92" y="-8" width="8" height="8" fill="#f59e0b" /><text x="103" y="0">S2 Queue</text>
                            <rect x="166" y="-8" width="8" height="8" fill="#2563eb" /><text x="177" y="0">S3 Make</text>
                            <rect x="236" y="-8" width="8" height="8" fill="#16a34a" /><text x="247" y="0">S4 Desp</text>
                          </g>
                        </svg>
                      );
                    })()
                  )}
                </div>
              </div>

              {/* Open Order Ageing */}
              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                <div className="font-semibold mb-2">Open Order Ageing (days since confirmation)</div>
                <div className="grid grid-cols-5 gap-2">
                  {leadTime.ageing.map((a) => (
                    <div key={a.bucket} className="p-2 border border-[var(--ln)] rounded bg-[var(--sf-2)]">
                      <div className="text-[var(--mu)]">{a.bucket} days</div>
                      <div className="text-sm font-bold tabular-nums">{a.open_orders} orders</div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Orders / Batches Table */}
              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
                <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between gap-2">
                  <div className="flex gap-2">
                    <button type="button" onClick={() => setLeadSubTab('orders')} className={`px-2 py-1 rounded cursor-pointer ${leadSubTab === 'orders' ? 'bg-[var(--ac)] text-[var(--ac-ink)] font-semibold' : ''}`}>
                      Orders ({leadTime.orders.total})
                    </button>
                    <button type="button" onClick={() => setLeadSubTab('batches')} className={`px-2 py-1 rounded cursor-pointer ${leadSubTab === 'batches' ? 'bg-[var(--ac)] text-[var(--ac-ink)] font-semibold' : ''}`}>
                      Batches ({leadTime.batches.total})
                    </button>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (leadSubTab === 'orders') {
                        exportRowsToCsv(
                          'lead-time-orders.csv',
                          ['Order', 'Customer', 'Division', 'Confirmed', 'Last Despatch', 'S1', 'S2', 'S3', 'S4', 'OTD Days', 'Target Days', 'Delay Days'],
                          leadTime.orders.items.map((o) => [o.order_no, o.customer.name, o.division.name, o.confirmed, o.last_despatch, o.s1, o.s2, o.s3, o.s4, o.otd_days, o.target_days, o.delay_days]),
                        );
                      } else {
                        exportRowsToCsv(
                          'lead-time-batches.csv',
                          ['Batch', 'Order', 'Due Date', 'Despatched', 'OTD Days'],
                          leadTime.batches.items.map((b) => [b.batch_code, b.order_no, b.due_date, b.despatched, b.otd_days]),
                        );
                      }
                    }}
                    className="px-2 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" /> Export CSV
                  </button>
                </div>
                <div className="overflow-x-auto">
                  {leadSubTab === 'orders' ? (
                    <table className="w-full border-collapse">
                      <thead>
                        <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                          <th className="px-2.5 py-2">Order</th>
                          <th className="px-2.5 py-2">Customer</th>
                          <th className="px-2.5 py-2">Confirmed</th>
                          <th className="px-2.5 py-2">Despatched</th>
                          <th className="px-2.5 py-2 text-right">S1</th>
                          <th className="px-2.5 py-2 text-right">S2</th>
                          <th className="px-2.5 py-2 text-right">S3</th>
                          <th className="px-2.5 py-2 text-right">S4</th>
                          <th className="px-2.5 py-2 text-right">OTD (d)</th>
                          <th className="px-2.5 py-2 text-right">Target (d)</th>
                          <th className="px-2.5 py-2 text-right">Delay (d)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {leadTime.orders.items.length === 0 ? (
                          <tr><td colSpan={11} className="p-6 text-center text-[var(--mu)]">No orders in range.</td></tr>
                        ) : leadTime.orders.items.map((o) => (
                          <tr key={o.order_no} className="border-b border-[var(--ln)]/60">
                            <td className="px-2.5 py-1.5 font-num font-semibold"><Link to={`/orders/${encodeURIComponent(o.order_no)}`} className="text-[var(--ac)] hover:underline">{o.order_no}</Link></td>
                            <td className="px-2.5 py-1.5">{o.customer.name}</td>
                            <td className="px-2.5 py-1.5 tabular-nums">{o.confirmed}</td>
                            <td className="px-2.5 py-1.5 tabular-nums">{o.last_despatch}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{o.s1 ?? '—'}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{o.s2 ?? '—'}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{o.s3 ?? '—'}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{o.s4 ?? '—'}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{o.otd_days}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{o.target_days ?? '—'}</td>
                            <td className={`px-2.5 py-1.5 text-right tabular-nums ${o.delay_days > 0 ? 'text-[var(--bad)] font-semibold' : ''}`}>{o.delay_days}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <table className="w-full border-collapse">
                      <thead>
                        <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                          <th className="px-2.5 py-2">Batch</th>
                          <th className="px-2.5 py-2">Order</th>
                          <th className="px-2.5 py-2">Due date</th>
                          <th className="px-2.5 py-2">Despatched</th>
                          <th className="px-2.5 py-2 text-right">OTD (d)</th>
                        </tr>
                      </thead>
                      <tbody>
                        {leadTime.batches.items.length === 0 ? (
                          <tr><td colSpan={5} className="p-6 text-center text-[var(--mu)]">No batches despatched in range.</td></tr>
                        ) : leadTime.batches.items.map((b) => (
                          <tr key={b.batch_code} className="border-b border-[var(--ln)]/60">
                            <td className="px-2.5 py-1.5 font-num font-semibold">{b.batch_code}</td>
                            <td className="px-2.5 py-1.5 font-num"><Link to={`/orders/${encodeURIComponent(b.order_no)}`} className="hover:underline">{b.order_no}</Link></td>
                            <td className="px-2.5 py-1.5 tabular-nums">{b.due_date}</td>
                            <td className="px-2.5 py-1.5 tabular-nums">{b.despatched}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{b.otd_days}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 2. CAPITAL TAB (13.3) */}
          {tab === 'capital' && capital && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {[
                  ['Avg capital blocked', formatInrPaise(capital.series.summary.avg_blocked_paise, { lakhsAbove1L: true }), capital.series.summary.previous ? `Prev: ${formatInrPaise(capital.series.summary.previous.avg_blocked_paise, { lakhsAbove1L: true })}` : null],
                  ['Peak capital blocked', formatInrPaise(capital.series.summary.peak_paise, { lakhsAbove1L: true }), capital.series.summary.peak_date ? `On ${capital.series.summary.peak_date}` : null],
                  ['Cost of capital (period)', formatInrPaise(capital.series.summary.cost_of_capital_paise), `${capital.series.summary.days_blocked} days`],
                  ['Idle issued material today', formatInrPaise(capital.idle_issued_material_paise), 'Issued to unstarted batches'],
                ].map(([label, val, sub]) => (
                  <div key={String(label)} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                    <div className="text-[var(--mu)]">{label}</div>
                    <div className="text-lg font-bold tabular-nums mt-0.5">{val}</div>
                    {sub && <div className="text-[11px] text-[var(--mu)] tabular-nums">{sub}</div>}
                  </div>
                ))}
              </div>

              {/* Daily Capital Line Chart */}
              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-semibold">Portfolio Capital Blocked Over Period (₹)</span>
                  <button
                    type="button"
                    onClick={() => downloadSvgAsPng(chartSvgRef.current, 'capital-blocked.png')}
                    className="px-2 py-1 border border-[var(--ln)] rounded inline-flex items-center gap-1 hover:bg-[var(--muted-bg)] cursor-pointer"
                  >
                    <ImageIcon className="w-3.5 h-3.5" /> Download PNG
                  </button>
                </div>
                {capital.series.daily.length === 0 ? (
                  <div className="py-10 text-center text-[var(--mu)]">No capital series data for range.</div>
                ) : (
                  (() => {
                    const pts = capital.series.daily;
                    const maxP = Math.max(100, ...pts.map((d) => d.blocked_paise));
                    const w = 720;
                    const h = 190;
                    const padL = 56;
                    const padB = 24;
                    const plotW = w - padL - 16;
                    const plotH = h - padB - 14;
                    const coords = pts.map((p, idx) => ({
                      ...p,
                      x: padL + (pts.length === 1 ? plotW / 2 : (idx / (pts.length - 1)) * plotW),
                      y: 14 + plotH - (p.blocked_paise / maxP) * plotH,
                      yNet: 14 + plotH - (p.net_paise / maxP) * plotH,
                    }));
                    return (
                      <svg ref={chartSvgRef} viewBox={`0 0 ${w} ${h}`} className="w-full h-48">
                        <line x1={padL} y1={14} x2={padL} y2={14 + plotH} stroke="#cbd5e1" />
                        <line x1={padL} y1={14 + plotH} x2={w - 16} y2={14 + plotH} stroke="#cbd5e1" />
                        <text x={4} y={22} fontSize="10" fill="#64748b">{formatInrPaise(maxP, { lakhsAbove1L: true })}</text>
                        <text x={4} y={14 + plotH} fontSize="10" fill="#64748b">₹0</text>
                        <polyline fill="none" stroke="#2563eb" strokeWidth="2.5" points={coords.map((c) => `${c.x},${c.y}`).join(' ')} />
                        <polyline fill="none" stroke="#16a34a" strokeWidth="1.5" strokeDasharray="4 3" points={coords.map((c) => `${c.x},${c.yNet}`).join(' ')} />
                        {coords.map((c, idx) => (
                          <g key={c.date}>
                            <circle
                              cx={c.x}
                              cy={c.y}
                              r={3}
                              fill="#2563eb"
                              className="cursor-pointer"
                              onMouseEnter={() =>
                                setHoverInfo(
                                  `${c.date}: Blocked ${formatInrPaise(c.blocked_paise)} · Net ${formatInrPaise(c.net_paise)} · Idle RM ${formatInrPaise(c.idle_rm_paise)}`,
                                )
                              }
                            />
                            {(idx === 0 || idx === coords.length - 1 || idx % Math.max(1, Math.floor(coords.length / 6)) === 0) && (
                              <text x={c.x} y={h - 6} textAnchor="middle" fontSize="9" fill="#475569">{c.date.slice(5)}</text>
                            )}
                          </g>
                        ))}
                      </svg>
                    );
                  })()
                )}
                {hoverInfo && <div className="text-[11px] text-[var(--ac)] font-medium mt-1">{hoverInfo}</div>}
              </div>

              {/* Splits Table */}
              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
                <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex flex-wrap items-center justify-between gap-2">
                  <div className="flex gap-1">
                    {([
                      ['order', 'By Order'],
                      ['customer', 'By Customer'],
                      ['division', 'By Division'],
                      ['family', 'By Product Family'],
                    ] as const).map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        onClick={() => setCapSubTab(k)}
                        className={`px-2 py-1 rounded cursor-pointer ${capSubTab === k ? 'bg-[var(--ac)] text-[var(--ac-ink)] font-semibold' : ''}`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      if (capSubTab === 'order') {
                        exportRowsToCsv(
                          'capital-by-order.csv',
                          ['Order', 'Customer', 'First Issue', 'End Date', 'Days Blocked', 'Avg Blocked (INR)', 'Peak (INR)', 'Cost of Capital (INR)', 'Idle RM (INR)'],
                          capital.by_order.map((o) => [o.order_no, o.customer_name, o.first_issue_date, o.end_date, o.days_blocked, (o.avg_blocked_paise / 100).toFixed(2), (o.peak_paise / 100).toFixed(2), (o.cost_of_capital_paise / 100).toFixed(2), (o.idle_rm_paise / 100).toFixed(2)]),
                        );
                      } else {
                        const rows = capSubTab === 'customer' ? capital.by_customer : capSubTab === 'division' ? capital.by_division : capital.by_family;
                        exportRowsToCsv(
                          `capital-by-${capSubTab}.csv`,
                          ['Name', 'Avg Blocked (INR)', 'Peak (INR)', 'Share %'],
                          rows.map((r) => [r.name, (r.avg_blocked_paise / 100).toFixed(2), (r.peak_paise / 100).toFixed(2), r.share_pct]),
                        );
                      }
                    }}
                    className="px-2 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" /> Export CSV
                  </button>
                </div>
                <div className="overflow-x-auto">
                  {capSubTab === 'order' ? (
                    <table className="w-full border-collapse">
                      <thead>
                        <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                          <th className="px-2.5 py-2">Order</th>
                          <th className="px-2.5 py-2">Customer</th>
                          <th className="px-2.5 py-2">First issue</th>
                          <th className="px-2.5 py-2">End</th>
                          <th className="px-2.5 py-2 text-right">Days</th>
                          <th className="px-2.5 py-2 text-right">Avg blocked</th>
                          <th className="px-2.5 py-2 text-right">Peak</th>
                          <th className="px-2.5 py-2 text-right">Cost of capital</th>
                          <th className="px-2.5 py-2 text-right">Idle RM</th>
                        </tr>
                      </thead>
                      <tbody>
                        {capital.by_order.length === 0 ? (
                          <tr><td colSpan={9} className="p-6 text-center text-[var(--mu)]">No capital blocked rows in period.</td></tr>
                        ) : capital.by_order.map((o) => (
                          <tr key={o.order_no} className="border-b border-[var(--ln)]/60">
                            <td className="px-2.5 py-1.5 font-num font-semibold">
                              <Link to={`/orders/${encodeURIComponent(o.order_no)}?tab=capital`} className="text-[var(--ac)] hover:underline">{o.order_no}</Link>
                            </td>
                            <td className="px-2.5 py-1.5">{o.customer_name}</td>
                            <td className="px-2.5 py-1.5 tabular-nums">{o.first_issue_date}</td>
                            <td className="px-2.5 py-1.5 tabular-nums">{o.end_date}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{o.days_blocked}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{formatInrPaise(o.avg_blocked_paise)}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{formatInrPaise(o.peak_paise)}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{formatInrPaise(o.cost_of_capital_paise)}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{formatInrPaise(o.idle_rm_paise)}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  ) : (
                    <table className="w-full border-collapse">
                      <thead>
                        <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                          <th className="px-2.5 py-2">Name</th>
                          <th className="px-2.5 py-2 text-right">Avg blocked</th>
                          <th className="px-2.5 py-2 text-right">Peak blocked</th>
                          <th className="px-2.5 py-2 text-right">Share %</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(capSubTab === 'customer' ? capital.by_customer : capSubTab === 'division' ? capital.by_division : capital.by_family).map((r) => (
                          <tr key={r.name} className="border-b border-[var(--ln)]/60">
                            <td className="px-2.5 py-1.5 font-medium">{r.name}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{formatInrPaise(r.avg_blocked_paise)}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{formatInrPaise(r.peak_paise)}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{r.share_pct}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* 3. DELIVERY TAB (13.4) */}
          {tab === 'delivery' && delivery && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                {[
                  ['On-time delivery %', delivery.on_time_pct !== null ? `${delivery.on_time_pct}%` : '—', delivery.previous?.on_time_pct !== undefined && delivery.previous?.on_time_pct !== null ? `Prev: ${delivery.previous.on_time_pct}%` : null],
                  ['Total batches due', String(delivery.total_due), null],
                  ['Late batches', String(delivery.late_batches), delivery.previous ? `Prev: ${delivery.previous.late_batches}` : null],
                  ['Avg delay (despatched late)', delivery.avg_delay_days !== null ? `${delivery.avg_delay_days} d` : '—', null],
                ].map(([label, val, sub]) => (
                  <div key={String(label)} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                    <div className="text-[var(--mu)]">{label}</div>
                    <div className="text-lg font-bold tabular-nums mt-0.5">{val}</div>
                    {sub && <div className="text-[11px] text-[var(--mu)] tabular-nums">{sub}</div>}
                  </div>
                ))}
              </div>

              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-semibold">Monthly On-Time Delivery (%)</span>
                  <button
                    type="button"
                    onClick={() => downloadSvgAsPng(chartSvgRef.current, 'delivery-otd.png')}
                    className="px-2 py-1 border border-[var(--ln)] rounded inline-flex items-center gap-1 hover:bg-[var(--muted-bg)] cursor-pointer"
                  >
                    <ImageIcon className="w-3.5 h-3.5" /> Download PNG
                  </button>
                </div>
                {delivery.monthly.length === 0 ? (
                  <div className="py-10 text-center text-[var(--mu)]">No batches due in range.</div>
                ) : (
                  (() => {
                    const pts = delivery.monthly;
                    const w = 720;
                    const h = 180;
                    const padL = 40;
                    const padB = 24;
                    const plotW = w - padL - 16;
                    const plotH = h - padB - 14;
                    const coords = pts.map((p, idx) => ({
                      ...p,
                      x: padL + (pts.length === 1 ? plotW / 2 : (idx / (pts.length - 1)) * plotW),
                      y: 14 + plotH - (Math.min(100, Math.max(0, p.on_time_pct)) / 100) * plotH,
                    }));
                    return (
                      <svg ref={chartSvgRef} viewBox={`0 0 ${w} ${h}`} className="w-full h-44">
                        <line x1={padL} y1={14} x2={padL} y2={14 + plotH} stroke="#cbd5e1" />
                        <line x1={padL} y1={14 + plotH} x2={w - 16} y2={14 + plotH} stroke="#cbd5e1" />
                        <text x={4} y={22} fontSize="10" fill="#64748b">100%</text>
                        <text x={4} y={14 + plotH} fontSize="10" fill="#64748b">0%</text>
                        <polyline fill="none" stroke="#16a34a" strokeWidth="2.5" points={coords.map((c) => `${c.x},${c.y}`).join(' ')} />
                        {coords.map((c) => (
                          <g key={c.month}>
                            <circle cx={c.x} cy={c.y} r={4.5} fill="#16a34a" className="cursor-pointer" onMouseEnter={() => setHoverInfo(`${c.month}: ${c.on_time_pct}% on-time`)} />
                            <text x={c.x} y={h - 6} textAnchor="middle" fontSize="10" fill="#475569">{c.month}</text>
                          </g>
                        ))}
                      </svg>
                    );
                  })()
                )}
                {hoverInfo && <div className="text-[11px] text-[var(--ac)] font-medium mt-1">{hoverInfo}</div>}
              </div>

              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
                <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between">
                  <span className="font-semibold">Late Batches ({delivery.late.length})</span>
                  <button
                    type="button"
                    onClick={() =>
                      exportRowsToCsv(
                        'late-batches.csv',
                        ['Order', 'Batch', 'Item', 'Due', 'Despatched', 'Delay Days', 'Reason'],
                        delivery.late.map((l) => [l.order_no, l.batch_code, l.item.name, l.due, l.despatched || 'Not yet', l.delay_days, l.reason]),
                      )
                    }
                    className="px-2 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" /> Export CSV
                  </button>
                </div>
                <table className="w-full border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                      <th className="px-2.5 py-2">Order</th>
                      <th className="px-2.5 py-2">Batch</th>
                      <th className="px-2.5 py-2">Item</th>
                      <th className="px-2.5 py-2">Due date</th>
                      <th className="px-2.5 py-2">Despatched</th>
                      <th className="px-2.5 py-2 text-right">Delay (d)</th>
                      <th className="px-2.5 py-2">Main reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {delivery.late.length === 0 ? (
                      <tr><td colSpan={7} className="p-6 text-center text-[var(--mu)]">All batches due in this period were delivered on time.</td></tr>
                    ) : delivery.late.map((l) => (
                      <tr key={`${l.order_no}-${l.batch_code}`} className="border-b border-[var(--ln)]/60">
                        <td className="px-2.5 py-1.5 font-num font-semibold"><Link to={`/orders/${encodeURIComponent(l.order_no)}`} className="text-[var(--ac)] hover:underline">{l.order_no}</Link></td>
                        <td className="px-2.5 py-1.5 font-num">{l.batch_code}</td>
                        <td className="px-2.5 py-1.5">{l.item.name}</td>
                        <td className="px-2.5 py-1.5 tabular-nums">{l.due}</td>
                        <td className="px-2.5 py-1.5 tabular-nums">{l.despatched || 'Open'}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums text-[var(--bad)] font-semibold">{l.delay_days}</td>
                        <td className="px-2.5 py-1.5">{l.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 4. MACHINES & OEE TAB (13.5) */}
          {tab === 'machines' && machines && (
            <div className="space-y-4">
              {machines.rows.some((r) => r.oee_hint) && (
                <div className="p-3 bg-[var(--warn-bg)] border border-[var(--warn)] text-[var(--warn)] rounded-md space-y-1">
                  <div className="font-semibold">Measured OEE differs from Planning OEE by more than 5 points:</div>
                  {machines.rows.filter((r) => r.oee_hint).map((r) => (
                    <div key={r.machine.id}><strong>{r.machine.code}:</strong> {r.oee_hint}</div>
                  ))}
                </div>
              )}

              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                <div className="flex items-center justify-between mb-2">
                  <span className="font-semibold">Machine Utilisation &amp; Measured OEE (%)</span>
                  <button
                    type="button"
                    onClick={() => downloadSvgAsPng(chartSvgRef.current, 'machines-oee.png')}
                    className="px-2 py-1 border border-[var(--ln)] rounded inline-flex items-center gap-1 hover:bg-[var(--muted-bg)] cursor-pointer"
                  >
                    <ImageIcon className="w-3.5 h-3.5" /> Download PNG
                  </button>
                </div>
                {machines.rows.length === 0 ? (
                  <div className="py-8 text-center text-[var(--mu)]">No active machines found.</div>
                ) : (
                  (() => {
                    const top = machines.rows.slice(0, 12);
                    const w = 720;
                    const h = 180;
                    const padL = 36;
                    const padB = 34;
                    const plotW = w - padL - 16;
                    const plotH = h - padB - 14;
                    const colW = plotW / Math.max(1, top.length);
                    return (
                      <svg ref={chartSvgRef} viewBox={`0 0 ${w} ${h}`} className="w-full h-44">
                        <line x1={padL} y1={14} x2={padL} y2={14 + plotH} stroke="#cbd5e1" />
                        <line x1={padL} y1={14 + plotH} x2={w - 16} y2={14 + plotH} stroke="#cbd5e1" />
                        {top.map((r, i) => {
                          const x = padL + i * colW + 6;
                          const bw = Math.max(8, colW - 14);
                          const uH = (Math.min(100, r.utilisation_pct) / 100) * plotH;
                          return (
                            <g key={r.machine.id} onMouseEnter={() => setHoverInfo(`${r.machine.code}: Util ${r.utilisation_pct}% · OEE ${r.oee_pct ?? '—'}%`)}>
                              <rect x={x} y={14 + plotH - uH} width={bw} height={uH} fill="#2563eb" rx={2} />
                              <text x={x + bw / 2} y={h - 10} textAnchor="middle" fontSize="9" fill="#475569">{r.machine.code.slice(0, 8)}</text>
                            </g>
                          );
                        })}
                      </svg>
                    );
                  })()
                )}
                {hoverInfo && <div className="text-[11px] text-[var(--ac)] font-medium mt-1">{hoverInfo}</div>}
              </div>

              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
                <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between">
                  <span className="font-semibold">Machines ({machines.rows.length})</span>
                  <button
                    type="button"
                    onClick={() =>
                      exportRowsToCsv(
                        'machines-oee.csv',
                        ['Code', 'Machine', 'Utilisation %', 'Availability %', 'Performance %', 'Quality %', 'Measured OEE %', 'Planning OEE %', 'Downtime (h)', 'Late Ops'],
                        machines.rows.map((r) => [r.machine.code, r.machine.name, r.utilisation_pct, r.availability_pct, r.performance_pct, r.quality_pct, r.oee_pct, r.planning_oee_pct, r.downtime_h, r.late_operations]),
                      )
                    }
                    className="px-2 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" /> Export CSV
                  </button>
                </div>
                <table className="w-full border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                      <th className="px-2.5 py-2">Machine</th>
                      <th className="px-2.5 py-2 text-right">Util %</th>
                      <th className="px-2.5 py-2 text-right">Avail %</th>
                      <th className="px-2.5 py-2 text-right">Perf %</th>
                      <th className="px-2.5 py-2 text-right">Quality %</th>
                      <th className="px-2.5 py-2 text-right">Measured OEE %</th>
                      <th className="px-2.5 py-2 text-right">Planning OEE %</th>
                      <th className="px-2.5 py-2 text-right">Downtime (h)</th>
                      <th className="px-2.5 py-2 text-right">Late ops</th>
                    </tr>
                  </thead>
                  <tbody>
                    {machines.rows.map((r) => (
                      <tr key={r.machine.id} title={r.oee_hint || undefined} className="border-b border-[var(--ln)]/60">
                        <td className="px-2.5 py-1.5 font-medium">
                          <Link to={`/machines/${encodeURIComponent(r.machine.code)}`} className="font-num text-[var(--ac)] hover:underline">{r.machine.code}</Link> — {r.machine.name}
                        </td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums">{r.utilisation_pct}%</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums">{r.availability_pct !== null ? `${r.availability_pct}%` : '—'}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums">{r.performance_pct !== null ? `${r.performance_pct}%` : '—'}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums">{r.quality_pct !== null ? `${r.quality_pct}%` : '—'}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{r.oee_pct !== null ? `${r.oee_pct}%` : '—'}</td>
                        <td className={`px-2.5 py-1.5 text-right tabular-nums ${r.oee_hint ? 'text-[var(--warn)] font-semibold' : 'text-[var(--mu)]'}`}>
                          {r.planning_oee_pct}%
                        </td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums">{r.downtime_h}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums">{r.late_operations}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* 5. PEOPLE TAB (13.6) */}
          {tab === 'people' && people && (
            <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
              <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between">
                <span className="font-semibold">Operator Activity ({people.rows.length})</span>
                <button
                  type="button"
                  onClick={() =>
                    exportRowsToCsv(
                      'people-metrics.csv',
                      ['Code', 'Name', 'Booked Hours', 'Utilisation %', 'Operations Done', 'Qty Done'],
                      people.rows.map((r) => [r.employee.code, r.employee.name, r.booked_h, r.utilisation_pct, r.operations_done, r.qty_done]),
                    )
                  }
                  className="px-2 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] inline-flex items-center gap-1 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" /> Export CSV
                </button>
              </div>
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2.5 py-2">Code</th>
                    <th className="px-2.5 py-2">Operator</th>
                    <th className="px-2.5 py-2 text-right">Booked (h)</th>
                    <th className="px-2.5 py-2 text-right">Utilisation %</th>
                    <th className="px-2.5 py-2 text-right">Ops completed</th>
                    <th className="px-2.5 py-2 text-right">Qty done</th>
                  </tr>
                </thead>
                <tbody>
                  {people.rows.length === 0 ? (
                    <tr><td colSpan={6} className="p-6 text-center text-[var(--mu)]">No active operators found.</td></tr>
                  ) : people.rows.map((r) => (
                    <tr key={r.employee.id} className="border-b border-[var(--ln)]/60">
                      <td className="px-2.5 py-1.5 font-num">{r.employee.code}</td>
                      <td className="px-2.5 py-1.5 font-medium">{r.employee.name}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums">{r.booked_h}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums">{r.utilisation_pct}%</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums">{r.operations_done}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums">{r.qty_done}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 6. MATERIALS TAB (13.6) */}
          {tab === 'materials' && materials && (
            <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
              <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between">
                <span className="font-semibold">Materials Performance ({materials.rows.length})</span>
                <button
                  type="button"
                  onClick={() =>
                    exportRowsToCsv(
                      'materials-metrics.csv',
                      ['Item Code', 'Item Name', 'Unit', 'Shortage Days', 'Orders Delayed', 'Days of Cover', 'Idle Issued Value (INR)'],
                      materials.rows.map((r) => [r.item.code, r.item.name, r.item.uom, r.shortage_days, r.orders_delayed, r.avg_days_of_cover, (r.idle_issued_paise / 100).toFixed(2)]),
                    )
                  }
                  className="px-2 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] inline-flex items-center gap-1 cursor-pointer"
                >
                  <Download className="w-3.5 h-3.5" /> Export CSV
                </button>
              </div>
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2.5 py-2">Code</th>
                    <th className="px-2.5 py-2">Item</th>
                    <th className="px-2.5 py-2 text-right">Shortage days</th>
                    <th className="px-2.5 py-2 text-right">Orders delayed</th>
                    <th className="px-2.5 py-2 text-right">Cover (d)</th>
                    <th className="px-2.5 py-2 text-right">Idle issued value</th>
                  </tr>
                </thead>
                <tbody>
                  {materials.rows.length === 0 ? (
                    <tr><td colSpan={6} className="p-6 text-center text-[var(--mu)]">No RM / SFG items found.</td></tr>
                  ) : materials.rows.map((r) => (
                    <tr key={r.item.id} className="border-b border-[var(--ln)]/60">
                      <td className="px-2.5 py-1.5 font-num font-semibold">{r.item.code}</td>
                      <td className="px-2.5 py-1.5">{r.item.name}</td>
                      <td className={`px-2.5 py-1.5 text-right tabular-nums ${r.shortage_days > 0 ? 'text-[var(--bad)] font-semibold' : ''}`}>{r.shortage_days}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums">{r.orders_delayed}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums">{r.avg_days_of_cover ?? '—'}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums">{formatInrPaise(r.idle_issued_paise)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {/* 7. CONSTRAINT TAB (26.9) */}
          {tab === 'constraint' && constraint && (
            <div className="space-y-4">
              <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                {[
                  ['Throughput (T)', formatInrPaise(constraint.throughput_paise), `${formatInrPaise(constraint.throughput_per_day_paise)} / day`],
                  ['Inventory (I)', formatInrPaise(constraint.inventory_paise), 'Avg capital blocked'],
                  ['Operating Expense (OE)', formatInrPaise(constraint.operating_expense_paise), 'Conversion cost'],
                  ['T − OE', formatInrPaise(constraint.throughput_less_oe_paise), null],
                  ['Constraint util %', constraint.utilisation_pct !== null ? `${constraint.utilisation_pct}%` : '—', constraint.constraint?.name || 'No constraint active'],
                ].map(([label, val, sub]) => (
                  <div key={String(label)} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                    <div className="text-[var(--mu)]">{label}</div>
                    <div className="text-lg font-bold tabular-nums mt-0.5">{val}</div>
                    {sub && <div className="text-[11px] text-[var(--mu)]">{sub}</div>}
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
                <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                  <div className="font-semibold mb-2">Constraint Idle Time Breakdown (min)</div>
                  <dl className="grid grid-cols-[1fr_auto] gap-y-1.5">
                    <dt className="text-[var(--mu)]">Waiting for material</dt><dd className="tabular-nums font-semibold">{constraint.idle_minutes.waiting_for_material || 0} m</dd>
                    <dt className="text-[var(--mu)]">Waiting for upstream</dt><dd className="tabular-nums font-semibold">{constraint.idle_minutes.waiting_for_upstream || 0} m</dd>
                    <dt className="text-[var(--mu)]">No operator</dt><dd className="tabular-nums font-semibold">{constraint.idle_minutes.no_operator || 0} m</dd>
                    <dt className="text-[var(--mu)]">Not started</dt><dd className="tabular-nums font-semibold">{constraint.idle_minutes.not_started || 0} m</dd>
                    <dt className="text-[var(--mu)]">No work planned</dt><dd className="tabular-nums font-semibold">{constraint.idle_minutes.no_work_planned || 0} m</dd>
                  </dl>
                </div>
                <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                  <div className="font-semibold mb-2">Current Buffer Zone Mix</div>
                  {constraint.zone_mix.map((z) => (
                    <div key={z.date} className="grid grid-cols-3 gap-2">
                      <div className="p-2 rounded bg-[var(--ok-bg)] text-[var(--ok)] font-semibold">Green: {z.green}</div>
                      <div className="p-2 rounded bg-[var(--warn-bg)] text-[var(--warn)] font-semibold">Yellow: {z.yellow}</div>
                      <div className="p-2 rounded bg-[var(--bad-bg)] text-[var(--bad)] font-semibold">Red: {z.red}</div>
                    </div>
                  ))}
                </div>
              </div>

              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
                <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between">
                  <span className="font-semibold">Throughput by Despatched Batch ({constraint.by_batch.length})</span>
                  <button
                    type="button"
                    onClick={() =>
                      exportRowsToCsv(
                        'constraint-throughput.csv',
                        ['Batch', 'Throughput (INR)', 'Constraint Min', 'T per Constraint Hour (INR)'],
                        constraint.by_batch.map((b) => [b.batch_code, (b.throughput_paise / 100).toFixed(2), b.constraint_minutes, b.per_constraint_hour_paise !== null ? (b.per_constraint_hour_paise / 100).toFixed(2) : '']),
                      )
                    }
                    className="px-2 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] inline-flex items-center gap-1 cursor-pointer"
                  >
                    <Download className="w-3.5 h-3.5" /> Export CSV
                  </button>
                </div>
                <table className="w-full border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                      <th className="px-2.5 py-2">Batch</th>
                      <th className="px-2.5 py-2 text-right">Throughput (T)</th>
                      <th className="px-2.5 py-2 text-right">Constraint min</th>
                      <th className="px-2.5 py-2 text-right">T / Constraint hr</th>
                    </tr>
                  </thead>
                  <tbody>
                    {constraint.by_batch.length === 0 ? (
                      <tr><td colSpan={4} className="p-6 text-center text-[var(--mu)]">No priced despatched batches in range.</td></tr>
                    ) : constraint.by_batch.map((b) => (
                      <tr key={b.batch_code} className="border-b border-[var(--ln)]/60">
                        <td className="px-2.5 py-1.5 font-num font-semibold">{b.batch_code}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{formatInrPaise(b.throughput_paise)}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums">{b.constraint_minutes}</td>
                        <td className="px-2.5 py-1.5 text-right tabular-nums">{b.per_constraint_hour_paise !== null ? formatInrPaise(b.per_constraint_hour_paise) : '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}
    </div>
  );
}
