import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Plus, Upload, Flag, PauseCircle, PlayCircle, CheckCircle2, Send, Trash2 } from 'lucide-react';
import { apiFetch, formatPaiseToInr } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { formatIstShortDate } from '../shared/orders';
import { FlagsDrawer, HoldOrderModal, OrderImportModal } from '../components/OrderModals';
import { Drawer } from '../components/Drawer';

interface OrderRow {
  id: string;
  order_no: string;
  customer_name: string;
  customer_code: string;
  customer_po_no: string | null;
  division_code: string;
  order_date: string;
  first_due_date: string | null;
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

const PLAN_STATE_LABEL: Record<string, string> = {
  not_planned: 'Not planned',
  partly_planned: 'Partly planned',
  planned: 'Planned',
  no_operations: 'No operations',
};

export function OrdersPage() {
  const navigate = useNavigate();
  const { canEdit, showToast } = useAuth();
  const editable = canEdit('orders_edit');
  const canConfirm = canEdit('order_confirm');
  const canControl = canEdit('order_control');
  const canHold = canEdit('hold_resume');

  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState('');
  const [typeFilter, setTypeFilter] = useState('');
  const [pendingFilter, setPendingFilter] = useState('');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [showImport, setShowImport] = useState(false);
  const [flagsOrderNo, setFlagsOrderNo] = useState<string | null>(null);
  const [holdTarget, setHoldTarget] = useState<OrderRow | null>(null);
  const [bulkConfirmModal, setBulkConfirmModal] = useState(false);
  const [bulkResult, setBulkResult] = useState<{ succeeded: string[]; failed: { order_no: string; message: string }[] } | null>(null);

  const load = () => {
    setLoading(true);
    const params = new URLSearchParams();
    if (search.trim()) params.set('search', search.trim());
    if (statusFilter) params.set('status', statusFilter);
    if (typeFilter) params.set('order_type', typeFilter);
    if (pendingFilter) params.set('pending', pendingFilter);
    apiFetch<{ items: OrderRow[] }>(`/api/orders?${params.toString()}`)
      .then((res) => {
        setOrders(res.items || []);
        setSelected(new Set());
      })
      .catch((err) => showToast(err instanceof Error ? err.message : 'Failed to load orders.', 'error'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    const t = window.setTimeout(load, 150);
    return () => window.clearTimeout(t);
  }, [search, statusFilter, typeFilter, pendingFilter]);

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

  const runBulk = async (action: 'confirm' | 'release' | 'resume', mode?: 'mark_pending_if_missing' | 'confirm_complete_only') => {
    const order_nos = [...selected];
    if (!order_nos.length) return;
    try {
      const res = await apiFetch<{ succeeded: string[]; failed: { order_no: string; message: string }[] }>('/api/orders/bulk', {
        method: 'POST',
        body: JSON.stringify({ action, order_nos, mode }),
      });
      setBulkConfirmModal(false);
      setBulkResult(res);
      showToast(`${res.succeeded.length} updated, ${res.failed.length} skipped/failed.`);
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Bulk action failed.', 'error');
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

  const handleQuickResume = async (orderNo: string) => {
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/resume`, { method: 'POST' });
      showToast(`Order ${orderNo} resumed.`);
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Could not resume order.', 'error');
    }
  };

  return (
    <div className="flex flex-col gap-3">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h1 className="text-lg font-semibold m-0">Orders</h1>
          <p className="text-xs text-[var(--mu)] m-0">Sales orders, Regular and Custom routing, batch plans, holds and pending flags.</p>
        </div>
        {editable && (
          <div className="flex items-center gap-2">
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
          </div>
        )}
      </div>

      {/* Filters */}
      <div className="flex flex-wrap items-center gap-2 p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded text-xs">
        <input
          type="search"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Search order no, customer, PO..."
          className="h-8 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf-2)] w-64"
        />
        <select
          value={statusFilter}
          onChange={(e) => setStatusFilter(e.target.value)}
          className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
        >
          <option value="">All statuses</option>
          {['Draft', 'Confirmed', 'On hold', 'Released', 'In production', 'Ready to despatch', 'Completed', 'Partly despatched', 'Despatched', 'Closed', 'Cancelled'].map((s) => (
            <option key={s} value={s}>{s}</option>
          ))}
        </select>
        <select
          value={typeFilter}
          onChange={(e) => setTypeFilter(e.target.value)}
          className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
        >
          <option value="">All types</option>
          <option value="Regular">Regular</option>
          <option value="Custom">Custom</option>
        </select>
        <select
          value={pendingFilter}
          onChange={(e) => setPendingFilter(e.target.value)}
          className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
        >
          <option value="">All flags</option>
          <option value="any">Any flag / hold</option>
          <option value="bom">BOM pending</option>
          <option value="route">Route pending</option>
          <option value="material">Material short</option>
          <option value="hold">On hold</option>
        </select>
        <span className="ml-auto text-[var(--mu)] tabular-nums">{orders.length} order(s)</span>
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
            <button
              type="button"
              onClick={() => runBulk('resume')}
              className="h-7 px-2.5 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
            >
              <PlayCircle className="w-3.5 h-3.5" /> Resume
            </button>
          )}
        </div>
      )}

      {bulkResult && (
        <div className="p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded text-xs flex flex-col gap-1">
          <div className="flex items-center justify-between">
            <strong>Last bulk result: {bulkResult.succeeded.length} succeeded, {bulkResult.failed.length} failed/skipped</strong>
            <button type="button" onClick={() => setBulkResult(null)} className="text-[var(--mu)] underline cursor-pointer">Dismiss</button>
          </div>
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
              <th className="px-2 py-2 font-semibold">Type</th>
              <th className="px-2 py-2 font-semibold">Priority</th>
              <th className="px-2 py-2 font-semibold">Lines</th>
              <th className="px-2 py-2 font-semibold">First Due</th>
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
                <td colSpan={13} className="px-4 py-8 text-center text-[var(--mu)]">Loading orders...</td>
              </tr>
            ) : orders.length === 0 ? (
              <tr>
                <td colSpan={13} className="px-4 py-10 text-center text-[var(--mu)]">
                  No orders yet. Click <strong>New order</strong> or <strong>Import orders</strong> to get started.
                </td>
              </tr>
            ) : (
              orders.map((o) => (
                <tr key={o.id} className="border-b border-[var(--ln)] last:border-b-0 hover:bg-[var(--sf-2)]">
                  <td className="px-2 py-2">
                    <input type="checkbox" checked={selected.has(o.order_no)} onChange={() => toggleOne(o.order_no)} />
                  </td>
                  <td className="px-2 py-2">
                    <Link to={`/orders/${encodeURIComponent(o.order_no)}/edit`} className="font-num font-semibold text-[var(--ac)] hover:underline">
                      {o.order_no}
                    </Link>
                  </td>
                  <td className="px-2 py-2">{o.customer_name}</td>
                  <td className="px-2 py-2 text-[var(--mu)]">{o.customer_po_no || '—'}</td>
                  <td className="px-2 py-2">{o.order_type}</td>
                  <td className="px-2 py-2">{o.priority}</td>
                  <td className="px-2 py-2 tabular-nums">{o.line_count}</td>
                  <td className="px-2 py-2 tabular-nums whitespace-nowrap">{o.first_due_date ? formatIstShortDate(o.first_due_date) : '—'}</td>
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
                          onClick={() => handleQuickResume(o.order_no)}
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

      <OrderImportModal open={showImport} onClose={() => setShowImport(false)} onImported={load} />
      <FlagsDrawer open={Boolean(flagsOrderNo)} orderNo={flagsOrderNo || ''} onClose={() => setFlagsOrderNo(null)} onChanged={load} />
      <HoldOrderModal
        open={Boolean(holdTarget)}
        orderNo={holdTarget?.order_no || ''}
        mode="create"
        onClose={() => setHoldTarget(null)}
        onSaved={load}
      />
    </div>
  );
}
