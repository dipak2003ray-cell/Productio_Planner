import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, Trash2, CalendarSearch, Flag, PauseCircle, PlayCircle, Send, CheckCircle2, Ban } from 'lucide-react';
import { apiFetch, ApiError, formatPaiseToInr } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { formatIstShortDate, toIstDateOnly } from '../shared/orders';
import { RoutingEditorDrawer } from './MastersPages';
import { BomEditorDrawer, FlagsDrawer, HoldOrderModal, PlanBatchesModal } from '../components/OrderModals';
import { Drawer } from '../components/Drawer';

interface Customer { id: string; code: string; name: string; }
interface Division { id: string; code: string; name: string; }
interface Item { id: string; code: string; name: string; item_type: string; uom: string; division_id: string | null; min_batch_qty: number | null; }
interface RoutingTemplate { id: string; code: string; name: string; }

interface OrderLineDraft {
  id?: string;
  line_no?: number;
  item_id: string;
  qty: number;
  uom?: string;
  due_date: string;
  unit_price_inr: string;
  delivery_mode: string;
  routing_step_count?: number;
  bom_line_count?: number;
  route_pending?: boolean;
  bom_pending?: boolean;
  plan_state?: string;
  batches?: { batch_no: number; qty: number; due_date: string }[];
}

