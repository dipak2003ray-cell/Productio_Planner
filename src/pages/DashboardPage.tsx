import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Truck, CheckCircle2, AlertTriangle, PackagePlus } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { formatInrPaise } from '../shared/metrics';
import { toIstDateOnly } from '../shared/orders';
import { DespatchModal } from '../components/DespatchModal';
import type { DashboardResponse, DueForDespatchBatchRow } from '../shared/apiTypes';

export function DashboardPage() {
  const { canView, canEdit, showToast } = useAuth();
  const [period, setPeriod] = useState<'7d' | '30d' | '90d' | 'month' | 'fy'>('30d');
  const [data, setData] = useState<DashboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [despatchModalTarget, setDespatchModalTarget] = useState<{
    orderNo: string;
    batches: DueForDespatchBatchRow[];
  } | null>(null);

  const canCapital = canView('capital');
  const canCreatePr = canEdit('purchase_request');
  const canDespatch = canEdit('record_despatch');
  const canAckAlerts = canEdit('alerts');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const res = await apiFetch<DashboardResponse>(`/api/dashboard?period=${encodeURIComponent(period)}`);
      setData(res);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load dashboard.', 'error');
    } finally {
      setLoading(false);
    }
  }, [period, showToast]);

  useEffect(() => {
    load();
  }, [load]);

  const handleRequestPurchase = async (itemId: string, qty: number, neededBy: string | null, reason: string) => {
    try {
      const needByDate = neededBy ? neededBy.slice(0, 10) : toIstDateOnly(new Date());
      const res = await apiFetch<{ request_no: string }>('/api/materials/purchase-requests', {
        method: 'POST',
        body: JSON.stringify({ item_id: itemId, qty: Math.max(1, qty), need_by: needByDate, reason }),
      });
      showToast(`Purchase request ${res.request_no} created.`);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to create purchase request.', 'error');
    }
  };

  const handleAcknowledgeAlert = async (alertId: string) => {
    try {
      await apiFetch(`/api/alerts/${encodeURIComponent(alertId)}/acknowledge`, { method: 'POST' });
      showToast('Alert acknowledged.');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to acknowledge alert.', 'error');
    }
  };

  const openDespatchForOrder = async (orderNo: string) => {
    try {
      const ctx = await apiFetch<{ batches: DueForDespatchBatchRow[] }>(
        `/api/orders/${encodeURIComponent(orderNo)}/despatches`,
      );
      setDespatchModalTarget({ orderNo, batches: ctx.batches || [] });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load order batches.', 'error');
    }
  };

  const loadBarFill = (pct: number) => {
    if (pct > 90) return 'bg-[var(--bad)]';
    if (pct >= 70) return 'bg-[var(--warn)]';
    return 'bg-[var(--ok)]';
  };

  return (
    <div className="max-w-7xl space-y-4 text-xs">
      {/* Header & Period selector (Section 13.1) */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h1 className="text-base font-bold m-0">Plant Dashboard</h1>
          <p className="text-[var(--mu)] m-0 mt-0.5">
            {data ? `Window: ${data.from} to ${data.to}` : 'Live production, material, despatch, and financial overview.'}
          </p>
        </div>
        <div className="flex items-center gap-1 bg-[var(--sf)] border border-[var(--ln)] rounded p-1">
          {([
            ['7d', '7d'],
            ['30d', '30d'],
            ['90d', '90d'],
            ['month', 'This month'],
            ['fy', 'This FY'],
          ] as const).map(([key, label]) => (
            <button
              key={key}
              type="button"
              onClick={() => setPeriod(key)}
              className={`px-2.5 py-1 rounded cursor-pointer ${
                period === key ? 'bg-[var(--ac)] text-[var(--ac-ink)] font-semibold' : 'text-[var(--mu)] hover:bg-[var(--muted-bg)]'
              }`}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      {/* First-run / Empty plant banner (17.7) */}
      {data?.is_empty_plant && (
        <div className="bg-[var(--sf)] border border-[var(--ac)] rounded-md p-3 flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="font-semibold">Fresh installation — no plant data loaded yet</div>
            <div className="text-[var(--mu)] mt-0.5">
              Start by loading divisions, departments, calendars, machines, items, customers, and open orders.
            </div>
          </div>
          <div className="flex items-center gap-2">
            {canView('masters_plant') && (
              <>
                <Link to="/masters/divisions" className="px-3 py-1.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] font-medium">
                  Set up masters
                </Link>
                <Link to="/import" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold">
                  Import Excel templates
                </Link>
              </>
            )}
          </div>
        </div>
      )}

      {loading && !data ? (
        <div className="p-8 text-center text-[var(--mu)] bg-[var(--sf)] border border-[var(--ln)] rounded-md">Loading dashboard...</div>
      ) : data && (
        <>
          {/* 8 Metric Tiles (Section 13.1) */}
          <div className="grid grid-cols-2 md:grid-cols-4 gap-2.5">
            <Link to="/orders/list" className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 hover:border-[var(--ac)] transition-colors">
              <div className="text-[var(--mu)]">Open orders</div>
              <div className="text-xl font-bold tabular-nums mt-1">{data.tiles.open_orders}</div>
            </Link>

            <Link to="/orders/list?health=Late" className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 hover:border-[var(--ac)] transition-colors">
              <div className="text-[var(--mu)]">Late orders</div>
              <div className={`text-xl font-bold tabular-nums mt-1 ${data.tiles.late_orders > 0 ? 'text-[var(--bad)]' : ''}`}>
                {data.tiles.late_orders}
              </div>
            </Link>

            <Link to="/orders/list?health=At+risk" className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 hover:border-[var(--ac)] transition-colors">
              <div className="text-[var(--mu)]">At-risk orders</div>
              <div className={`text-xl font-bold tabular-nums mt-1 ${data.tiles.at_risk_orders > 0 ? 'text-[var(--warn)]' : ''}`}>
                {data.tiles.at_risk_orders}
              </div>
            </Link>

            <Link to="/materials?tab=shortages" className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 hover:border-[var(--ac)] transition-colors">
              <div className="text-[var(--mu)]">Material short jobs</div>
              <div className={`text-xl font-bold tabular-nums mt-1 ${data.tiles.material_short_jobs > 0 ? 'text-[var(--bad)]' : ''}`}>
                {data.tiles.material_short_jobs}
              </div>
            </Link>

            <Link to="/schedule" className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 hover:border-[var(--ac)] transition-colors">
              <div className="text-[var(--mu)]">Machine load next 7d</div>
              <div className="text-xl font-bold tabular-nums mt-1">{data.tiles.machine_load_7d_pct}%</div>
            </Link>

            <Link to={`/metrics?tab=lead-time&period=${encodeURIComponent(period)}`} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 hover:border-[var(--ac)] transition-colors">
              <div className="text-[var(--mu)]">Avg order-to-despatch</div>
              <div className="text-xl font-bold tabular-nums mt-1">
                {data.tiles.avg_otd_days !== null ? `${data.tiles.avg_otd_days} d` : '—'}
              </div>
            </Link>

            {canCapital && data.tiles.avg_capital_blocked_paise !== null && (
              <Link to={`/metrics?tab=capital&period=${encodeURIComponent(period)}`} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 hover:border-[var(--ac)] transition-colors">
                <div className="text-[var(--mu)]">Avg capital blocked</div>
                <div className="text-xl font-bold tabular-nums mt-1">
                  {formatInrPaise(data.tiles.avg_capital_blocked_paise, { lakhsAbove1L: true })}
                </div>
              </Link>
            )}

            <Link to={`/metrics?tab=delivery&period=${encodeURIComponent(period)}`} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 hover:border-[var(--ac)] transition-colors">
              <div className="text-[var(--mu)]">On-time delivery</div>
              <div className="text-xl font-bold tabular-nums mt-1">
                {data.tiles.on_time_pct !== null ? `${data.tiles.on_time_pct}%` : '—'}
              </div>
            </Link>
          </div>

          {/* Machine Load Strip (Section 13.1: horizontal bar per machine for next 7 days) */}
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
            <div className="flex items-center justify-between mb-2">
              <span className="font-semibold">Machine Load (Next 7 days)</span>
              <Link to="/schedule" className="text-[var(--ac)] hover:underline">Open schedule board</Link>
            </div>
            {data.machine_load.length === 0 ? (
              <div className="text-[var(--mu)]">No active machines configured.</div>
            ) : (
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-2">
                {data.machine_load.map((m) => (
                  <Link
                    key={m.machine_id}
                    to={`/machines/${encodeURIComponent(m.code)}`}
                    className="px-2.5 py-2 rounded border border-[var(--ln)] bg-[var(--sf-2)] hover:border-[var(--ac)] flex flex-col gap-1 transition-colors"
                  >
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-num font-bold truncate">{m.code}</span>
                      <span className="tabular-nums font-semibold">{m.load_pct}%</span>
                    </div>
                    <div className="h-2 w-full rounded bg-[var(--muted-bg)] overflow-hidden">
                      <div
                        className={`h-full rounded ${loadBarFill(m.load_pct)}`}
                        style={{ width: `${Math.min(100, Math.max(0, m.load_pct))}%` }}
                      />
                    </div>
                  </Link>
                ))}
              </div>
            )}
          </div>

          {/* Main 2-column Widgets */}
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {/* Late and at-risk orders */}
            <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
              <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between">
                <span className="font-semibold">Late &amp; at-risk orders</span>
                <Link to="/orders/list?health=Late%2CAt+risk" className="text-[var(--ac)] hover:underline">See all</Link>
              </div>
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2.5 py-1.5">Order</th>
                    <th className="px-2.5 py-1.5">Customer</th>
                    <th className="px-2.5 py-1.5">Due</th>
                    <th className="px-2.5 py-1.5">Predicted finish</th>
                    <th className="px-2.5 py-1.5">Reason</th>
                    <th className="px-2.5 py-1.5">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {data.late_list.length === 0 ? (
                    <tr><td colSpan={6} className="p-4 text-center text-[var(--mu)]">No late or at-risk orders.</td></tr>
                  ) : data.late_list.map((o) => (
                    <tr key={o.order_no} className="border-b border-[var(--ln)]/60">
                      <td className="px-2.5 py-1.5 font-num font-semibold">
                        <Link to={`/orders/${encodeURIComponent(o.order_no)}`} className="text-[var(--ac)] hover:underline">{o.order_no}</Link>
                      </td>
                      <td className="px-2.5 py-1.5">{o.customer_name}</td>
                      <td className="px-2.5 py-1.5 tabular-nums">{o.due_date}</td>
                      <td className="px-2.5 py-1.5 tabular-nums">{o.predicted_finish || 'Unscheduled'}</td>
                      <td className="px-2.5 py-1.5 text-[var(--mu)]">{o.reason}</td>
                      <td className={`px-2.5 py-1.5 font-semibold ${o.health === 'Late' ? 'text-[var(--bad)]' : 'text-[var(--warn)]'}`}>
                        {o.health}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Despatch due this week */}
            <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
              <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between">
                <span className="font-semibold">Despatch due this week</span>
                <Link to="/orders/list?tab=due" className="text-[var(--ac)] hover:underline">Due for despatch</Link>
              </div>
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2.5 py-1.5">Order / Batch</th>
                    <th className="px-2.5 py-1.5">Item</th>
                    <th className="px-2.5 py-1.5 text-right">Ready</th>
                    <th className="px-2.5 py-1.5">Due</th>
                    <th className="px-2.5 py-1.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.despatch_due.length === 0 ? (
                    <tr><td colSpan={5} className="p-4 text-center text-[var(--mu)]">No batches due for despatch in the next 7 days.</td></tr>
                  ) : data.despatch_due.map((b) => (
                    <tr key={b.batch_id} className="border-b border-[var(--ln)]/60">
                      <td className="px-2.5 py-1.5 font-num font-semibold">
                        <Link to={`/orders/${encodeURIComponent(b.order_no)}?tab=despatches`} className="text-[var(--ac)] hover:underline">
                          {b.order_no} · {b.batch_code}
                        </Link>
                      </td>
                      <td className="px-2.5 py-1.5">{b.item_name}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums">{b.ready_to_despatch} {b.uom}</td>
                      <td className="px-2.5 py-1.5 tabular-nums">{b.due_date}</td>
                      <td className="px-2.5 py-1.5 text-right">
                        {canDespatch && (
                          <button
                            type="button"
                            onClick={() => openDespatchForOrder(b.order_no)}
                            className="px-2 py-1 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Truck className="w-3 h-3" /> Record despatch
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Material shortages */}
            <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
              <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between">
                <span className="font-semibold">Material shortages</span>
                <Link to="/materials?tab=shortages" className="text-[var(--ac)] hover:underline">See all</Link>
              </div>
              <table className="w-full border-collapse">
                <thead>
                  <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2.5 py-1.5">Order / Step</th>
                    <th className="px-2.5 py-1.5">Item</th>
                    <th className="px-2.5 py-1.5 text-right">Short</th>
                    <th className="px-2.5 py-1.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {data.shortages.length === 0 ? (
                    <tr><td colSpan={4} className="p-4 text-center text-[var(--mu)]">No active material shortages.</td></tr>
                  ) : data.shortages.map((s) => (
                    <tr key={s.requirement_id} className="border-b border-[var(--ln)]/60">
                      <td className="px-2.5 py-1.5 font-num">{s.order_no} · {s.step_code}</td>
                      <td className="px-2.5 py-1.5">{s.item_code} — {s.item_name}</td>
                      <td className="px-2.5 py-1.5 text-right tabular-nums text-[var(--bad)] font-semibold">{s.short_qty} {s.uom}</td>
                      <td className="px-2.5 py-1.5 text-right">
                        {canCreatePr && (
                          <button
                            type="button"
                            onClick={() => handleRequestPurchase(s.item_id, s.short_qty, s.needed_by, s.message)}
                            className="px-2 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
                          >
                            <PackagePlus className="w-3 h-3" /> Request purchase
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Alerts feed + People summary */}
            <div className="space-y-3">
              {/* People widget (13.1) */}
              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 flex items-center justify-between gap-3">
                <div>
                  <div className="font-semibold">People</div>
                  <div className="text-[var(--mu)] mt-0.5">
                    On leave today: <strong className="text-[var(--ink)]">{data.people.on_leave_today}</strong> · Operations without operators (next 3d):{' '}
                    <strong className={data.people.operations_without_operators_3d > 0 ? 'text-[var(--warn)]' : 'text-[var(--ink)]'}>
                      {data.people.operations_without_operators_3d}
                    </strong>
                  </div>
                </div>
                {canView('people') && (
                  <Link to="/people" className="px-2.5 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] whitespace-nowrap">
                    Open People
                  </Link>
                )}
              </div>

              {/* Alerts feed (latest 10) */}
              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
                <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] flex items-center justify-between">
                  <span className="font-semibold">Latest alerts ({data.alerts.length})</span>
                  <button
                    type="button"
                    onClick={() => window.dispatchEvent(new CustomEvent('pp:open-alerts'))}
                    className="text-[var(--ac)] hover:underline cursor-pointer"
                  >
                    Open alerts
                  </button>
                </div>
                {data.alerts.length === 0 ? (
                  <div className="p-4 text-center text-[var(--mu)]">No unresolved alerts.</div>
                ) : (
                  <ul className="divide-y divide-[var(--ln)]/60">
                    {data.alerts.map((al) => (
                      <li key={al.id} className="px-3 py-2 flex items-start justify-between gap-2">
                        <div className="min-w-0">
                          <div className="flex items-center gap-1.5">
                            <AlertTriangle className={`w-3.5 h-3.5 shrink-0 ${al.severity === 'Critical' ? 'text-[var(--bad)]' : al.severity === 'Warning' ? 'text-[var(--warn)]' : 'text-[var(--ac)]'}`} />
                            <Link to={al.link_path} className="font-medium hover:underline truncate">{al.message}</Link>
                          </div>
                        </div>
                        {canAckAlerts && !al.acknowledged_at && (
                          <button
                            type="button"
                            onClick={() => handleAcknowledgeAlert(al.id)}
                            className="px-2 py-0.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 shrink-0 cursor-pointer"
                          >
                            <CheckCircle2 className="w-3 h-3" /> Ack
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          </div>
        </>
      )}

      <DespatchModal
        open={Boolean(despatchModalTarget)}
        orderNo={despatchModalTarget?.orderNo || ''}
        batches={despatchModalTarget?.batches || []}
        onClose={() => setDespatchModalTarget(null)}
        onSaved={load}
      />
    </div>
  );
}
