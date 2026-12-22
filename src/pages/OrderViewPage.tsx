import { useEffect, useMemo, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Edit, Play, UserPlus, Split, Merge, CheckCircle2 } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { VirtualGantt, type GanttBar, type GanttRow } from '../components/VirtualGantt';
import { OperationDrawer } from '../components/OperationDrawer';
import { RoutingGraphPreview } from '../components/RoutingGraphPreview';
import { Drawer } from '../components/Drawer';
import { formatIstDateTimeShort } from '../shared/planning';
import { toIstDateOnly } from '../shared/orders';

interface OrderViewPayload {
  order: {
    id: string;
    order_no: string;
    status: string;
    priority: string;
    order_type: string;
    order_date: string;
    customer_code: string;
    customer_name: string;
    division_name: string | null;
    customer_po_no: string | null;
    hold_reason: string | null;
  };
  summary: {
    first_due_date: string | null;
    predicted_finish: string | null;
    days_to_due: number | null;
    health: string;
    progress_pct: number;
  };
  lines: Array<{
    id: string;
    line_no: number;
    item_code: string;
    item_name: string;
    qty: string | number;
    uom: string;
    due_date: string;
    job_no: string | null;
    batch_count: number;
    route_pending: boolean;
    bom_pending: boolean;
    material_shortage: boolean;
  }>;
  operations: Array<{
    id: string;
    order_line_id: string;
    line_no: number;
    batch_id: string;
    batch_code: string;
    step_code: string;
    name: string;
    status: string;
    machine_code: string | null;
    machine_name: string | null;
    machine_group_name: string;
    planned_start: string | null;
    planned_end: string | null;
    planned_minutes: number;
    qty_done: string | number;
    output_qty: string | number;
    operators_needed: number;
    assigned_count: number;
    short_mat_count: number;
    locked: boolean | null;
    due_date: string;
    is_constraint?: boolean;
  }>;
  links: Array<{
    predecessor_operation_id: string;
    successor_operation_id: string;
    link_type: string;
    lag_min: number;
    transfer_pct: number | null;
  }>;
  materials: Array<{
    id: string;
    line_no: number;
    batch_code?: string;
    batch_no?: number;
    step_code?: string;
    supply?: string;
    from_step_code?: string | null;
    item_code: string;
    item_name: string;
    required_qty: string | number;
    issued_qty: string | number;
    uom: string;
    status: string;
    needed_by: string | null;
  }>;
  progress: Array<{
    id: string;
    event: string;
    event_time: string;
    step_code: string;
    op_name: string;
    qty_done: string | number;
    qty_scrap: string | number;
    operator_name: string | null;
    note: string | null;
  }>;
  despatches: Array<{
    id: string;
    despatch_date: string;
    qty: string | number;
    invoice_no: string | null;
    note: string | null;
  }>;
  history: Array<{
    id: string;
    action: string;
    entity: string;
    created_at: string;
    user_name: string | null;
  }>;
}

const TABS = ['overview', 'operations', 'routing', 'materials', 'progress', 'despatches', 'history'] as const;
type TabKey = (typeof TABS)[number];