export function OrderFormPage() {
  const { orderNo } = useParams();
  const isNew = !orderNo;
  const navigate = useNavigate();
  const { canEdit, showToast } = useAuth();

  const canEditOrder = canEdit('orders_edit');
  const canConfirm = canEdit('order_confirm');
  const canControl = canEdit('order_control');
  const canHold = canEdit('hold_resume');
  const canCustomRoute = canEdit('custom_routing_bom');
  const canPlanBatches = canEdit('plan_batches');

  const [customers, setCustomers] = useState<Customer[]>([]);
  const [divisions, setDivisions] = useState<Division[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [templates, setTemplates] = useState<RoutingTemplate[]>([]);

  const [status, setStatus] = useState('Draft');
  const [customerId, setCustomerId] = useState('');
  const [customerPoNo, setCustomerPoNo] = useState('');
  const [orderDate, setOrderDate] = useState(() => toIstDateOnly(new Date()));
  const [divisionId, setDivisionId] = useState('');
  const [priority, setPriority] = useState('Normal');
  const [orderType, setOrderType] = useState<'Regular' | 'Custom'>('Regular');
  const [advanceInr, setAdvanceInr] = useState('0');
  const [remarks, setRemarks] = useState('');
  const [holdInfo, setHoldInfo] = useState<{ reason: string | null; note: string | null; until: string | null; chip: string | null }>({ reason: null, note: null, until: null, chip: null });
  const [earliest, setEarliest] = useState<{ finish: string | null; despatch: string | null; limiting: string | null }>({ finish: null, despatch: null, limiting: null });
  const [lines, setLines] = useState<OrderLineDraft[]>([]);

  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Dialog states
  const [confirmMissingModal, setConfirmMissingModal] = useState<{ orderNo: string; message: string } | null>(null);
  const [releaseModal, setReleaseModal] = useState<{ message: string; blocked: { line_no: number; reason: string }[]; readyLines: number[]; matShort: number[] } | null>(null);
  const [holdModal, setHoldModal] = useState<'create' | 'edit' | null>(null);
  const [showFlags, setShowFlags] = useState(false);
  const [batchesLine, setBatchesLine] = useState<{ id: string; label: string } | null>(null);
  const [routingLine, setRoutingLine] = useState<{ id: string; label: string } | null>(null);
  const [bomLine, setBomLine] = useState<{ id: string; label: string } | null>(null);
  const [startFromLine, setStartFromLine] = useState<{ id: string; label: string } | null>(null);
  const [startFromTemplateId, setStartFromTemplateId] = useState('');

  const loadOrder = async () => {
    if (!orderNo) return;
    const res = await apiFetch<{ order: any; lines: any[] }>(`/api/orders/${encodeURIComponent(orderNo)}`);
    const o = res.order;
    setStatus(o.status);
    setCustomerId(o.customer_id);
    setCustomerPoNo(o.customer_po_no || '');
    setOrderDate(o.order_date || toIstDateOnly(new Date()));
    setDivisionId(o.division_id);
    setPriority(o.priority);
    setOrderType(o.order_type === 'Custom' ? 'Custom' : 'Regular');
    setAdvanceInr(String(Number(o.advance_received_paise || 0) / 100));
    setRemarks(o.remarks || '');
    setHoldInfo({ reason: o.hold_reason, note: o.hold_note, until: o.hold_until, chip: o.hold_chip });
    setEarliest({ finish: o.earliest_possible_finish, despatch: null, limiting: o.earliest_limiting });
    setLines(
      (res.lines || []).map((l) => ({
        id: l.id,
        line_no: l.line_no,
        item_id: l.item_id,
        qty: Number(l.qty),
        uom: l.uom,
        due_date: l.due_date,
        unit_price_inr: l.unit_price_paise !== null && l.unit_price_paise !== undefined ? String(Number(l.unit_price_paise) / 100) : '',
        delivery_mode: l.delivery_mode || 'Single',
        routing_step_count: Number(l.routing_step_count || 0),
        bom_line_count: Number(l.bom_line_count || 0),
        route_pending: Boolean(l.route_pending),
        bom_pending: Boolean(l.bom_pending),
        plan_state: l.plan_state,
        batches: l.batches || [],
      })),
    );
  };

  useEffect(() => {
    setLoading(true);
    setError('');
    Promise.all([
      apiFetch<{ items: Customer[] }>('/api/masters/customers'),
      apiFetch<{ items: Division[] }>('/api/masters/divisions'),
      apiFetch<{ items: Item[] }>('/api/masters/items'),
      apiFetch<{ items: RoutingTemplate[] }>('/api/masters/routing-templates'),
    ])
      .then(async ([c, d, it, tp]) => {
        setCustomers(c.items || []);
        setDivisions(d.items || []);
        const fgSfg = (it.items || []).filter((x) => x.item_type === 'FG' || x.item_type === 'SFG');
        setItems(fgSfg);
        setTemplates(tp.items || []);
        if (isNew) {
          setCustomerId(c.items?.[0]?.id || '');
          setDivisionId(d.items?.[0]?.id || '');
          setLines([
            {
              item_id: fgSfg[0]?.id || '',
              qty: 1,
              uom: fgSfg[0]?.uom || 'nos',
              due_date: toIstDateOnly(new Date(Date.now() + 7 * 86_400_000)),
              unit_price_inr: '',
              delivery_mode: 'Single',
            },
          ]);
        } else {
          await loadOrder();
        }
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load order data.'))
      .finally(() => setLoading(false));
  }, [orderNo]);

  const itemMap = new Map(items.map((i) => [i.id, i]));
  const totalPaise = lines.reduce((sum, l) => {
    const up = Number(l.unit_price_inr || 0);
    return sum + (Number.isFinite(up) ? Math.round(up * 100 * Number(l.qty || 0)) : 0);
  }, 0);

  const locked = !canEditOrder || ['Closed', 'Cancelled', 'Despatched'].includes(status);

  const buildPayload = () => ({
    customer_id: customerId,
    customer_po_no: customerPoNo.trim() || null,
    order_date: orderDate,
    division_id: divisionId,
    priority,
    order_type: orderType,
    advance_received_paise: Math.max(0, Math.round(Number(advanceInr || 0) * 100)),
    remarks: remarks.trim() || null,
    lines: lines.map((l) => ({
      ...(l.id ? { id: l.id } : {}),
      item_id: l.item_id,
      qty: Number(l.qty),
      due_date: l.due_date,
      unit_price_paise: l.unit_price_inr.trim() !== '' ? Math.round(Number(l.unit_price_inr) * 100) : null,
      delivery_mode: l.delivery_mode || 'Single',
    })),
  });

  const handleSave = async (andConfirm = false) => {
    setSaving(true);
    setError('');
    try {
      let targetOrderNo = orderNo || '';
      if (isNew) {
        const res = await apiFetch<{ order_no: string }>('/api/orders', {
          method: 'POST',
          body: JSON.stringify(buildPayload()),
        });
        targetOrderNo = res.order_no;
      } else {
        await apiFetch(`/api/orders/${encodeURIComponent(targetOrderNo)}`, {
          method: 'PATCH',
          body: JSON.stringify(buildPayload()),
        });
      }

      if (andConfirm) {
        try {
          await apiFetch(`/api/orders/${encodeURIComponent(targetOrderNo)}/confirm`, {
            method: 'POST',
            body: JSON.stringify({ mark_pending_if_missing: false }),
          });
          showToast(`Order ${targetOrderNo} confirmed.`);
        } catch (err) {
          if (err instanceof ApiError && (err.code === 'routing_missing' || err.code === 'bom_missing')) {
            setConfirmMissingModal({ orderNo: targetOrderNo, message: err.message });
            if (isNew) navigate(`/orders/${encodeURIComponent(targetOrderNo)}/edit`, { replace: true });
            return;
          }
          throw err;
        }
      } else {
        showToast(`Order ${targetOrderNo} saved.`);
      }

      if (isNew) {
        navigate(`/orders/${encodeURIComponent(targetOrderNo)}/edit`, { replace: true });
      } else {
        await loadOrder();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save order.');
    } finally {
      setSaving(false);
    }
  };

  const handleConfirmPending = async () => {
    if (!confirmMissingModal) return;
    setSaving(true);
    setError('');
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(confirmMissingModal.orderNo)}/confirm`, {
        method: 'POST',
        body: JSON.stringify({ mark_pending_if_missing: true }),
      });
      setConfirmMissingModal(null);
      showToast('Order confirmed with missing items marked pending.');
      await loadOrder();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to confirm order.');
    } finally {
      setSaving(false);
    }
  };

  const handleRelease = async (opts: { release_ready_only?: boolean; confirm_material_short?: boolean } = {}) => {
    if (!orderNo) return;
    setError('');
    try {
      const res = await apiFetch<{ releasedLines: number[]; blockedLines: any[] }>(
        `/api/orders/${encodeURIComponent(orderNo)}/release`,
        { method: 'POST', body: JSON.stringify(opts) },
      );
      setReleaseModal(null);
      showToast(`Released ${res.releasedLines.length} line(s).`);
      await loadOrder();
    } catch (err) {
      if (err instanceof ApiError && (err.code === 'release_blocked' || err.code === 'material_short_confirm')) {
        const d = (err.details || {}) as { blockedLines?: any[]; readyLines?: number[]; materialShortLines?: number[] };
        setReleaseModal({
          message: err.message,
          blocked: d.blockedLines || [],
          readyLines: d.readyLines || [],
          matShort: d.materialShortLines || [],
        });
        return;
      }
      setError(err instanceof Error ? err.message : 'Unable to release order.');
    }
  };

  const handleResume = async () => {
    if (!orderNo) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/resume`, { method: 'POST' });
      showToast(`Order ${orderNo} resumed.`);
      await loadOrder();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to resume order.');
    }
  };

  const handleCancel = async () => {
    if (!orderNo) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/cancel`, { method: 'POST' });
      showToast(`Order ${orderNo} cancelled.`);
      await loadOrder();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to cancel order.');
    }
  };

  const handleCheckEarliest = async () => {
    setError('');
    try {
      const res = await apiFetch<{ earliest_finish: string | null; earliest_despatch: string | null; limiting_factor: string }>(
        `/api/orders/${encodeURIComponent(orderNo || 'new')}/check-earliest`,
        {
          method: 'POST',
          body: JSON.stringify({
            priority,
            lines: lines.map((l) => ({ item_id: l.item_id, qty: Number(l.qty), due_date: l.due_date })),
          }),
        },
      );
      setEarliest({ finish: res.earliest_finish, despatch: res.earliest_despatch, limiting: res.limiting_factor });
      showToast(res.earliest_finish ? `Earliest finish: ${formatIstShortDate(res.earliest_finish)}` : res.limiting_factor);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to check earliest date.');
    }
  };

  const handleCopyRouting = async (source: 'item_standard' | 'template' | 'blank') => {
    if (!orderNo || !startFromLine) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/lines/${startFromLine.id}/copy-routing`, {
        method: 'POST',
        body: JSON.stringify({ source, template_id: source === 'template' ? startFromTemplateId : null }),
      });
      const target = startFromLine;
      setStartFromLine(null);
      setRoutingLine(target);
      await loadOrder();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to copy routing.');
    }
  };

  const copyFirstDueDateToAll = () => {
    if (!lines.length) return;
    const first = lines[0].due_date;
    setLines((prev) => prev.map((l) => ({ ...l, due_date: first })));
  };

  if (loading) {
    return <div className="p-6 text-xs text-[var(--mu)]">Loading order form...</div>;
  }

  return (
    <div className="flex flex-col gap-3 max-w-6xl">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-3">
          <Link to="/orders/list" className="p-1.5 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)]">
            <ArrowLeft className="w-4 h-4" />
          </Link>
          <div>
            <h1 className="text-lg font-semibold m-0">
              {isNew ? 'New order' : <span className="font-num">{orderNo}</span>}
              {!isNew && <span className="ml-2 text-xs font-medium text-[var(--mu)]">{status}</span>}
            </h1>
            {holdInfo.chip && <p className="text-xs text-[var(--bad)] font-semibold m-0">{holdInfo.chip}</p>}
          </div>
        </div>
        {!isNew && (
          <div className="flex flex-wrap items-center gap-2 text-xs">
            <button
              type="button"
              onClick={() => setShowFlags(true)}
              className="h-8 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Flag className="w-3.5 h-3.5" /> Flags
            </button>
            {canHold && status !== 'On hold' && ['Draft', 'Confirmed', 'Released', 'In production'].includes(status) && (
              <button
                type="button"
                onClick={() => setHoldModal('create')}
                className="h-8 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <PauseCircle className="w-3.5 h-3.5" /> Put on hold
              </button>
            )}
            {canHold && status === 'On hold' && (
              <>
                <button
                  type="button"
                  onClick={() => setHoldModal('edit')}
                  className="h-8 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] cursor-pointer"
                >
                  Change hold date
                </button>
                <button
                  type="button"
                  onClick={handleResume}
                  className="h-8 px-2.5 border border-[var(--ok)] text-[var(--ok)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1.5 cursor-pointer font-semibold"
                >
                  <PlayCircle className="w-3.5 h-3.5" /> Resume
                </button>
              </>
            )}
            {canControl && ['Confirmed', 'On hold'].includes(status) && (
              <button
                type="button"
                onClick={() => handleRelease()}
                className="h-8 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1.5 cursor-pointer font-medium"
              >
                <Send className="w-3.5 h-3.5" /> Release
              </button>
            )}
            {canControl && ['Draft', 'Confirmed', 'On hold', 'Released'].includes(status) && (
              <button
                type="button"
                onClick={handleCancel}
                className="h-8 px-2.5 border border-[var(--bad)] text-[var(--bad)] rounded bg-[var(--sf)] hover:bg-[var(--bad-bg)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Ban className="w-3.5 h-3.5" /> Cancel
              </button>
            )}
          </div>
        )}
      </div>

      {error && (
        <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)] text-xs">
          {error}
        </div>
      )}

      {/* Order header fields */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded p-4 grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
        <label className="flex flex-col gap-1">
          <span className="font-medium">Customer</span>
          <select disabled={locked} value={customerId} onChange={(e) => setCustomerId(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            {customers.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Customer PO No</span>
          <input disabled={locked} maxLength={40} value={customerPoNo} onChange={(e) => setCustomerPoNo(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Order date</span>
          <input type="date" disabled={locked} value={orderDate} onChange={(e) => setOrderDate(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Division</span>
          <select disabled={locked} value={divisionId} onChange={(e) => setDivisionId(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            {divisions.map((d) => <option key={d.id} value={d.id}>{d.code} — {d.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Priority</span>
          <select disabled={locked} value={priority} onChange={(e) => setPriority(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            {['Urgent', 'High', 'Normal', 'Low'].map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <div className="flex flex-col gap-1">
          <span className="font-medium">Order type</span>
          <div className="flex items-center gap-3 h-8">
            {(['Regular', 'Custom'] as const).map((t) => (
              <label key={t} className="inline-flex items-center gap-1.5 cursor-pointer">
                <input type="radio" name="order_type" disabled={locked} checked={orderType === t} onChange={() => setOrderType(t)} />
                <span>{t}</span>
              </label>
            ))}
          </div>
        </div>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Advance received (INR)</span>
          <input type="number" min="0" step="0.01" disabled={locked} value={advanceInr} onChange={(e) => setAdvanceInr(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded tabular-nums" />
        </label>
        <div className="flex flex-col gap-1 justify-end">
          <button
            type="button"
            onClick={handleCheckEarliest}
            className="h-8 px-3 border border-[var(--ln)] rounded bg-[var(--sf-2)] hover:bg-[var(--muted-bg)] inline-flex items-center justify-center gap-1.5 cursor-pointer font-medium"
          >
            <CalendarSearch className="w-3.5 h-3.5" /> Check earliest date
          </button>
        </div>
        <label className="flex flex-col gap-1 md:col-span-4">
          <span className="font-medium">Remarks</span>
          <input maxLength={500} disabled={locked} value={remarks} onChange={(e) => setRemarks(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded" />
        </label>
        {earliest.limiting && (
          <div className="md:col-span-4 text-[11px] bg-[var(--sf-2)] border border-[var(--ln)] rounded px-3 py-2 flex flex-wrap gap-4">
            <span>Earliest finish: <strong className="tabular-nums">{earliest.finish ? formatIstShortDate(earliest.finish) : '—'}</strong></span>
            {earliest.despatch && <span>Earliest despatch: <strong className="tabular-nums">{formatIstShortDate(earliest.despatch)}</strong></span>}
            <span>Limiting factor: <strong>{earliest.limiting}</strong></span>
          </div>
        )}
      </div>

      {/* Order lines */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded overflow-hidden">
        <div className="px-4 py-2.5 border-b border-[var(--ln)] flex flex-wrap items-center justify-between gap-2 text-xs">
          <span className="font-semibold">Order lines ({lines.length})</span>
          <div className="flex items-center gap-2">
            {!locked && lines.length > 1 && (
              <button type="button" onClick={copyFirstDueDateToAll} className="px-2.5 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer">
                Copy due date to all lines
              </button>
            )}
            {!locked && (
              <button
                type="button"
                onClick={() =>
                  setLines((prev) => [
                    ...prev,
                    {
                      item_id: items[0]?.id || '',
                      qty: 1,
                      uom: items[0]?.uom || 'nos',
                      due_date: prev[0]?.due_date || toIstDateOnly(new Date(Date.now() + 7 * 86_400_000)),
                      unit_price_inr: '',
                      delivery_mode: 'Single',
                    },
                  ])
                }
                className="px-2.5 py-1 border border-[var(--ln)] rounded inline-flex items-center gap-1 hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Add line
              </button>
            )}
          </div>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-xs border-collapse">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left">
                <th className="px-2 py-2 w-10">#</th>
                <th className="px-2 py-2 font-semibold">Item</th>
                <th className="px-2 py-2 font-semibold w-24">Qty</th>
                <th className="px-2 py-2 font-semibold w-36">Due date</th>
                <th className="px-2 py-2 font-semibold w-28">Unit price (INR)</th>
                {!isNew && <th className="px-2 py-2 font-semibold">Routing & BOM</th>}
                {!isNew && <th className="px-2 py-2 font-semibold">Batches</th>}
                {!locked && <th className="px-2 py-2 w-10" />}
              </tr>
            </thead>
            <tbody>
              {lines.map((l, idx) => {
                const item = itemMap.get(l.item_id);
                const routeMissing = (l.routing_step_count ?? 0) === 0;
                const bomMissing = (l.bom_line_count ?? 0) === 0;
                return (
                  <tr key={l.id || idx} className="border-b border-[var(--ln)] last:border-b-0">
                    <td className="px-2 py-2 tabular-nums text-[var(--mu)]">{idx + 1}</td>
                    <td className="px-2 py-2">
                      <select
                        disabled={locked}
                        value={l.item_id}
                        onChange={(e) => {
                          const next = itemMap.get(e.target.value);
                          setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, item_id: e.target.value, uom: next?.uom || x.uom } : x)));
                        }}
                        className="w-full h-7 px-1.5 border border-[var(--ln)] rounded bg-[var(--sf)]"
                      >
                        {items.map((it) => (
                          <option key={it.id} value={it.id}>{it.code} — {it.name} ({it.uom})</option>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-2">
                      <input
                        type="number"
                        step="0.001"
                        min="0.001"
                        disabled={locked}
                        value={l.qty}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, qty: Number(e.target.value) } : x)))}
                        className="w-full h-7 px-1.5 border border-[var(--ln)] rounded tabular-nums"
                      />
                    </td>
                    <td className="px-2 py-2">
                      <input
                        type="date"
                        disabled={locked}
                        value={l.due_date}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, due_date: e.target.value } : x)))}
                        className="w-full h-7 px-1.5 border border-[var(--ln)] rounded"
                      />
                    </td>
                    <td className="px-2 py-2">
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        disabled={locked}
                        value={l.unit_price_inr}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, unit_price_inr: e.target.value } : x)))}
                        placeholder="0.00"
                        className="w-full h-7 px-1.5 border border-[var(--ln)] rounded tabular-nums"
                      />
                    </td>
                    {!isNew && l.id && (
                      <td className="px-2 py-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => {
                              if (routeMissing && canCustomRoute && orderType === 'Custom') {
                                setStartFromLine({ id: l.id!, label: `${item?.code || 'Line'} (L${idx + 1})` });
                              } else {
                                setRoutingLine({ id: l.id!, label: `${item?.code || 'Line'} (L${idx + 1})` });
                              }
                            }}
                            className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer ${
                              routeMissing ? 'border-[var(--bad)] text-[var(--bad)] bg-[var(--bad-bg)]' : 'border-[var(--ln)] bg-[var(--sf-2)]'
                            }`}
                          >
                            {routeMissing ? 'Routing missing' : `Routing (${l.routing_step_count})`}
                          </button>
                          <button
                            type="button"
                            onClick={() => setBomLine({ id: l.id!, label: `${item?.code || 'Line'} (L${idx + 1})` })}
                            className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer ${
                              bomMissing ? 'border-[var(--bad)] text-[var(--bad)] bg-[var(--bad-bg)]' : 'border-[var(--ln)] bg-[var(--sf-2)]'
                            }`}
                          >
                            {bomMissing ? 'BOM missing' : `BOM (${l.bom_line_count})`}
                          </button>
                        </div>
                      </td>
                    )}
                    {!isNew && l.id && (
                      <td className="px-2 py-2">
                        <button
                          type="button"
                          onClick={() => setBatchesLine({ id: l.id!, label: `${item?.code || 'Line'} (L${idx + 1})` })}
                          className="px-2 py-0.5 rounded border border-[var(--ln)] hover:bg-[var(--muted-bg)] text-[11px] cursor-pointer whitespace-nowrap"
                        >
                          {l.batches && l.batches.length > 0 ? `${l.batches.length} batch(es)` : 'Plan batches'}
                        </button>
                      </td>
                    )}
                    {!locked && (
                      <td className="px-2 py-2 text-center">
                        {lines.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                            className="p-1 text-[var(--bad)] hover:bg-[var(--bad-bg)] rounded cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        <div className="px-4 py-2.5 bg-[var(--sf-2)] border-t border-[var(--ln)] flex flex-wrap items-center justify-between gap-2 text-xs">
          <div>
            Order value: <strong className="tabular-nums">{formatPaiseToInr(totalPaise)}</strong>
          </div>
          {!locked && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={() => handleSave(false)}
                className="h-8 px-3 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] font-medium cursor-pointer disabled:opacity-50"
              >
                {saving ? 'Saving...' : isNew ? 'Save draft' : 'Save changes'}
              </button>
              {canConfirm && status === 'Draft' && (
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => handleSave(true)}
                  className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" /> Save and confirm
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Confirm with missing routing/BOM dialog (T46) */}
      <Drawer
        open={Boolean(confirmMissingModal)}
        title="Missing routing or BOM"
        widthClass="max-w-md"
        onClose={() => setConfirmMissingModal(null)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0">{confirmMissingModal?.message}</p>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setConfirmMissingModal(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button type="button" onClick={handleConfirmPending} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
              Confirm and mark pending
            </button>
          </div>
        </div>
      </Drawer>

      {/* Release blocked / partial dialog (T61) */}
      <Drawer
        open={Boolean(releaseModal)}
        title="Release order check"
        widthClass="max-w-md"
        onClose={() => setReleaseModal(null)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0 font-medium">{releaseModal?.message}</p>
          {releaseModal && releaseModal.blocked.length > 0 && (
            <ul className="m-0 pl-4 text-[var(--bad)] flex flex-col gap-1">
              {releaseModal.blocked.map((b) => (
                <li key={b.line_no}>{b.reason}</li>
              ))}
            </ul>
          )}
          <div className="flex flex-wrap justify-end gap-2 pt-2">
            <button type="button" onClick={() => setReleaseModal(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Close
            </button>
            {releaseModal && releaseModal.readyLines.length > 0 && (
              <button
                type="button"
                onClick={() => handleRelease({ release_ready_only: true, confirm_material_short: true })}
                className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer"
              >
                {releaseModal.blocked.length > 0 ? 'Release ready lines only' : 'Confirm release'}
              </button>
            )}
          </div>
        </div>
      </Drawer>

      {/* Custom routing "Start from" picker */}
      <Drawer
        open={Boolean(startFromLine)}
        title={`Start custom routing — ${startFromLine?.label || ''}`}
        widthClass="max-w-md"
        onClose={() => setStartFromLine(null)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <button
            type="button"
            onClick={() => handleCopyRouting('item_standard')}
            className="p-3 text-left border border-[var(--ln)] rounded hover:bg-[var(--sf-2)] cursor-pointer"
          >
            <div className="font-semibold">Copy from item standard routing</div>
            <div className="text-[var(--mu)]">Starts from the item's standard steps, links and crew.</div>
          </button>
          <div className="p-3 border border-[var(--ln)] rounded flex flex-col gap-2">
            <div className="font-semibold">Copy from routing template</div>
            <select
              value={startFromTemplateId}
              onChange={(e) => setStartFromTemplateId(e.target.value)}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            >
              <option value="">Choose template...</option>
              {templates.map((t) => (
                <option key={t.id} value={t.id}>{t.code} — {t.name}</option>
              ))}
            </select>
            <button
              type="button"
              disabled={!startFromTemplateId}
              onClick={() => handleCopyRouting('template')}
              className="self-end px-3 py-1 rounded border border-[var(--ln)] bg-[var(--sf-2)] hover:bg-[var(--muted-bg)] cursor-pointer disabled:opacity-50"
            >
              Use template
            </button>
          </div>
          <button
            type="button"
            onClick={() => handleCopyRouting('blank')}
            className="p-3 text-left border border-[var(--ln)] rounded hover:bg-[var(--sf-2)] cursor-pointer"
          >
            <div className="font-semibold">Start blank</div>
            <div className="text-[var(--mu)]">Add routing steps manually.</div>
          </button>
        </div>
      </Drawer>

      {orderNo && (
        <>
          <RoutingEditorDrawer
            open={Boolean(routingLine)}
            ownerType="OrderLine"
            ownerId={routingLine?.id || ''}
            title={`Routing — ${routingLine?.label || ''}`}
            onClose={() => setRoutingLine(null)}
            onSaved={loadOrder}
          />
          <BomEditorDrawer
            open={Boolean(bomLine)}
            ownerType="OrderLine"
            ownerId={bomLine?.id || ''}
            orderNo={orderNo}
            title={`Stage-wise BOM — ${bomLine?.label || ''}`}
            onClose={() => setBomLine(null)}
            onSaved={loadOrder}
          />
          <PlanBatchesModal
            open={Boolean(batchesLine)}
            orderNo={orderNo}
            lineId={batchesLine?.id || ''}
            itemLabel={batchesLine?.label || ''}
            onClose={() => setBatchesLine(null)}
            onSaved={loadOrder}
          />
          <FlagsDrawer open={showFlags} orderNo={orderNo} onClose={() => setShowFlags(false)} onChanged={loadOrder} />
          <HoldOrderModal
            open={Boolean(holdModal)}
            orderNo={orderNo}
            mode={holdModal || 'create'}
            initialReason={holdInfo.reason}
            initialNote={holdInfo.note}
            initialHoldUntil={holdInfo.until}
            onClose={() => setHoldModal(null)}
            onSaved={loadOrder}
          />
        </>
      )}
    </div>
  );
}
