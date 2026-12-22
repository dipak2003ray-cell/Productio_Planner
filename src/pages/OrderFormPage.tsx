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
interface Item {
  id: string;
  code: string;
  name: string;
  item_type: string;
  uom: string;
  division_id: string | null;
  min_batch_qty: number | null;
  has_routing?: boolean;
  has_bom?: boolean;
  routing_step_count?: number;
  routing_est_hours?: number;
  bom_line_count?: number;
}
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
  routing_owner_type?: 'Item' | 'OrderLine';
  routing_est_hours?: number;
  has_standard_routing?: boolean;
  bom_line_count?: number;
  bom_owner_type?: 'Item' | 'OrderLine';
  unstarted_op_count?: number;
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
  const [defaultKeepSlots, setDefaultKeepSlots] = useState(false);
  const [holdInfo, setHoldInfo] = useState<{ reason: string | null; note: string | null; until: string | null; chip: string | null }>({ reason: null, note: null, until: null, chip: null });
  const [earliest, setEarliest] = useState<{ finish: string | null; despatch: string | null; limiting: string | null }>({ finish: null, despatch: null, limiting: null });
  const [lines, setLines] = useState<OrderLineDraft[]>([]);
  const [dirty, setDirty] = useState(false);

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
  const [bomLine, setBomLine] = useState<{ id: string; itemId: string; label: string } | null>(null);
  const [startFromLine, setStartFromLine] = useState<{ id: string; label: string; hasStdRouting: boolean } | null>(null);
  const [startFromChoice, setStartFromChoice] = useState<'item_standard' | 'template' | 'blank'>('item_standard');
  const [startFromTemplateId, setStartFromTemplateId] = useState('');
  const [pendingTypeChange, setPendingTypeChange] = useState<'Regular' | 'Custom' | null>(null);
  const [replaceOpsConfirm, setReplaceOpsConfirm] = useState<{ id: string; label: string; count: number; isStartFrom?: boolean; hasStdRouting?: boolean } | null>(null);
  const [earliestDialog, setEarliestDialog] = useState<{ lineIdx: number | null; finish: string | null; despatch: string | null; limiting: string } | null>(null);
  const [resumeConfirmOpen, setResumeConfirmOpen] = useState(false);
  const [cancelDiscardOpen, setCancelDiscardOpen] = useState(false);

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
    setDefaultKeepSlots(Boolean(o.default_hold_keeps_slots));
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
        routing_owner_type: l.routing_owner_type,
        routing_est_hours: Number(l.routing_est_hours || 0),
        has_standard_routing: Boolean(l.has_standard_routing),
        bom_line_count: Number(l.bom_line_count || 0),
        bom_owner_type: l.bom_owner_type,
        unstarted_op_count: Number(l.unstarted_op_count || 0),
        route_pending: Boolean(l.route_pending),
        bom_pending: Boolean(l.bom_pending),
        plan_state: l.plan_state,
        batches: l.batches || [],
      })),
    );
    setDirty(false);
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
          const firstItem = fgSfg[0];
          setDivisionId(firstItem?.division_id || d.items?.[0]?.id || '');
          setLines([
            {
              item_id: firstItem?.id || '',
              qty: 1,
              uom: firstItem?.uom || 'nos',
              due_date: toIstDateOnly(new Date(Date.now() + 7 * 86_400_000)),
              unit_price_inr: '',
              delivery_mode: 'Single',
            },
          ]);
          setDirty(false);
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

  // Section 10.2 status-based editing rules
  const isDraft = status === 'Draft';
  const isLimitedEdit = ['Confirmed', 'Released', 'On hold'].includes(status);
  const fullLocked = !canEditOrder || (!isDraft && !isLimitedEdit);
  const coreFieldLocked = fullLocked || isLimitedEdit;

  const markDirty = () => setDirty(true);

  const buildPayload = () => {
    if (isLimitedEdit) {
      return {
        customer_po_no: customerPoNo.trim() || null,
        priority,
        advance_received_paise: Math.max(0, Math.round(Number(advanceInr || 0) * 100)),
        remarks: remarks.trim() || null,
        lines: lines.map((l) => ({
          id: l.id,
          item_id: l.item_id,
          qty: Number(l.qty),
          due_date: l.due_date,
          unit_price_paise: l.unit_price_inr.trim() !== '' ? Math.round(Number(l.unit_price_inr) * 100) : null,
          delivery_mode: l.delivery_mode || 'Single',
        })),
      };
    }
    return {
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
    };
  };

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

      setDirty(false);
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
        showToast(isDraft ? 'Draft saved.' : `Order ${targetOrderNo} saved.`);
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

  const handleConfirmResume = async () => {
    if (!orderNo) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/resume`, { method: 'POST' });
      showToast(`Order ${orderNo} resumed.`);
      setResumeConfirmOpen(false);
      await loadOrder();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to resume order.');
    }
  };

  const handleCancelOrder = async () => {
    if (!orderNo) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/cancel`, { method: 'POST' });
      showToast(`Order ${orderNo} cancelled.`);
      await loadOrder();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to cancel order.');
    }
  };

  const handleCheckEarliest = async (lineIdx: number | null) => {
    setError('');
    const targetLines = lineIdx !== null && lines[lineIdx]
      ? [{ item_id: lines[lineIdx].item_id, qty: Number(lines[lineIdx].qty), due_date: lines[lineIdx].due_date }]
      : lines.map((l) => ({ item_id: l.item_id, qty: Number(l.qty), due_date: l.due_date }));
    try {
      const res = await apiFetch<{ earliest_finish: string | null; earliest_despatch: string | null; limiting_factor: string }>(
        `/api/orders/${encodeURIComponent(orderNo || 'new')}/check-earliest`,
        {
          method: 'POST',
          body: JSON.stringify({ priority, lines: targetLines }),
        },
      );
      if (lineIdx === null) {
        setEarliest({ finish: res.earliest_finish, despatch: res.earliest_despatch, limiting: res.limiting_factor });
      }
      setEarliestDialog({
        lineIdx,
        finish: res.earliest_finish,
        despatch: res.earliest_despatch,
        limiting: res.limiting_factor,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to check earliest date.');
    }
  };

  const handleUseEarliestDate = () => {
    if (!earliestDialog?.despatch) {
      setEarliestDialog(null);
      return;
    }
    const nextDate = earliestDialog.despatch;
    if (earliestDialog.lineIdx !== null) {
      setLines((prev) => prev.map((l, i) => (i === earliestDialog.lineIdx ? { ...l, due_date: nextDate } : l)));
      markDirty();
    } else {
      setLines((prev) => prev.map((l) => ({ ...l, due_date: nextDate })));
      markDirty();
    }
    setEarliestDialog(null);
  };

  const openRoutingForLine = (l: OrderLineDraft, idx: number, item?: Item) => {
    if (!l.id) return;
    const label = `${item?.code || 'Line'} (L${idx + 1})`;
    const routeMissing = (l.routing_step_count ?? 0) === 0;
    const isStartFrom = routeMissing && canCustomRoute && orderType === 'Custom';
    const hasStd = Boolean(l.has_standard_routing || item?.has_routing);

    if (
      canCustomRoute &&
      orderType === 'Custom' &&
      ['Released', 'In production'].includes(status) &&
      (l.unstarted_op_count ?? 0) > 0
    ) {
      setReplaceOpsConfirm({ id: l.id, label, count: l.unstarted_op_count!, isStartFrom, hasStdRouting: hasStd });
      return;
    }

    if (isStartFrom) {
      setStartFromChoice(hasStd ? 'item_standard' : 'blank');
      setStartFromLine({ id: l.id, label, hasStdRouting: hasStd });
    } else {
      setRoutingLine({ id: l.id, label });
    }
  };

  const handleCopyRouting = async () => {
    if (!orderNo || !startFromLine) return;
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/lines/${startFromLine.id}/copy-routing`, {
        method: 'POST',
        body: JSON.stringify({
          source: startFromChoice,
          template_id: startFromChoice === 'template' ? startFromTemplateId : null,
        }),
      });
      const target = startFromLine;
      setStartFromLine(null);
      setRoutingLine({ id: target.id, label: target.label });
      await loadOrder();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to copy routing.');
    }
  };

  const requestOrderTypeChange = (nextType: 'Regular' | 'Custom') => {
    if (nextType === orderType) return;
    if (lines.length > 0 && !isNew) {
      setPendingTypeChange(nextType);
    } else {
      setOrderType(nextType);
      markDirty();
    }
  };

  const copyFirstDueDateToAll = () => {
    if (!lines.length) return;
    const first = lines[0].due_date;
    setLines((prev) => prev.map((l) => ({ ...l, due_date: first })));
    markDirty();
  };

  const handleBottomCancel = () => {
    if (dirty) setCancelDiscardOpen(true);
    else navigate('/orders/list');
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
            {isLimitedEdit && (
              <p className="text-[11px] text-[var(--mu)] m-0">
                Only Priority, Remarks, Customer PO, Advance received and line Due dates can be edited while {status}.
              </p>
            )}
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
                  onClick={() => setResumeConfirmOpen(true)}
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
                onClick={handleCancelOrder}
                className="h-8 px-2.5 border border-[var(--bad)] text-[var(--bad)] rounded bg-[var(--sf)] hover:bg-[var(--bad-bg)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Ban className="w-3.5 h-3.5" /> Cancel order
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
          <select disabled={coreFieldLocked} value={customerId} onChange={(e) => { setCustomerId(e.target.value); markDirty(); }} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] disabled:opacity-60">
            {customers.map((c) => <option key={c.id} value={c.id}>{c.code} — {c.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Customer PO No</span>
          <input disabled={fullLocked} maxLength={40} value={customerPoNo} onChange={(e) => { setCustomerPoNo(e.target.value); markDirty(); }} className="h-8 px-2 border border-[var(--ln)] rounded disabled:opacity-60" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Order date</span>
          <input type="date" disabled={coreFieldLocked} value={orderDate} onChange={(e) => { setOrderDate(e.target.value); markDirty(); }} className="h-8 px-2 border border-[var(--ln)] rounded disabled:opacity-60" />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Division</span>
          <select disabled={coreFieldLocked} value={divisionId} onChange={(e) => { setDivisionId(e.target.value); markDirty(); }} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] disabled:opacity-60">
            {divisions.map((d) => <option key={d.id} value={d.id}>{d.code} — {d.name}</option>)}
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Priority</span>
          <select disabled={fullLocked} value={priority} onChange={(e) => { setPriority(e.target.value); markDirty(); }} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] disabled:opacity-60">
            {['Urgent', 'High', 'Normal', 'Low'].map((p) => <option key={p} value={p}>{p}</option>)}
          </select>
        </label>
        <div className="flex flex-col gap-1">
          <span className="font-medium">Order type</span>
          <div className="flex items-center gap-3 h-8">
            {(['Regular', 'Custom'] as const).map((t) => (
              <label key={t} className="inline-flex items-center gap-1.5 cursor-pointer">
                <input type="radio" name="order_type" disabled={coreFieldLocked} checked={orderType === t} onChange={() => requestOrderTypeChange(t)} />
                <span>{t}</span>
              </label>
            ))}
          </div>
        </div>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Advance received (INR)</span>
          <input type="number" min="0" step="0.01" disabled={fullLocked} value={advanceInr} onChange={(e) => { setAdvanceInr(e.target.value); markDirty(); }} className="h-8 px-2 border border-[var(--ln)] rounded tabular-nums disabled:opacity-60" />
        </label>
        <div className="flex flex-col gap-1 justify-end">
          <button
            type="button"
            onClick={() => handleCheckEarliest(null)}
            className="h-8 px-3 border border-[var(--ln)] rounded bg-[var(--sf-2)] hover:bg-[var(--muted-bg)] inline-flex items-center justify-center gap-1.5 cursor-pointer font-medium"
          >
            <CalendarSearch className="w-3.5 h-3.5" /> Check earliest date
          </button>
        </div>
        <label className="flex flex-col gap-1 md:col-span-4">
          <span className="font-medium">Remarks</span>
          <input maxLength={500} disabled={fullLocked} value={remarks} onChange={(e) => { setRemarks(e.target.value); markDirty(); }} className="h-8 px-2 border border-[var(--ln)] rounded disabled:opacity-60" />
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
            {!fullLocked && lines.length > 1 && (
              <button type="button" onClick={copyFirstDueDateToAll} className="px-2.5 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer">
                Copy due date to all lines
              </button>
            )}
            {!coreFieldLocked && (
              <button
                type="button"
                onClick={() => {
                  const defaultItem = items[0];
                  setLines((prev) => [
                    ...prev,
                    {
                      item_id: defaultItem?.id || '',
                      qty: 1,
                      uom: defaultItem?.uom || 'nos',
                      due_date: prev[0]?.due_date || toIstDateOnly(new Date(Date.now() + 7 * 86_400_000)),
                      unit_price_inr: '',
                      delivery_mode: 'Single',
                    },
                  ]);
                  markDirty();
                }}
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
                <th className="px-2 py-2 font-semibold w-14">Unit</th>
                <th className="px-2 py-2 font-semibold w-24">Qty</th>
                <th className="px-2 py-2 font-semibold w-44">Due date</th>
                <th className="px-2 py-2 font-semibold w-28">Unit price (INR)</th>
                {!isNew && <th className="px-2 py-2 font-semibold">Routing & BOM</th>}
                {!isNew && <th className="px-2 py-2 font-semibold">Batches</th>}
                {!coreFieldLocked && <th className="px-2 py-2 w-10" />}
              </tr>
            </thead>
            <tbody>
              {lines.map((l, idx) => {
                const item = itemMap.get(l.item_id);
                const routeSteps = l.id ? (l.routing_step_count ?? 0) : (item?.routing_step_count ?? 0);
                const routeHours = l.id ? (l.routing_est_hours ?? 0) : (item?.routing_est_hours ?? 0);
                const bomCount = l.id ? (l.bom_line_count ?? 0) : (item?.bom_line_count ?? 0);
                const routeMissing = routeSteps === 0;
                const bomMissing = bomCount === 0;
                const routeLabel = routeMissing
                  ? 'Not defined'
                  : `${l.routing_owner_type === 'OrderLine' ? 'Custom' : 'Standard'} (${routeSteps} steps)`;
                const bomLabel = bomMissing
                  ? 'Not defined'
                  : `${l.bom_owner_type === 'OrderLine' ? 'Custom' : 'Standard'} (${bomCount})`;

                return (
                  <tr key={l.id || idx} className="border-b border-[var(--ln)] last:border-b-0 align-top">
                    <td className="px-2 py-2 tabular-nums text-[var(--mu)]">{idx + 1}</td>
                    <td className="px-2 py-2">
                      <select
                        disabled={coreFieldLocked}
                        value={l.item_id}
                        onChange={(e) => {
                          const next = itemMap.get(e.target.value);
                          setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, item_id: e.target.value, uom: next?.uom || x.uom } : x)));
                          if (isNew && idx === 0 && next?.division_id) {
                            setDivisionId(next.division_id);
                          }
                          markDirty();
                        }}
                        className="w-full h-7 px-1.5 border border-[var(--ln)] rounded bg-[var(--sf)] disabled:opacity-60"
                      >
                        {items.map((it) => (
                          <option key={it.id} value={it.id}>{it.code} — {it.name}</option>
                        ))}
                      </select>
                      <div className="mt-1 text-[11px] flex flex-wrap gap-2">
                        {routeMissing ? (
                          <span className="text-[var(--bad)] font-medium">No routing</span>
                        ) : (
                          <span className="text-[var(--mu)]">
                            Routing: {routeSteps} steps, about {Number(routeHours).toFixed(1)} h machine time;
                          </span>
                        )}
                        {bomMissing ? (
                          <span className="text-[var(--bad)] font-medium">No BOM</span>
                        ) : (
                          <span className="text-[var(--mu)]">BOM: {bomCount} materials</span>
                        )}
                      </div>
                    </td>
                    <td className="px-2 py-2 text-[var(--mu)] whitespace-nowrap">{item?.uom || l.uom || '—'}</td>
                    <td className="px-2 py-2">
                      <input
                        type="number"
                        step="0.001"
                        min="0.001"
                        disabled={coreFieldLocked}
                        value={l.qty}
                        onChange={(e) => {
                          setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, qty: Number(e.target.value) } : x)));
                          markDirty();
                        }}
                        className="w-full h-7 px-1.5 border border-[var(--ln)] rounded tabular-nums disabled:opacity-60"
                      />
                    </td>
                    <td className="px-2 py-2">
                      <div className="flex items-center gap-1">
                        <input
                          type="date"
                          disabled={fullLocked}
                          value={l.due_date}
                          onChange={(e) => {
                            setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, due_date: e.target.value } : x)));
                            markDirty();
                          }}
                          className="w-full h-7 px-1.5 border border-[var(--ln)] rounded disabled:opacity-60"
                        />
                        <button
                          type="button"
                          onClick={() => handleCheckEarliest(idx)}
                          title="Check earliest date for this line"
                          className="p-1 h-7 w-7 shrink-0 border border-[var(--ln)] rounded bg-[var(--sf-2)] hover:bg-[var(--muted-bg)] flex items-center justify-center cursor-pointer"
                        >
                          <CalendarSearch className="w-3.5 h-3.5" />
                        </button>
                      </div>
                    </td>
                    <td className="px-2 py-2">
                      <input
                        type="number"
                        step="0.01"
                        min="0"
                        disabled={coreFieldLocked}
                        value={l.unit_price_inr}
                        onChange={(e) => {
                          setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, unit_price_inr: e.target.value } : x)));
                          markDirty();
                        }}
                        placeholder="0.00"
                        className="w-full h-7 px-1.5 border border-[var(--ln)] rounded tabular-nums disabled:opacity-60"
                      />
                    </td>
                    {!isNew && l.id && (
                      <td className="px-2 py-2">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => openRoutingForLine(l, idx, item)}
                            className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer whitespace-nowrap ${
                              routeMissing ? 'border-[var(--bad)] text-[var(--bad)] bg-[var(--bad-bg)]' : 'border-[var(--ln)] bg-[var(--sf-2)]'
                            }`}
                          >
                            {routeLabel}
                          </button>
                          <button
                            type="button"
                            onClick={() => setBomLine({ id: l.id!, itemId: l.item_id, label: `${item?.code || 'Line'} (L${idx + 1})` })}
                            className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer whitespace-nowrap ${
                              bomMissing ? 'border-[var(--bad)] text-[var(--bad)] bg-[var(--bad-bg)]' : 'border-[var(--ln)] bg-[var(--sf-2)]'
                            }`}
                          >
                            {bomLabel}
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
                    {!coreFieldLocked && (
                      <td className="px-2 py-2 text-center">
                        {lines.length > 1 && (
                          <button
                            type="button"
                            onClick={() => {
                              setLines((prev) => prev.filter((_, i) => i !== idx));
                              markDirty();
                            }}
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
          {!fullLocked && (
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={handleBottomCancel}
                className="h-8 px-3 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => handleSave(false)}
                className="h-8 px-3 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] font-medium cursor-pointer disabled:opacity-50"
              >
                {saving ? 'Saving...' : isDraft ? 'Save draft' : 'Save changes'}
              </button>
              {canConfirm && isDraft && (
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

      {/* Earliest date dialog (Section 10.2) */}
      <Drawer
        open={Boolean(earliestDialog)}
        title="Check earliest date"
        widthClass="max-w-md"
        onClose={() => setEarliestDialog(null)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0">
            Earliest finish: <strong className="tabular-nums">{earliestDialog?.finish ? formatIstShortDate(earliestDialog.finish) : '—'}</strong>.{' '}
            Earliest despatch: <strong className="tabular-nums">{earliestDialog?.despatch ? formatIstShortDate(earliestDialog.despatch) : '—'}</strong>.{' '}
            Limiting factor: <strong>{earliestDialog?.limiting || '—'}</strong>.
          </p>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setEarliestDialog(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Close
            </button>
            {!fullLocked && earliestDialog?.despatch && (
              <button type="button" onClick={handleUseEarliestDate} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
                Use this date
              </button>
            )}
          </div>
        </div>
      </Drawer>

      {/* Change Regular/Custom order type confirm (Section 22.1) */}
      <Drawer
        open={Boolean(pendingTypeChange)}
        title="Change order type"
        widthClass="max-w-sm"
        onClose={() => setPendingTypeChange(null)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0">Changing the order type removes the custom routing and BOM of every line.</p>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setPendingTypeChange(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                if (pendingTypeChange) {
                  setOrderType(pendingTypeChange);
                  markDirty();
                }
                setPendingTypeChange(null);
              }}
              className="px-3 py-1.5 rounded bg-[var(--bad)] text-white font-semibold cursor-pointer"
            >
              Change
            </button>
          </div>
        </div>
      </Drawer>

      {/* Post-Release custom routing replace confirm (Section 22.1) */}
      <Drawer
        open={Boolean(replaceOpsConfirm)}
        title="Replace unstarted operations"
        widthClass="max-w-sm"
        onClose={() => setReplaceOpsConfirm(null)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0">{replaceOpsConfirm?.count} unstarted operations will be replaced. Started operations stay.</p>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setReplaceOpsConfirm(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button
              type="button"
              onClick={() => {
                const target = replaceOpsConfirm;
                setReplaceOpsConfirm(null);
                if (!target) return;
                if (target.isStartFrom) {
                  setStartFromChoice(target.hasStdRouting ? 'item_standard' : 'blank');
                  setStartFromLine({ id: target.id, label: target.label, hasStdRouting: Boolean(target.hasStdRouting) });
                } else {
                  setRoutingLine({ id: target.id, label: target.label });
                }
              }}
              className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer"
            >
              Continue
            </button>
          </div>
        </div>
      </Drawer>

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

      {/* Custom routing "Start from" picker (Section 22.1) */}
      <Drawer
        open={Boolean(startFromLine)}
        title={`Start custom routing — ${startFromLine?.label || ''}`}
        widthClass="max-w-md"
        onClose={() => setStartFromLine(null)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <label className={`p-3 border border-[var(--ln)] rounded flex items-start gap-2 ${!startFromLine?.hasStdRouting ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer hover:bg-[var(--sf-2)]'}`}>
            <input
              type="radio"
              name="start_from"
              disabled={!startFromLine?.hasStdRouting}
              checked={startFromChoice === 'item_standard'}
              onChange={() => setStartFromChoice('item_standard')}
            />
            <div>
              <div className="font-semibold">Item standard</div>
              <div className="text-[var(--mu)]">
                {startFromLine?.hasStdRouting ? "Starts from the item's standard steps, links and crew." : 'No standard routing defined for this item.'}
              </div>
            </div>
          </label>

          <label className="p-3 border border-[var(--ln)] rounded flex flex-col gap-2 cursor-pointer hover:bg-[var(--sf-2)]">
            <div className="flex items-start gap-2">
              <input
                type="radio"
                name="start_from"
                checked={startFromChoice === 'template'}
                onChange={() => setStartFromChoice('template')}
              />
              <div>
                <div className="font-semibold">Routing template</div>
                <div className="text-[var(--mu)]">Copy steps, links and crew from a saved template.</div>
              </div>
            </div>
            {startFromChoice === 'template' && (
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
            )}
          </label>

          <label className="p-3 border border-[var(--ln)] rounded flex items-start gap-2 cursor-pointer hover:bg-[var(--sf-2)]">
            <input
              type="radio"
              name="start_from"
              checked={startFromChoice === 'blank'}
              onChange={() => setStartFromChoice('blank')}
            />
            <div>
              <div className="font-semibold">Blank</div>
              <div className="text-[var(--mu)]">Add routing steps manually.</div>
            </div>
          </label>

          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setStartFromLine(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button
              type="button"
              disabled={startFromChoice === 'template' && !startFromTemplateId}
              onClick={handleCopyRouting}
              className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer disabled:opacity-50"
            >
              Start
            </button>
          </div>
        </div>
      </Drawer>

      {/* Resume confirm dialog */}
      <Drawer
        open={resumeConfirmOpen}
        title="Resume order"
        widthClass="max-w-sm"
        onClose={() => setResumeConfirmOpen(false)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0">Resume order <strong className="font-num">{orderNo}</strong>?</p>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setResumeConfirmOpen(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button type="button" onClick={handleConfirmResume} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
              Resume
            </button>
          </div>
        </div>
      </Drawer>

      {/* Discard unsaved changes confirm dialog */}
      <Drawer
        open={cancelDiscardOpen}
        title="Discard changes"
        widthClass="max-w-sm"
        onClose={() => setCancelDiscardOpen(false)}
      >
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0">You have unsaved changes. Leave without saving?</p>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setCancelDiscardOpen(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Stay
            </button>
            <button type="button" onClick={() => navigate('/orders/list')} className="px-3 py-1.5 rounded bg-[var(--bad)] text-white font-semibold cursor-pointer">
              Discard
            </button>
          </div>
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
            itemId={bomLine?.itemId}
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
          <FlagsDrawer
            open={showFlags}
            orderNo={orderNo}
            onClose={() => setShowFlags(false)}
            onChanged={loadOrder}
            onOpenRouting={(lineId, label) => setRoutingLine({ id: lineId, label })}
            onOpenBom={(lineId, label) => {
              const found = lines.find((x) => x.id === lineId);
              setBomLine({ id: lineId, itemId: found?.item_id || '', label });
            }}
          />
          <HoldOrderModal
            open={Boolean(holdModal)}
            orderNo={orderNo}
            mode={holdModal || 'create'}
            initialReason={holdInfo.reason}
            initialNote={holdInfo.note}
            initialHoldUntil={holdInfo.until}
            defaultKeepSlots={defaultKeepSlots}
            onClose={() => setHoldModal(null)}
            onSaved={loadOrder}
          />
        </>
      )}
    </div>
  );
}