export function OrderViewPage() {
  const { orderNo } = useParams<{ orderNo?: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const { showToast, canEdit, canView } = useAuth();

  const rawTab = searchParams.get('tab') as TabKey | null;
  const tab: TabKey = rawTab && TABS.includes(rawTab) ? rawTab : 'overview';
  const setTab = (next: TabKey) => setSearchParams({ tab: next }, { replace: true });

  const [data, setData] = useState<OrderViewPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [drawerOpId, setDrawerOpId] = useState<string | null>(null);
  const [groupMatByStage, setGroupMatByStage] = useState(true);
  const [showExpedite, setShowExpedite] = useState(false);
  const [expediteReason, setExpediteReason] = useState('');
  const [splitTarget, setSplitTarget] = useState<{ batch_id: string; batch_code: string; qty: string } | null>(null);
  const [mergeForm, setMergeForm] = useState<{ open: boolean; target: string; source: string }>({ open: false, target: '', source: '' });
  const [progressForm, setProgressForm] = useState({
    operation_id: '',
    event: 'Started' as 'Started' | 'Paused' | 'Resumed' | 'Completed' | 'Quantity update',
    qty_done: '0',
    qty_scrap: '0',
    note: '',
  });

  const load = async () => {
    if (!orderNo) return;
    setLoading(true);
    try {
      const res = await apiFetch<OrderViewPayload>(`/api/orders/${encodeURIComponent(orderNo)}/view`);
      setData(res);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load order view.', 'error');
      setData(null);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [orderNo]);

  const ganttData = useMemo(() => {
    if (!data) return { rows: [] as GanttRow[], bars: [] as GanttBar[], startMs: Date.now(), endMs: Date.now() + 7 * 86_400_000 };
    const scheduled = data.operations.filter((o) => o.planned_start && o.planned_end);
    const rows: GanttRow[] = scheduled.map((o) => ({
      id: o.id,
      label: `${o.batch_code} · ${o.step_code}`,
      sublabel: o.machine_code || o.machine_group_name,
    }));
    const bars: GanttBar[] = scheduled.map((o) => ({
      id: o.id,
      rowId: o.id,
      startMs: new Date(o.planned_start!).getTime(),
      endMs: new Date(o.planned_end!).getTime(),
      label: `${o.name} (${o.machine_code || '—'})`,
      status: o.status,
      locked: Boolean(o.locked),
      materialShort: o.short_mat_count > 0,
      assignedCount: o.assigned_count,
      operatorsNeeded: o.operators_needed,
      dueMs: Date.parse(`${String(o.due_date).slice(0, 10)}T23:59:00+05:30`),
    }));
    const minMs = bars.length > 0 ? Math.min(...bars.map((b) => b.startMs)) - 3_600_000 * 6 : Date.parse(`${toIstDateOnly(new Date())}T00:00:00+05:30`);
    const maxMs = bars.length > 0 ? Math.max(...bars.map((b) => b.endMs)) + 3_600_000 * 12 : minMs + 7 * 86_400_000;
    return { rows, bars, startMs: minMs, endMs: Math.max(maxMs, minMs + 86_400_000) };
  }, [data]);

  const distinctBatches = useMemo(() => {
    if (!data) return [];
    const seen = new Map<string, { batch_id: string; batch_code: string; line_no: number }>();
    for (const o of data.operations) {
      if (!seen.has(o.batch_id)) seen.set(o.batch_id, { batch_id: o.batch_id, batch_code: o.batch_code, line_no: o.line_no });
    }
    return Array.from(seen.values());
  }, [data]);

  const routingGraphData = useMemo(() => {
    if (!data) return { steps: [], links: [] };
    const firstBatch = distinctBatches[0]?.batch_id;
    const ops = firstBatch ? data.operations.filter((o) => o.batch_id === firstBatch) : [];
    const idToCode = new Map(ops.map((o) => [o.id, o.step_code]));
    const steps = ops.map((o, idx) => ({
      step_code: o.step_code,
      seq: (idx + 1) * 10,
      name: o.name,
      machine_group_name: o.machine_group_name,
      run_min_per_unit: Number(o.output_qty) > 0 ? Math.round((Number(o.planned_minutes) / Number(o.output_qty)) * 100) / 100 : 0,
    }));
    const validTypes = new Set(['FS', 'SS', 'FF', 'OVERLAP', 'SS_FF']);
    const links = data.links
      .map((lk) => ({
        predecessor_step: idToCode.get(lk.predecessor_operation_id) || '',
        successor_step: idToCode.get(lk.successor_operation_id) || '',
        link_type: (validTypes.has(lk.link_type) ? lk.link_type : 'FS') as 'FS' | 'SS' | 'FF' | 'OVERLAP' | 'SS_FF',
        lag_min: lk.lag_min,
        transfer_pct: lk.transfer_pct,
      }))
      .filter((l) => l.predecessor_step && l.successor_step);
    return { steps, links };
  }, [data, distinctBatches]);

  const handlePriorityChange = async (priority: string) => {
    if (!data) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(data.order.order_no)}/priority`, {
        method: 'POST',
        body: JSON.stringify({ priority }),
      });
      showToast(`Priority updated to ${priority}.`);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to update priority.', 'error');
    }
  };

  const handleAutoAssign = async () => {
    if (!data) return;
    try {
      const res = await apiFetch<{ assigned: number }>(`/api/orders/${encodeURIComponent(data.order.order_no)}/auto-assign-operators`, { method: 'POST', body: JSON.stringify({}) });
      showToast(`Assigned ${res.assigned} operator(s).`);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Auto-assign failed.', 'error');
    }
  };

  const handleExpedite = async () => {
    if (!data || !expediteReason.trim()) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(data.order.order_no)}/expedite`, {
        method: 'POST',
        body: JSON.stringify({ reason: expediteReason.trim() }),
      });
      setShowExpedite(false);
      setExpediteReason('');
      showToast('Order escalated to Urgent and auto-plan queued.');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Expedite failed.', 'error');
    }
  };

  const handleCloseOrder = async () => {
    if (!data) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(data.order.order_no)}/close`, { method: 'POST' });
      showToast('Order closed.');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to close order.', 'error');
    }
  };

  const handleSplitBatch = async () => {
    if (!splitTarget) return;
    const qty = Number(splitTarget.qty);
    if (!(qty > 0)) {
      showToast('Enter a positive split quantity.', 'error');
      return;
    }
    try {
      await apiFetch(`/api/batches/${splitTarget.batch_id}/split`, { method: 'POST', body: JSON.stringify({ split_qty: qty }) });
      showToast('Batch split successfully.');
      setSplitTarget(null);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Split failed.', 'error');
    }
  };

  const handleMergeBatches = async () => {
    try {
      await apiFetch('/api/batches/merge', {
        method: 'POST',
        body: JSON.stringify({ target_batch_id: mergeForm.target, source_batch_id: mergeForm.source }),
      });
      showToast('Batches merged successfully.');
      setMergeForm({ open: false, target: '', source: '' });
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Merge failed.', 'error');
    }
  };

  const handleAddProgress = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data || !progressForm.operation_id) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(data.order.order_no)}/progress`, {
        method: 'POST',
        body: JSON.stringify({
          operation_id: progressForm.operation_id,
          event: progressForm.event,
          qty_done: Number(progressForm.qty_done) || 0,
          qty_scrap: Number(progressForm.qty_scrap) || 0,
          note: progressForm.note || null,
        }),
      });
      showToast('Progress recorded.');
      setProgressForm((p) => ({ ...p, note: '' }));
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to record progress.', 'error');
    }
  };

  if (loading && !data) return <div className="p-8 text-center text-xs text-[var(--mu)]">Loading order...</div>;
  if (!data) return <div className="p-8 text-center text-xs text-[var(--mu)]">Order not found.</div>;

  const { order, summary } = data;

  return (
    <div className="flex flex-col gap-3">
      {/* Header */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md px-4 py-3 flex flex-wrap items-center gap-3">
        <div>
          <div className="flex items-center gap-2">
            <h1 className="text-base font-bold font-num m-0">{order.order_no}</h1>
            <span className="px-2 py-0.5 text-[11px] font-semibold bg-[var(--muted-bg)] rounded">{order.status}</span>
            <span className={`text-xs font-semibold ${summary.health === 'Late' ? 'text-[var(--bad)]' : summary.health === 'At risk' ? 'text-[var(--warn)]' : 'text-[var(--ok)]'}`}>
              {summary.health}
            </span>
          </div>
          <div className="text-xs text-[var(--mu)] mt-0.5">
            {order.customer_name} · {order.order_type} · Progress {summary.progress_pct}%
            {summary.first_due_date ? ` · Due ${summary.first_due_date}` : ''}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs">
          {canEdit('orders_edit') && (
            <select
              value={order.priority}
              onChange={(e) => handlePriorityChange(e.target.value)}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            >
              {['Urgent', 'High', 'Normal', 'Low'].map((p) => (
                <option key={p} value={p}>{p}</option>
              ))}
            </select>
          )}
          {canEdit('planning_actions') && (
            <>
              <button
                type="button"
                onClick={handleAutoAssign}
                className="h-8 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <UserPlus className="w-3.5 h-3.5" /> Auto-assign people
              </button>
              <button
                type="button"
                onClick={() => setShowExpedite(true)}
                className="h-8 px-2.5 border border-[var(--bad)] text-[var(--bad)] rounded hover:bg-[var(--bad-bg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" /> Expedite
              </button>
            </>
          )}
          {canEdit('close_order') && order.status === 'Despatched' && (
            <button
              type="button"
              onClick={handleCloseOrder}
              className="h-8 px-2.5 bg-[var(--ac)] text-[var(--ac-ink)] font-semibold rounded inline-flex items-center gap-1 cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" /> Close order
            </button>
          )}
          <Link
            to={`/orders/${encodeURIComponent(order.order_no)}/edit`}
            className="h-8 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1"
          >
            <Edit className="w-3.5 h-3.5" /> Edit order
          </Link>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-[var(--ln)] text-xs">
        {TABS.filter((t) => t !== 'materials' || canView('materials')).map((t) => (
          <button
            key={t}
            type="button"
            onClick={() => setTab(t)}
            className={`px-3 py-2 capitalize border-b-2 -mb-px cursor-pointer ${
              tab === t ? 'border-[var(--ac)] text-[var(--ink)] font-semibold' : 'border-transparent text-[var(--mu)] hover:text-[var(--ink)]'
            }`}
          >
            {t}
          </button>
        ))}
      </div>

      {tab === 'overview' && (
        <div className="grid grid-cols-1 lg:grid-cols-3 gap-3 text-xs">
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
            <div className="font-semibold mb-2">Summary</div>
            <dl className="grid grid-cols-[120px_1fr] gap-y-1.5">
              <dt className="text-[var(--mu)]">Customer PO</dt><dd>{order.customer_po_no || '—'}</dd>
              <dt className="text-[var(--mu)]">Division</dt><dd>{order.division_name || '—'}</dd>
              <dt className="text-[var(--mu)]">First due</dt><dd className="tabular-nums">{summary.first_due_date || '—'}</dd>
              <dt className="text-[var(--mu)]">Predicted finish</dt><dd className="tabular-nums">{summary.predicted_finish ? formatIstDateTimeShort(summary.predicted_finish) : '—'}</dd>
              <dt className="text-[var(--mu)]">Days to due</dt><dd className="tabular-nums">{summary.days_to_due ?? '—'}</dd>
              {order.hold_reason && (<><dt className="text-[var(--mu)]">Hold reason</dt><dd className="text-[var(--warn)]">{order.hold_reason}</dd></>)}
            </dl>
          </div>
          <div className="lg:col-span-2 bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 overflow-x-auto">
            <div className="font-semibold mb-2">Order lines ({data.lines.length})</div>
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="py-1.5">#</th>
                  <th className="py-1.5">Item</th>
                  <th className="py-1.5 text-right">Qty</th>
                  <th className="py-1.5">Due</th>
                  <th className="py-1.5">Batches</th>
                  <th className="py-1.5">Flags</th>
                </tr>
              </thead>
              <tbody>
                {data.lines.map((l) => (
                  <tr key={l.id} className="border-b border-[var(--ln)]/60">
                    <td className="py-1.5 tabular-nums">{l.line_no}</td>
                    <td className="py-1.5">{l.item_code} — {l.item_name}</td>
                    <td className="py-1.5 text-right tabular-nums">{Number(l.qty)} {l.uom}</td>
                    <td className="py-1.5 tabular-nums">{String(l.due_date).slice(0, 10)}</td>
                    <td className="py-1.5 tabular-nums">{l.batch_count}</td>
                    <td className="py-1.5 text-[var(--warn)]">
                      {[l.route_pending && 'Route pending', l.bom_pending && 'BOM pending', l.material_shortage && 'Mat short'].filter(Boolean).join(', ') || 'OK'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'operations' && (
        <div className="flex flex-col gap-3">
          {canEdit('plan_batches') && distinctBatches.length > 0 && (
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <button
                type="button"
                onClick={() => setSplitTarget({ batch_id: distinctBatches[0].batch_id, batch_code: distinctBatches[0].batch_code, qty: '' })}
                className="px-2.5 py-1.5 border border-[var(--ln)] bg-[var(--sf)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <Split className="w-3.5 h-3.5" /> Split batch
              </button>
              {distinctBatches.length >= 2 && (
                <button
                  type="button"
                  onClick={() => setMergeForm({ open: true, target: distinctBatches[0].batch_id, source: distinctBatches[1].batch_id })}
                  className="px-2.5 py-1.5 border border-[var(--ln)] bg-[var(--sf)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
                >
                  <Merge className="w-3.5 h-3.5" /> Merge batches
                </button>
              )}
            </div>
          )}

          {ganttData.rows.length > 0 && (
            <VirtualGantt
              rows={ganttData.rows}
              bars={ganttData.bars}
              links={data.links.map((lk) => ({ fromId: lk.predecessor_operation_id, toId: lk.successor_operation_id }))}
              showLinks
              readOnly
              windowStartMs={ganttData.startMs}
              windowEndMs={ganttData.endMs}
              heightPx={Math.min(340, ganttData.rows.length * 32 + 72)}
              onSelectBar={(b) => setDrawerOpId(b.id)}
            />
          )}

          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2.5 py-2">Batch</th>
                  <th className="px-2.5 py-2">Step</th>
                  <th className="px-2.5 py-2">Machine</th>
                  <th className="px-2.5 py-2">Planned Start</th>
                  <th className="px-2.5 py-2">Planned End</th>
                  <th className="px-2.5 py-2 text-right">Qty done</th>
                  <th className="px-2.5 py-2">People</th>
                  <th className="px-2.5 py-2">Status</th>
                </tr>
              </thead>
              <tbody>
                {data.operations.length === 0 ? (
                  <tr><td colSpan={8} className="px-3 py-6 text-center text-[var(--mu)]">No operations generated yet.</td></tr>
                ) : (
                  data.operations.map((o) => (
                    <tr key={o.id} onClick={() => setDrawerOpId(o.id)} className="border-b border-[var(--ln)]/70 hover:bg-[var(--sf-2)] cursor-pointer">
                      <td className="px-2.5 py-2 font-num">{o.batch_code}</td>
                      <td className="px-2.5 py-2">{o.step_code} {o.name}</td>
                      <td className="px-2.5 py-2">{o.machine_code || o.machine_group_name}</td>
                      <td className="px-2.5 py-2 tabular-nums">{o.planned_start ? formatIstDateTimeShort(o.planned_start) : '—'}</td>
                      <td className="px-2.5 py-2 tabular-nums">{o.planned_end ? formatIstDateTimeShort(o.planned_end) : '—'}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{Number(o.qty_done || 0)}/{Number(o.output_qty || 0)}</td>
                      <td className="px-2.5 py-2 tabular-nums">{o.assigned_count}/{o.operators_needed}</td>
                      <td className="px-2.5 py-2">{o.status}{o.locked ? ' · Locked' : ''}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'routing' && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
          {routingGraphData.steps.length === 0 ? (
            <p className="text-xs text-[var(--mu)] m-0">No routing operations available to preview.</p>
          ) : (
            <RoutingGraphPreview steps={routingGraphData.steps} links={routingGraphData.links} />
          )}
        </div>
      )}

      {tab === 'materials' && (
        <div className="flex flex-col gap-2 text-xs">
          <div className="flex items-center justify-between">
            <span className="text-[var(--mu)]">Stage-wise BOM & requirement status</span>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={groupMatByStage}
                onChange={(e) => setGroupMatByStage(e.target.checked)}
              />
              <span>Group by stage</span>
            </label>
          </div>
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            {data.materials.length === 0 ? (
              <div className="px-3 py-6 text-center text-[var(--mu)]">No material requirements recorded.</div>
            ) : groupMatByStage ? (
              (() => {
                const groups = new Map<string, typeof data.materials>();
                for (const m of data.materials) {
                  const key = `${m.batch_code || `Line ${m.line_no}`} · Step ${m.step_code || '—'}`;
                  if (!groups.has(key)) groups.set(key, []);
                  groups.get(key)!.push(m);
                }
                return Array.from(groups.entries()).map(([label, rows]) => (
                  <div key={label} className="border-b border-[var(--ln)] last:border-b-0">
                    <div className="px-2.5 py-1.5 bg-[var(--sf-2)] font-semibold border-b border-[var(--ln)]/60">
                      {label}
                    </div>
                    <table className="w-full border-collapse text-xs">
                      <thead>
                        <tr className="text-left text-[var(--mu)] border-b border-[var(--ln)]/60">
                          <th className="px-2.5 py-1.5">Material</th>
                          <th className="px-2.5 py-1.5">Supply</th>
                          <th className="px-2.5 py-1.5 text-right">Need</th>
                          <th className="px-2.5 py-1.5 text-right">Issued</th>
                          <th className="px-2.5 py-1.5">Needed by</th>
                          <th className="px-2.5 py-1.5">Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((m) => (
                          <tr key={m.id} className="border-b border-[var(--ln)]/40 last:border-b-0">
                            <td className="px-2.5 py-1.5">{m.item_code} — {m.item_name}</td>
                            <td className="px-2.5 py-1.5 text-[var(--mu)]">
                              {m.supply === 'Earlier step' && m.from_step_code ? `From step ${m.from_step_code}` : 'Stock'}
                            </td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{Number(m.required_qty)} {m.uom}</td>
                            <td className="px-2.5 py-1.5 text-right tabular-nums">{Number(m.issued_qty)}</td>
                            <td className="px-2.5 py-1.5 tabular-nums">{m.needed_by ? String(m.needed_by).slice(0, 10) : '—'}</td>
                            <td className={`px-2.5 py-1.5 font-medium ${m.status === 'Short' ? 'text-[var(--bad)]' : 'text-[var(--ok)]'}`}>{m.status}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ));
              })()
            ) : (
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2.5 py-2">Line / Batch</th>
                    <th className="px-2.5 py-2">Step</th>
                    <th className="px-2.5 py-2">Material</th>
                    <th className="px-2.5 py-2 text-right">Need</th>
                    <th className="px-2.5 py-2 text-right">Issued</th>
                    <th className="px-2.5 py-2">Needed by</th>
                    <th className="px-2.5 py-2">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {data.materials.map((m) => (
                    <tr key={m.id} className="border-b border-[var(--ln)]/70">
                      <td className="px-2.5 py-2 tabular-nums">{m.batch_code || m.line_no}</td>
                      <td className="px-2.5 py-2 font-num">{m.step_code || '—'}</td>
                      <td className="px-2.5 py-2">{m.item_code} — {m.item_name}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{Number(m.required_qty)} {m.uom}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{Number(m.issued_qty)}</td>
                      <td className="px-2.5 py-2 tabular-nums">{m.needed_by ? String(m.needed_by).slice(0, 10) : '—'}</td>
                      <td className={`px-2.5 py-2 font-medium ${m.status === 'Short' ? 'text-[var(--bad)]' : 'text-[var(--ok)]'}`}>{m.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      {tab === 'progress' && (
        <div className="flex flex-col gap-3 text-xs">
          {canEdit('quantity_update') && data.operations.length > 0 && (
            <form onSubmit={handleAddProgress} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 flex flex-wrap items-end gap-2">
              <label className="flex flex-col gap-1 min-w-[220px]">
                <span>Operation</span>
                <select
                  required
                  value={progressForm.operation_id}
                  onChange={(e) => setProgressForm((p) => ({ ...p, operation_id: e.target.value }))}
                  className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                >
                  <option value="">Select operation...</option>
                  {data.operations.map((o) => (
                    <option key={o.id} value={o.id}>{o.batch_code} · {o.step_code} {o.name} ({o.status})</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1">
                <span>Event</span>
                <select
                  value={progressForm.event}
                  onChange={(e) => setProgressForm((p) => ({ ...p, event: e.target.value as typeof p.event }))}
                  className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                >
                  {['Started', 'Paused', 'Resumed', 'Quantity update', 'Completed'].map((ev) => (
                    <option key={ev} value={ev}>{ev}</option>
                  ))}
                </select>
              </label>
              <label className="flex flex-col gap-1 w-24">
                <span>Qty done</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={progressForm.qty_done}
                  onChange={(e) => setProgressForm((p) => ({ ...p, qty_done: e.target.value }))}
                  className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] tabular-nums"
                />
              </label>
              <label className="flex flex-col gap-1 w-24">
                <span>Scrap</span>
                <input
                  type="number"
                  min={0}
                  step="any"
                  value={progressForm.qty_scrap}
                  onChange={(e) => setProgressForm((p) => ({ ...p, qty_scrap: e.target.value }))}
                  className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] tabular-nums"
                />
              </label>
              <label className="flex flex-col gap-1 flex-1 min-w-[160px]">
                <span>Note</span>
                <input
                  type="text"
                  maxLength={200}
                  value={progressForm.note}
                  onChange={(e) => setProgressForm((p) => ({ ...p, note: e.target.value }))}
                  className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                />
              </label>
              <button type="submit" className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
                Log progress
              </button>
            </form>
          )}
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2.5 py-2">Time</th>
                  <th className="px-2.5 py-2">Operation</th>
                  <th className="px-2.5 py-2">Event</th>
                  <th className="px-2.5 py-2 text-right">Done</th>
                  <th className="px-2.5 py-2 text-right">Scrap</th>
                  <th className="px-2.5 py-2">Note</th>
                </tr>
              </thead>
              <tbody>
                {data.progress.length === 0 ? (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-[var(--mu)]">No progress logged yet.</td></tr>
                ) : (
                  data.progress.map((p) => (
                    <tr key={p.id} className="border-b border-[var(--ln)]/70">
                      <td className="px-2.5 py-2 tabular-nums">{formatIstDateTimeShort(p.event_time)}</td>
                      <td className="px-2.5 py-2">{p.step_code} {p.op_name}</td>
                      <td className="px-2.5 py-2 font-medium">{p.event}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{Number(p.qty_done)}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{Number(p.qty_scrap)}</td>
                      <td className="px-2.5 py-2 text-[var(--mu)]">{p.note || '—'}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {tab === 'despatches' && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-4 text-xs">
          {data.despatches.length === 0 ? (
            <p className="text-[var(--mu)] m-0">No despatches recorded. Full despatch workflow is part of Stage 6.</p>
          ) : (
            <ul className="divide-y divide-[var(--ln)]">
              {data.despatches.map((d) => (
                <li key={d.id} className="py-2 flex justify-between">
                  <span>{String(d.despatch_date).slice(0, 10)} · Invoice {d.invoice_no || '—'}</span>
                  <span className="tabular-nums font-semibold">{Number(d.qty)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {tab === 'history' && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 text-xs">
          {data.history.length === 0 ? (
            <p className="text-[var(--mu)] m-0">No audit entries yet.</p>
          ) : (
            <ul className="divide-y divide-[var(--ln)]">
              {data.history.map((h) => (
                <li key={h.id} className="py-2 flex items-center justify-between">
                  <div>
                    <span className="font-semibold">{h.action}</span>
                    <span className="text-[var(--mu)] ml-2">{h.entity}</span>
                    <span className="text-[var(--mu)] ml-2">by {h.user_name || 'System'}</span>
                  </div>
                  <span className="tabular-nums text-[var(--mu)]">{formatIstDateTimeShort(h.created_at)}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <OperationDrawer operationId={drawerOpId} onClose={() => setDrawerOpId(null)} onChanged={load} />

      <Drawer open={showExpedite} title="Expedite order" widthClass="max-w-sm" onClose={() => setShowExpedite(false)}>
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0 text-[var(--mu)]">Sets priority to Urgent and queues an auto-plan run.</p>
          <label className="flex flex-col gap-1">
            <span>Reason (required)</span>
            <textarea
              rows={3}
              value={expediteReason}
              onChange={(e) => setExpediteReason(e.target.value)}
              className="p-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowExpedite(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
            <button
              type="button"
              disabled={!expediteReason.trim()}
              onClick={handleExpedite}
              className="px-3 py-1.5 rounded bg-[var(--bad)] text-white font-semibold cursor-pointer disabled:opacity-50"
            >
              Expedite
            </button>
          </div>
        </div>
      </Drawer>

      <Drawer open={Boolean(splitTarget)} title="Split batch" widthClass="max-w-sm" onClose={() => setSplitTarget(null)}>
        {splitTarget && (
          <div className="flex flex-col gap-3 text-xs">
            <label className="flex flex-col gap-1">
              <span>Batch</span>
              <select
                value={splitTarget.batch_id}
                onChange={(e) => {
                  const found = distinctBatches.find((b) => b.batch_id === e.target.value);
                  if (found) setSplitTarget({ batch_id: found.batch_id, batch_code: found.batch_code, qty: splitTarget.qty });
                }}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                {distinctBatches.map((b) => <option key={b.batch_id} value={b.batch_id}>{b.batch_code}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span>Keep quantity in first part</span>
              <input
                type="number"
                step="any"
                min={0}
                value={splitTarget.qty}
                onChange={(e) => setSplitTarget((p) => (p ? { ...p, qty: e.target.value } : null))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] tabular-nums"
              />
            </label>
            <p className="m-0 text-[var(--mu)]">Both parts must meet minimum batch and split lot rules.</p>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setSplitTarget(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
              <button type="button" onClick={handleSplitBatch} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Split</button>
            </div>
          </div>
        )}
      </Drawer>

      <Drawer open={mergeForm.open} title="Merge batches" widthClass="max-w-sm" onClose={() => setMergeForm((p) => ({ ...p, open: false }))}>
        <div className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Target batch (keep)</span>
            <select
              value={mergeForm.target}
              onChange={(e) => setMergeForm((p) => ({ ...p, target: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            >
              {distinctBatches.map((b) => <option key={b.batch_id} value={b.batch_id}>{b.batch_code}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span>Source batch (merge & remove)</span>
            <select
              value={mergeForm.source}
              onChange={(e) => setMergeForm((p) => ({ ...p, source: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            >
              {distinctBatches.map((b) => <option key={b.batch_id} value={b.batch_id}>{b.batch_code}</option>)}
            </select>
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setMergeForm((p) => ({ ...p, open: false }))} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
            <button type="button" onClick={handleMergeBatches} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Merge</button>
          </div>
        </div>
      </Drawer>
    </div>
  );
}
