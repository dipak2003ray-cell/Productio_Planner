import { useEffect, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { Plus, Upload, Download, Flag, PauseCircle, PlayCircle, CheckCircle2, Send, Trash2, Truck } from 'lucide-react';
import { apiFetch, formatPaiseToInr } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { formatIstShortDate } from '../shared/orders';
import { FlagsDrawer, HoldOrderModal, OrderImportModal } from '../components/OrderModals';
import { DespatchModal } from '../components/DespatchModal';
import { Drawer } from '../components/Drawer';
import type { DueForDespatchBatchRow } from '../shared/apiTypes';

interface OrderRow {
  id: string;
  order_no: string;
  customer_name: string;
  customer_code: string;
  customer_po_no: string | null;
  division_code: string;
  order_date: string;
  confirmed_at: string | null;
  first_due_date: string | null;
  predicted_finish: string | null;
  days_to_due: number | null;
  health: 'Late' | 'At risk' | 'On track' | '—';
  priority: string;
  order_type: string;
  status: string;
  plan_state: string;
  value_paise: number;
  line_count: number;
  hold_reason: string | null;
  hold_note: string | null;
  hold_until: string | null;
  flags: string[];
  any_bom_pending: boolean;
  any_route_pending: boolean;
  has_material_short: boolean;
}

interface FilterOption { id: string; code: string; name: string; }

const PLAN_STATE_LABEL: Record<string, string> = {
  not_planned: 'Not planned',
  partly_planned: 'Partly planned',
  planned: 'Planned',
  no_operations: 'No operations',
};

const ALL_STATUSES = [
  'Draft', 'Confirmed', 'On hold', 'Released', 'In production',
  'Ready to despatch', 'Completed', 'Partly despatched', 'Despatched', 'Closed', 'Cancelled',
];

export function OrdersPage() {
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { canEdit, showToast } = useAuth();
  const editable = canEdit('orders_edit');
  const canConfirm = canEdit('order_confirm');
  const canControl = canEdit('order_control');
  const canHold = canEdit('hold_resume');
  const canDespatch = canEdit('record_despatch');

  const viewMode: 'list' | 'due' = searchParams.get('tab') === 'due' ? 'due' : 'list';
  const setViewMode = (mode: 'list' | 'due') => {
    const next = new URLSearchParams(searchParams);
    if (mode === 'due') next.set('tab', 'due');
    else next.delete('tab');
    setSearchParams(next, { replace: true });
  };

  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [dueBatches, setDueBatches] = useState<DueForDespatchBatchRow[]>([]);
  const [dueLoading, setDueLoading] = useState(false);
  const [despatchModalTarget, setDespatchModalTarget] = useState<{ orderNo: string; batches: DueForDespatchBatchRow[] } | null>(null);
  const [defaultKeepSlots, setDefaultKeepSlots] = useState(false);
  const [customers, setCustomers] = useState<FilterOption[]>([]);
  const [divisions, setDivisions] = useState<FilterOption[]>([]);
  const [loading, setLoading] = useState(true);

  const [search, setSearch] = useState('');
  const [statusFilters, setStatusFilters] = useState<string[]>([]);
  const [customerFilter, setCustomerFilter] = useState('');
  const [divisionFilter, setDivisionFilter] = useState('');
  const [priorityFilter, setPriorityFilter] = useState('');
  const [healthFilter, setHealthFilter] = useState(() => searchParams.get('health') || '');
  const [orderFrom, setOrderFrom] = useState('');
  const [orderTo, setOrderTo] = useState('');
  const [dueFrom, setDueFrom] = useState('');
  const [dueTo, setDueTo] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [pendingFilter, setPendingFilter] = useState('');
  const [showStatusPicker, setShowStatusPicker] = useState(false);

  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showImport, setShowImport] = useState(false);
  const [flagsOrderNo, setFlagsOrderNo] = useState<string | null>(null);
  const [holdTarget, setHoldTarget] = useState<OrderRow | null>(null);
  const [bulkHoldOpen, setBulkHoldOpen] = useState(false);
  const [resumeConfirmOrderNo, setResumeConfirmOrderNo] = useState<string | null>(null);
  const [bulkConfirmModal, setBulkConfirmModal] = useState(false);
  const [bulkResult, setBulkResult] = useState<{ succeeded: string[]; failed: { order_no: string; message: string }[] } | null>(null);

  useEffect(() => {
    Promise.all([
      apiFetch<{ items: FilterOption[] }>('/api/masters/customers'),
      apiFetch<{ items: FilterOption[] }>('/api/masters/divisions'),
    ])
      .then(([c, d]) => {
        setCustomers(c.items || []);
        setDivisions(d.items || []);
      })
      .catch(() => {
        // Non-blocking filter metadata load
      });
  }, []);

  const load = () => {
    setLoading(true);
    const params = new URLSearchParams();
    if (search.trim()) params.set('search', search.trim());
    if (statusFilters.length > 0) params.set('status', statusFilters.join(','));
    if (customerFilter) params.set('customer_id', customerFilter);
    if (divisionFilter) params.set('division_id', divisionFilter);
    if (priorityFilter) params.set('priority', priorityFilter);
    if (healthFilter) params.set('health', healthFilter);
    if (orderFrom) params.set('order_from', orderFrom);
    if (orderTo) params.set('order_to', orderTo);
    if (dueFrom) params.set('due_from', dueFrom);
    if (dueTo) params.set('due_to', dueTo);
    if (typeFilter) params.set('order_type', typeFilter);
    if (pendingFilter) params.set('pending', pendingFilter);
    apiFetch<{ items: OrderRow[]; default_hold_keeps_slots?: boolean }>(`/api/orders?${params.toString()}`)
      .then((res) => {
        setOrders(res.items || []);
        setDefaultKeepSlots(Boolean(res.default_hold_keeps_slots));
        setSelected(new Set());
      })
      .catch((err) => showToast(err instanceof Error ? err.message : 'Failed to load orders.', 'error'))
      .finally(() => setLoading(false));
  };

  const loadDue = () => {
    setDueLoading(true);
    apiFetch<{ items: DueForDespatchBatchRow[] }>('/api/despatches/due')
      .then((res) => setDueBatches(res.items || []))
      .catch((err) => showToast(err instanceof Error ? err.message : 'Failed to load due for despatch.', 'error'))
      .finally(() => setDueLoading(false));
  };

  useEffect(() => {
    if (viewMode === 'due') {
      loadDue();
      return;
    }
    const t = window.setTimeout(load, 150);
    return () => window.clearTimeout(t);
  }, [viewMode, search, statusFilters, customerFilter, divisionFilter, priorityFilter, healthFilter, orderFrom, orderTo, dueFrom, dueTo, typeFilter, pendingFilter]);

  const openDespatchModal = async (orderNo: string) => {
    try {
      const ctx = await apiFetch<{ batches: DueForDespatchBatchRow[] }>(
        `/api/orders/${encodeURIComponent(orderNo)}/despatches`,
      );
      setDespatchModalTarget({ orderNo, batches: ctx.batches || [] });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load batches for despatch.', 'error');
    }
  };

  const toggleAll = (checked: boolean) => {
    setSelected(checked ? new Set(orders.map((o) => o.order_no)) : new Set());
  };

  const toggleOne = (orderNo: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(orderNo)) next.delete(orderNo);
      else next.add(orderNo);
      return next;
    });
  };

  const toggleStatusFilter = (st: string) => {
    setStatusFilters((prev) => (prev.includes(st) ? prev.filter((x) => x !== st) : [...prev, st]));
  };

  const runBulk = async (
    action: 'confirm' | 'release' | 'hold' | 'resume',
    mode?: 'mark_pending_if_missing' | 'confirm_complete_only',
    hold?: { reason: string; note: string | null; hold_until: string | null; keep_slots: boolean },
  ) => {
    const order_nos = [...selected];
    if (!order_nos.length) return;
    try {
      const res = await apiFetch<{ succeeded: string[]; failed: { order_no: string; message: string }[] }>('/api/orders/bulk', {
        method: 'POST',
        body: JSON.stringify({ action, order_nos, mode, hold }),
      });
      setBulkConfirmModal(false);
      setBulkResult(res);
      showToast(`${res.succeeded.length} updated, ${res.failed.length} skipped/failed.`);
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Bulk action failed.', 'error');
    }
  };

  const handleExportSelected = async () => {
    const order_nos = [...selected];
    try {
      const csrf = document.cookie.match(/pp_csrf=([^;]+)/)?.[1]
        ? decodeURIComponent(document.cookie.match(/pp_csrf=([^;]+)/)![1])
        : '';
      const res = await fetch('/api/orders/export.csv', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': csrf,
        },
        body: JSON.stringify({ order_nos }),
      });
      if (!res.ok) throw new Error('Failed to export orders.');
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'orders_export.csv';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
      showToast(`Exported ${order_nos.length || orders.length} order(s).`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to export orders.', 'error');
    }
  };

  const handleQuickDelete = async (orderNo: string) => {
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}`, { method: 'DELETE' });
      showToast(`Draft order ${orderNo} deleted. Number will not be reused.`);
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not delete order.', 'error');
    }
  };

  const handleConfirmResume = async () => {
    if (!resumeConfirmOrderNo) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(resumeConfirmOrderNo)}/resume`, { method: 'POST' });
      showToast(`Order ${resumeConfirmOrderNo} resumed.`);
      setResumeConfirmOrderNo(null);
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not resume order.', 'error');
    }
  };

  const healthColor = (h: OrderRow['health']) => {
    if (h === 'Late') return 'text-[var(--bad)] bg-[var(--bad-bg)] border-[var(--bad)]';
    if (h === 'At risk') return 'text-[var(--warn)] bg-[var(--warn-bg)] border-[var(--warn)]';
    if (h === 'On track') return 'text-[var(--ok)] bg-[var(--sf-2)] border-[var(--ln)]';
    return 'text-[var(--mu)] border-transparent';
  };

  return (
    <div className="flex flex-col gap-3">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold m-0">Orders</h1>
          <p className="text-xs text-[var(--mu)] m-0">Sales orders, Regular and Custom routing, batch plans, holds and pending flags.</p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={handleExportSelected}
            className="h-8 px-3 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] text-xs inline-flex items-center gap-1.5 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Export CSV
          </button>
          {editable && (
            <>
              <button
                type="button"
                onClick={() => setShowImport(true)}
                className="h-8 px-3 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] text-xs inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                Import orders
              </button>
              <Link
                to="/orders/new"
                className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold inline-flex items-center gap-1.5"
              >
                <Plus className="w-3.5 h-3.5" />
                New order
              </Link>
            </>
          )}
        </div>
      </div>

      {/* View tabs */}
      <div className="flex items-center gap-1 border-b border-[var(--ln)] text-xs">
        <button
          type="button"
          onClick={() => setViewMode('list')}
          className={`px-3 py-2 border-b-2 -mb-px cursor-pointer ${
            viewMode === 'list' ? 'border-[var(--ac)] text-[var(--ink)] font-semibold' : 'border-transparent text-[var(--mu)] hover:text-[var(--ink)]'
          }`}
        >
          Orders list
        </button>
        <button
          type="button"
          onClick={() => setViewMode('due')}
          className={`px-3 py-2 border-b-2 -mb-px cursor-pointer ${
            viewMode === 'due' ? 'border-[var(--ac)] text-[var(--ink)] font-semibold' : 'border-transparent text-[var(--mu)] hover:text-[var(--ink)]'
          }`}
        >
          Due for despatch
        </button>
      </div>

      {viewMode === 'due' ? (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2.5 py-2">Order no</th>
                <th className="px-2.5 py-2">Customer</th>
                <th className="px-2.5 py-2">Item</th>
                <th className="px-2.5 py-2">Batch</th>
                <th className="px-2.5 py-2 text-right">Qty ready</th>
                <th className="px-2.5 py-2 text-right">Qty despatched</th>
                <th className="px-2.5 py-2">Planned despatch</th>
                <th className="px-2.5 py-2">Due date</th>
                <th className="px-2.5 py-2 text-right">Days waiting</th>
                <th className="px-2.5 py-2 text-right">Action</th>
              </tr>
            </thead>
            <tbody>
              {dueLoading ? (
                <tr><td colSpan={10} className="px-4 py-8 text-center text-[var(--mu)]">Loading batches due for despatch...</td></tr>
              ) : dueBatches.length === 0 ? (
                <tr><td colSpan={10} className="px-4 py-8 text-center text-[var(--mu)]">No batches due or ready for despatch.</td></tr>
              ) : dueBatches.map((b) => (
                <tr key={b.batch_id} className="border-b border-[var(--ln)]/70 hover:bg-[var(--sf-2)]">
                  <td className="px-2.5 py-2 font-num font-semibold">
                    <Link to={`/orders/${encodeURIComponent(b.order_no)}?tab=despatches`} className="text-[var(--ac)] hover:underline">
                      {b.order_no}
                    </Link>
                  </td>
                  <td className="px-2.5 py-2">{b.customer_name}</td>
                  <td className="px-2.5 py-2">{b.item_code} — {b.item_name}</td>
                  <td className="px-2.5 py-2 font-num">{b.batch_code}</td>
                  <td className="px-2.5 py-2 text-right tabular-nums font-semibold">{b.ready_to_despatch} {b.uom}</td>
                  <td className="px-2.5 py-2 text-right tabular-nums">{b.already_despatched} {b.uom}</td>
                  <td className="px-2.5 py-2 tabular-nums">{b.planned_despatch}</td>
                  <td className="px-2.5 py-2 tabular-nums">{b.due_date}</td>
                  <td className="px-2.5 py-2 text-right tabular-nums">{b.days_waiting ?? '—'}</td>
                  <td className="px-2.5 py-2 text-right">
                    {canDespatch && (
                      <button
                        type="button"
                        onClick={() => openDespatchModal(b.order_no)}
                        className="px-2.5 py-1 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1 cursor-pointer"
                      >
                        <Truck className="w-3.5 h-3.5" /> Record despatch
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <>
      {/* Filters */}
      <div className="flex flex-wrap items-end gap-2 p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded text-xs">
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Search</span>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder="Order no, customer, PO..."
            className="h-8 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf-2)] w-48"
          />
        </label>

        <div className="relative flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Status</span>
          <button
            type="button"
            onClick={() => setShowStatusPicker((v) => !v)}
            className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] min-w-28 text-left cursor-pointer"
          >
            {statusFilters.length === 0 ? 'All statuses' : `${statusFilters.length} selected`}
          </button>
          {showStatusPicker && (
            <div className="absolute top-14 left-0 z-20 w-48 p-2 bg-[var(--sf)] border border-[var(--ln)] rounded shadow-md flex flex-col gap-1 max-h-60 overflow-auto">
              {ALL_STATUSES.map((s) => (
                <label key={s} className="flex items-center gap-2 cursor-pointer text-[11px]">
                  <input type="checkbox" checked={statusFilters.includes(s)} onChange={() => toggleStatusFilter(s)} />
                  <span>{s}</span>
                </label>
              ))}
              <button
                type="button"
                onClick={() => { setStatusFilters([]); setShowStatusPicker(false); }}
                className="mt-1 pt-1 border-t border-[var(--ln)] text-[11px] text-[var(--ac)] text-left cursor-pointer"
              >
                Clear statuses
              </button>
            </div>
          )}
        </div>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Customer</span>
          <select value={customerFilter} onChange={(e) => setCustomerFilter(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All customers</option>
            {customers.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Division</span>
          <select value={divisionFilter} onChange={(e) => setDivisionFilter(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All divisions</option>
            {divisions.map((d) => <option key={d.id} value={d.id}>{d.code}</option>)}
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Priority</span>
          <select value={priorityFilter} onChange={(e) => setPriorityFilter(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All</option>
            {['Urgent', 'High', 'Normal', 'Low'].map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Health</span>
          <select value={healthFilter} onChange={(e) => setHealthFilter(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All</option>
            <option value="Late,At risk">Late &amp; at risk</option>
            <option value="Late">Late</option>
            <option value="At risk">At risk</option>
            <option value="On track">On track</option>
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Type</span>
          <select value={typeFilter} onChange={(e) => setTypeFilter(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All types</option>
            <option value="Regular">Regular</option>
            <option value="Custom">Custom</option>
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Flags</span>
          <select value={pendingFilter} onChange={(e) => setPendingFilter(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All flags</option>
            <option value="any">Any flag / hold</option>
            <option value="bom">BOM pending</option>
            <option value="route">Route pending</option>
            <option value="material">Material short</option>
            <option value="hold">On hold</option>
          </select>
        </label>

        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Order from</span>
          <input type="date" value={orderFrom} onChange={(e) => setOrderFrom(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Order to</span>
          <input type="date" value={orderTo} onChange={(e) => setOrderTo(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Due from</span>
          <input type="date" value={dueFrom} onChange={(e) => setDueFrom(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
        </label>
        <label className="flex flex-col gap-0.5">
          <span className="text-[10px] text-[var(--mu)]">Due to</span>
          <input type="date" value={dueTo} onChange={(e) => setDueTo(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
        </label>

        <span className="ml-auto text-[var(--mu)] tabular-nums h-8 inline-flex items-center">{orders.length} order(s)</span>
      </div>

      {/* Bulk action bar */}
      {selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 px-3 py-2 bg-[var(--sf-2)] border border-[var(--ac)] rounded text-xs">
          <span className="font-semibold tabular-nums">{selected.size} selected</span>
          {canConfirm && (
            <button
              type="button"
              onClick={() => setBulkConfirmModal(true)}
              className="h-7 px-2.5 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" /> Confirm
            </button>
          )}
          {canControl && (
            <button
              type="button"
              onClick={() => runBulk('release')}
              className="h-7 px-2.5 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Send className="w-3.5 h-3.5" /> Release ready
            </button>
          )}
          {canHold && (
            <>
              <button
                type="button"
                onClick={() => setBulkHoldOpen(true)}
                className="h-7 px-2.5 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <PauseCircle className="w-3.5 h-3.5" /> Hold selected
              </button>
              <button
                type="button"
                onClick={() => runBulk('resume')}
                className="h-7 px-2.5 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <PlayCircle className="w-3.5 h-3.5" /> Resume
              </button>
            </>
          )}
          <button
            type="button"
            onClick={handleExportSelected}
            className="h-7 px-2.5 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" /> Export selected
          </button>
        </div>
      )}

      {bulkResult && (
        <div className="p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded text-xs flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <strong>Last bulk result: {bulkResult.succeeded.length} done, {bulkResult.failed.length} failed/skipped</strong>
            <button type="button" onClick={() => setBulkResult(null)} className="text-[var(--mu)] underline cursor-pointer">Dismiss</button>
          </div>
          {bulkResult.succeeded.map((orderNo) => (
            <div key={orderNo} className="text-[var(--ok)]">
              <span className="font-num font-medium">{orderNo}</span>: Done
            </div>
          ))}
          {bulkResult.failed.map((f) => (
            <div key={f.order_no} className="text-[var(--bad)]">
              <span className="font-num font-medium">{f.order_no}</span>: {f.message}
            </div>
          ))}
        </div>
      )}

      {/* Table */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded overflow-x-auto">
        <table className="w-full text-xs border-collapse">
          <thead>
            <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left">
              <th className="px-2 py-2 w-8">
                <input
                  type="checkbox"
                  checked={orders.length > 0 && selected.size === orders.length}
                  onChange={(e) => toggleAll(e.target.checked)}
                />
              </th>
              <th className="px-2 py-2 font-semibold">Order No</th>
              <th className="px-2 py-2 font-semibold">Customer</th>
              <th className="px-2 py-2 font-semibold">PO No</th>
              <th className="px-2 py-2 font-semibold">Division</th>
              <th className="px-2 py-2 font-semibold">Order Date</th>
              <th className="px-2 py-2 font-semibold">Confirmed</th>
              <th className="px-2 py-2 font-semibold">Type</th>
              <th className="px-2 py-2 font-semibold">Priority</th>
              <th className="px-2 py-2 font-semibold">Lines</th>
              <th className="px-2 py-2 font-semibold">First Due</th>
              <th className="px-2 py-2 font-semibold">Predicted Finish</th>
              <th className="px-2 py-2 font-semibold text-right">Days to Due</th>
              <th className="px-2 py-2 font-semibold">Health</th>
              <th className="px-2 py-2 font-semibold">Status</th>
              <th className="px-2 py-2 font-semibold">Plan State</th>
              <th className="px-2 py-2 font-semibold">Flags</th>
              <th className="px-2 py-2 font-semibold text-right">Value</th>
              <th className="px-2 py-2 font-semibold text-right">Actions</th>
            </tr>
          </thead>
          <tbody>
            {loading ? (
              <tr>
                <td colSpan={19} className="px-4 py-8 text-center text-[var(--mu)]">Loading orders...</td>
              </tr>
            ) : orders.length === 0 ? (
              <tr>
                <td colSpan={19} className="px-4 py-10 text-center text-[var(--mu)]">
                  No orders yet. Click <strong>New order</strong> or <strong>Import orders</strong> to get started.
                </td>
              </tr>
            ) : (
              orders.map((o) => (
                <tr key={o.id} className="border-b border-[var(--ln)] last:border-b-0 hover:bg-[var(--sf-2)]">
                  <td className="px-2 py-2">
                    <input type="checkbox" checked={selected.has(o.order_no)} onChange={() => toggleOne(o.order_no)} />
                  </td>
                  <td className="px-2 py-2 whitespace-nowrap">
                    <Link to={`/orders/${encodeURIComponent(o.order_no)}/edit`} className="font-num font-semibold text-[var(--ac)] hover:underline">
                      {o.order_no}
                    </Link>
                  </td>
                  <td className="px-2 py-2">{o.customer_name}</td>
                  <td className="px-2 py-2 text-[var(--mu)]">{o.customer_po_no || '—'}</td>
                  <td className="px-2 py-2 font-num">{o.division_code}</td>
                  <td className="px-2 py-2 tabular-nums whitespace-nowrap">{o.order_date ? formatIstShortDate(o.order_date) : '—'}</td>
                  <td className="px-2 py-2 tabular-nums whitespace-nowrap text-[var(--mu)]">{o.confirmed_at ? formatIstShortDate(o.confirmed_at) : '—'}</td>
                  <td className="px-2 py-2">{o.order_type}</td>
                  <td className="px-2 py-2">{o.priority}</td>
                  <td className="px-2 py-2 tabular-nums">{o.line_count}</td>
                  <td className="px-2 py-2 tabular-nums whitespace-nowrap">{o.first_due_date ? formatIstShortDate(o.first_due_date) : '—'}</td>
                  <td className="px-2 py-2 tabular-nums whitespace-nowrap text-[var(--mu)]">{o.predicted_finish ? formatIstShortDate(o.predicted_finish) : '—'}</td>
                  <td className={`px-2 py-2 tabular-nums text-right ${o.days_to_due !== null && o.days_to_due < 0 ? 'text-[var(--bad)] font-semibold' : ''}`}>
                    {o.days_to_due !== null ? o.days_to_due : '—'}
                  </td>
                  <td className="px-2 py-2 whitespace-nowrap">
                    <span className={`inline-block px-1.5 py-0.5 rounded border text-[11px] font-medium ${healthColor(o.health)}`}>
                      {o.health}
                    </span>
                  </td>
                  <td className="px-2 py-2 font-medium whitespace-nowrap">{o.status}</td>
                  <td className="px-2 py-2 text-[var(--mu)] whitespace-nowrap">{PLAN_STATE_LABEL[o.plan_state] || o.plan_state}</td>
                  <td className="px-2 py-2">
                    {o.flags.length === 0 ? (
                      <span className="text-[var(--mu)]">—</span>
                    ) : (
                      <span className={`text-[11px] font-medium ${o.status === 'On hold' || o.has_material_short ? 'text-[var(--bad)]' : 'text-[var(--warn)]'}`}>
                        {o.flags.join(' · ')}
                      </span>
                    )}
                  </td>
                  <td className="px-2 py-2 text-right tabular-nums whitespace-nowrap">{formatPaiseToInr(o.value_paise)}</td>
                  <td className="px-2 py-2">
                    <div className="flex items-center justify-end gap-1">
                      <button
                        type="button"
                        onClick={() => setFlagsOrderNo(o.order_no)}
                        title="Flags & pending items"
                        className="p-1 rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                      >
                        <Flag className="w-3.5 h-3.5" />
                      </button>
                      {canHold && o.status !== 'On hold' && ['Draft', 'Confirmed', 'Released', 'In production'].includes(o.status) && (
                        <button
                          type="button"
                          onClick={() => setHoldTarget(o)}
                          title="Put on hold"
                          className="p-1 rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                        >
                          <PauseCircle className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {canHold && o.status === 'On hold' && (
                        <button
                          type="button"
                          onClick={() => setResumeConfirmOrderNo(o.order_no)}
                          title="Resume order"
                          className="p-1 rounded text-[var(--ok)] hover:bg-[var(--muted-bg)] cursor-pointer"
                        >
                          <PlayCircle className="w-3.5 h-3.5" />
                        </button>
                      )}
                      {editable && o.status === 'Draft' && (
                        <button
                          type="button"
                          onClick={() => handleQuickDelete(o.order_no)}
                          title="Delete draft"
                          className="p-1 rounded text-[var(--bad)] hover:bg-[var(--bad-bg)] cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => navigate(`/orders/${encodeURIComponent(o.order_no)}/edit`)}
                        className="px-2 py-0.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                      >
                        Open
                      </button>
                    </div>
                  </td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>

      {/* Bulk Confirm T62 dialog */}
      <Drawer
        open={bulkConfirmModal}
        title={`Confirm ${selected.size} selected order(s)`}
        widthClass="max-w-md"
        onClose={() => setBulkConfirmModal(false)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0 text-[var(--mu)]">
            How should orders with a missing routing or BOM be handled?
          </p>
          <button
            type="button"
            onClick={() => runBulk('confirm', 'mark_pending_if_missing')}
            className="p-3 text-left border border-[var(--ln)] rounded hover:bg-[var(--sf-2)] cursor-pointer"
          >
            <div className="font-semibold">Confirm all; mark missing as pending</div>
            <div className="text-[var(--mu)] mt-0.5">Orders missing a routing or BOM are confirmed with automatic pending flags set.</div>
          </button>
          <button
            type="button"
            onClick={() => runBulk('confirm', 'confirm_complete_only')}
            className="p-3 text-left border border-[var(--ln)] rounded hover:bg-[var(--sf-2)] cursor-pointer"
          >
            <div className="font-semibold">Confirm complete orders only</div>
            <div className="text-[var(--mu)] mt-0.5">Orders with missing routing or BOM stay in Draft and are listed in the result.</div>
          </button>
        </div>
      </Drawer>

      {/* Resume confirm dialog */}
      <Drawer
        open={Boolean(resumeConfirmOrderNo)}
        title="Resume order"
        widthClass="max-w-sm"
        onClose={() => setResumeConfirmOrderNo(null)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0">Resume order <strong className="font-num">{resumeConfirmOrderNo}</strong>?</p>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setResumeConfirmOrderNo(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button type="button" onClick={handleConfirmResume} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
              Resume
            </button>
          </div>
        </div>
      </Drawer>

      <OrderImportModal open={showImport} onClose={() => setShowImport(false)} onImported={load} />
      <FlagsDrawer open={Boolean(flagsOrderNo)} orderNo={flagsOrderNo || ''} onClose={() => setFlagsOrderNo(null)} onChanged={load} />
      <HoldOrderModal
        open={Boolean(holdTarget)}
        orderNo={holdTarget?.order_no || ''}
        mode="create"
        defaultKeepSlots={defaultKeepSlots}
        onClose={() => setHoldTarget(null)}
        onSaved={load}
      />
      <HoldOrderModal
        open={bulkHoldOpen}
        orderNo=""
        mode="create"
        defaultKeepSlots={defaultKeepSlots}
        onClose={() => setBulkHoldOpen(false)}
        onSaved={load}
        onSubmitOverride={(payload) => runBulk('hold', undefined, payload)}
      />
        </>
      )}
      <DespatchModal
        open={Boolean(despatchModalTarget)}
        orderNo={despatchModalTarget?.orderNo || ''}
        batches={despatchModalTarget?.batches || []}
        onClose={() => setDespatchModalTarget(null)}
        onSaved={() => {
          loadDue();
          load();
        }}
      />
    </div>
  );
}

