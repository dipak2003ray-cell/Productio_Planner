import { useEffect, useState } from 'react';
import { Plus, Trash2, Upload, Download, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Drawer } from './Drawer';
import { apiFetch, downloadWithAuth, formatIstDateTime } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import {
  formatIstShortDate,
  generateBatches,
  validateBatches,
  type BatchDraft,
  type DeliveryMode,
} from '../shared/orders';

interface ItemLite {
  id: string;
  code: string;
  name: string;
  item_type: string;
  uom: string;
}

interface BomRowDraft {
  step_code: string;
  material_item_id: string;
  qty_per_unit: number;
  scrap_pct: number;
  supply: 'Stock' | 'Earlier step';
  from_step_code: string;
  issue_timing: 'At step start' | 'In daily lots';
}

export function BomEditorDrawer({
  open,
  ownerType,
  ownerId,
  orderNo,
  title,
  onClose,
  onSaved,
}: {
  open: boolean;
  ownerType: 'Item' | 'OrderLine';
  ownerId: string;
  orderNo?: string;
  title: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { canEdit, showToast } = useAuth();
  const editable = canEdit(ownerType === 'OrderLine' ? 'custom_routing_bom' : 'masters_commercial');

  const [lines, setLines] = useState<BomRowDraft[]>([]);
  const [steps, setSteps] = useState<{ step_code: string; name: string }[]>([]);
  const [materials, setMaterials] = useState<ItemLite[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  const load = () => {
    if (!ownerId) return;
    setLoading(true);
    setError('');
    Promise.all([
      apiFetch<{ items: (BomRowDraft & { id: string })[] }>(`/api/masters/boms/${ownerType}/${ownerId}`),
      apiFetch<{ steps: { step_code: string; name: string }[] }>(`/api/masters/routings/${ownerType}/${ownerId}`),
      apiFetch<{ items: ItemLite[] }>('/api/masters/items'),
    ])
      .then(([b, r, it]) => {
        setLines(
          (b.items || []).map((x) => ({
            step_code: x.step_code,
            material_item_id: x.material_item_id,
            qty_per_unit: Number(x.qty_per_unit),
            scrap_pct: Number(x.scrap_pct || 0),
            supply: x.supply === 'Earlier step' ? 'Earlier step' : 'Stock',
            from_step_code: x.from_step_code || '',
            issue_timing: x.issue_timing === 'In daily lots' ? 'In daily lots' : 'At step start',
          })),
        );
        setSteps(r.steps || []);
        setMaterials((it.items || []).filter((m) => m.item_type === 'RM' || m.item_type === 'SFG'));
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load BOM.'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (open) load();
  }, [open, ownerType, ownerId]);

  const addLine = () => {
    setLines((prev) => [
      ...prev,
      {
        step_code: steps[0]?.step_code || '',
        material_item_id: materials[0]?.id || '',
        qty_per_unit: 1,
        scrap_pct: 0,
        supply: 'Stock',
        from_step_code: '',
        issue_timing: 'At step start',
      },
    ]);
  };

  const handleCopyFromItem = async () => {
    if (!orderNo) return;
    setError('');
    try {
      const res = await apiFetch<{ linesCopied: number; skippedSteps: string[] }>(
        `/api/orders/${encodeURIComponent(orderNo)}/lines/${ownerId}/copy-bom`,
        { method: 'POST' },
      );
      showToast(
        res.skippedSteps.length > 0
          ? `Copied ${res.linesCopied} BOM lines. Skipped steps not on custom routing: ${res.skippedSteps.join(', ')}.`
          : `Copied ${res.linesCopied} BOM lines from item standard.`,
      );
      load();
      onSaved();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to copy item BOM.');
    }
  };

  const handleSave = async () => {
    setSaving(true);
    setError('');
    try {
      await apiFetch(`/api/masters/boms/${ownerType}/${ownerId}`, {
        method: 'PUT',
        body: JSON.stringify({
          lines: lines.map((l) => ({
            ...l,
            qty_per_unit: Number(l.qty_per_unit),
            scrap_pct: Number(l.scrap_pct || 0),
            from_step_code: l.supply === 'Earlier step' ? l.from_step_code || null : null,
          })),
        }),
      });
      showToast('Stage-wise BOM saved.');
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save BOM.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      title={title}
      widthClass="max-w-3xl"
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-[var(--ln)] rounded text-xs cursor-pointer">
            Close
          </button>
          {editable && (
            <button
              type="button"
              disabled={saving}
              onClick={handleSave}
              className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer disabled:opacity-60"
            >
              {saving ? 'Saving...' : 'Save BOM'}
            </button>
          )}
        </>
      }
    >
      {loading ? (
        <div className="text-xs text-[var(--mu)]">Loading stage-wise BOM...</div>
      ) : (
        <div className="flex flex-col gap-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="text-[var(--mu)]">
              {steps.length === 0
                ? 'Define the routing first before attaching BOM materials to steps.'
                : `${steps.length} routing step(s) available for material consumption.`}
            </div>
            {editable && (
              <div className="flex items-center gap-2 shrink-0">
                {ownerType === 'OrderLine' && orderNo && (
                  <button
                    type="button"
                    onClick={handleCopyFromItem}
                    className="px-2.5 py-1.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                  >
                    Add from item BOM
                  </button>
                )}
                <button
                  type="button"
                  disabled={steps.length === 0 || materials.length === 0}
                  onClick={addLine}
                  className="px-2.5 py-1.5 border border-[var(--ln)] rounded inline-flex items-center gap-1 hover:bg-[var(--muted-bg)] cursor-pointer disabled:opacity-50"
                >
                  <Plus className="w-3.5 h-3.5" />
                  Add line
                </button>
              </div>
            )}
          </div>

          {error && (
            <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]">
              {error}
            </div>
          )}

          <div className="overflow-x-auto border border-[var(--ln)] rounded">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left">
                  <th className="px-2 py-2 font-semibold">Step</th>
                  <th className="px-2 py-2 font-semibold">Material</th>
                  <th className="px-2 py-2 font-semibold w-24">Qty / unit</th>
                  <th className="px-2 py-2 font-semibold w-20">Scrap %</th>
                  <th className="px-2 py-2 font-semibold w-28">Supply</th>
                  <th className="px-2 py-2 font-semibold w-24">From step</th>
                  <th className="px-2 py-2 font-semibold w-28">Issue</th>
                  {editable && <th className="px-2 py-2 w-8" />}
                </tr>
              </thead>
              <tbody>
                {lines.length === 0 && (
                  <tr>
                    <td colSpan={editable ? 8 : 7} className="px-3 py-6 text-center text-[var(--mu)]">
                      No BOM lines defined yet.
                    </td>
                  </tr>
                )}
                {lines.map((l, idx) => (
                  <tr key={idx} className="border-b border-[var(--ln)] last:border-b-0">
                    <td className="px-2 py-1.5">
                      <select
                        disabled={!editable}
                        value={l.step_code}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, step_code: e.target.value } : x)))}
                        className="w-full h-7 px-1 border border-[var(--ln)] rounded bg-[var(--sf)]"
                      >
                        <option value="">Select</option>
                        {steps.map((s) => (
                          <option key={s.step_code} value={s.step_code}>{s.step_code}</option>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-1.5">
                      <select
                        disabled={!editable}
                        value={l.material_item_id}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, material_item_id: e.target.value } : x)))}
                        className="w-full h-7 px-1 border border-[var(--ln)] rounded bg-[var(--sf)]"
                      >
                        <option value="">Select</option>
                        {materials.map((m) => (
                          <option key={m.id} value={m.id}>{m.code} — {m.name} ({m.uom})</option>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-1.5">
                      <input
                        type="number"
                        step="0.0001"
                        min="0.0001"
                        disabled={!editable}
                        value={l.qty_per_unit}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, qty_per_unit: Number(e.target.value) } : x)))}
                        className="w-full h-7 px-1.5 border border-[var(--ln)] rounded tabular-nums"
                      />
                    </td>
                    <td className="px-2 py-1.5">
                      <input
                        type="number"
                        step="0.1"
                        min="0"
                        disabled={!editable}
                        value={l.scrap_pct}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, scrap_pct: Number(e.target.value) } : x)))}
                        className="w-full h-7 px-1.5 border border-[var(--ln)] rounded tabular-nums"
                      />
                    </td>
                    <td className="px-2 py-1.5">
                      <select
                        disabled={!editable}
                        value={l.supply}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, supply: e.target.value === 'Earlier step' ? 'Earlier step' : 'Stock' } : x)))}
                        className="w-full h-7 px-1 border border-[var(--ln)] rounded bg-[var(--sf)]"
                      >
                        <option value="Stock">Stock</option>
                        <option value="Earlier step">Earlier step</option>
                      </select>
                    </td>
                    <td className="px-2 py-1.5">
                      <select
                        disabled={!editable || l.supply !== 'Earlier step'}
                        value={l.from_step_code}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, from_step_code: e.target.value } : x)))}
                        className="w-full h-7 px-1 border border-[var(--ln)] rounded bg-[var(--sf)] disabled:opacity-40"
                      >
                        <option value="">—</option>
                        {steps.map((s) => (
                          <option key={s.step_code} value={s.step_code}>{s.step_code}</option>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-1.5">
                      <select
                        disabled={!editable}
                        value={l.issue_timing}
                        onChange={(e) => setLines((prev) => prev.map((x, i) => (i === idx ? { ...x, issue_timing: e.target.value === 'In daily lots' ? 'In daily lots' : 'At step start' } : x)))}
                        className="w-full h-7 px-1 border border-[var(--ln)] rounded bg-[var(--sf)]"
                      >
                        <option value="At step start">At step start</option>
                        <option value="In daily lots">In daily lots</option>
                      </select>
                    </td>
                    {editable && (
                      <td className="px-1 py-1.5 text-center">
                        <button
                          type="button"
                          onClick={() => setLines((prev) => prev.filter((_, i) => i !== idx))}
                          className="p-1 text-[var(--bad)] hover:bg-[var(--bad-bg)] rounded cursor-pointer"
                          title="Remove line"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </Drawer>
  );
}

// ============================================================
// Plan Batches Modal (Section 25.3 / R15 / T35)
// ============================================================
export function PlanBatchesModal({
  open,
  orderNo,
  lineId,
  itemLabel,
  onClose,
  onSaved,
}: {
  open: boolean;
  orderNo: string;
  lineId: string;
  itemLabel: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { canEdit, showToast } = useAuth();
  const editable = canEdit('plan_batches');

  const [mode, setMode] = useState<DeliveryMode>('Single');
  const [lineQty, setLineQty] = useState(0);
  const [uom, setUom] = useState('nos');
  const [lineDueDate, setLineDueDate] = useState('');
  const [minBatchQty, setMinBatchQty] = useState<number | null>(null);
  const [orderStatus, setOrderStatus] = useState('Draft');
  const [batchSize, setBatchSize] = useState('');
  const [batchCount, setBatchCount] = useState('2');
  const [daysBetween, setDaysBetween] = useState('7');
  const [mergeSmallLast, setMergeSmallLast] = useState(true);
  const [batches, setBatches] = useState<BatchDraft[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (!open || !lineId) return;
    setLoading(true);
    setError('');
    apiFetch<{
      line_qty: number;
      uom: string;
      line_due_date: string;
      delivery_mode: DeliveryMode;
      batch_size: number | null;
      batch_count: number | null;
      min_batch_qty: number | null;
      order_status: string;
      batches: BatchDraft[];
    }>(`/api/orders/${encodeURIComponent(orderNo)}/lines/${lineId}/batches`)
      .then((res) => {
        setLineQty(res.line_qty);
        setUom(res.uom);
        setLineDueDate(res.line_due_date);
        setMode(res.delivery_mode || 'Single');
        setBatchSize(res.batch_size ? String(res.batch_size) : '');
        setBatchCount(res.batch_count ? String(res.batch_count) : '2');
        setMinBatchQty(res.min_batch_qty);
        setOrderStatus(res.order_status);
        setBatches(res.batches.map((b, i) => ({ batch_no: i + 1, qty: b.qty, due_date: b.due_date })));
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load batches.'))
      .finally(() => setLoading(false));
  }, [open, orderNo, lineId]);

  const liveErrors = validateBatches(batches, lineQty, minBatchQty);
  const locked = !['Draft', 'Confirmed'].includes(orderStatus) || !editable;

  const handleGenerate = () => {
    const generated = generateBatches({
      lineQty,
      uom,
      lineDueDate,
      mode,
      batchSize: Number(batchSize) || null,
      batchCount: Number(batchCount) || null,
      daysBetween: Number(daysBetween) || 0,
      minBatchQty,
      mergeSmallLast,
    });
    setBatches(generated);
  };

  const handleSave = async () => {
    if (liveErrors.length > 0) {
      setError(liveErrors[0]);
      return;
    }
    setSaving(true);
    setError('');
    try {
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/lines/${lineId}/batches`, {
        method: 'PUT',
        body: JSON.stringify({
          delivery_mode: mode,
          batch_size: mode === 'Fixed batch size' ? Number(batchSize) || null : null,
          batch_count: mode === 'Number of batches' ? Number(batchCount) || null : null,
          batches,
        }),
      });
      showToast('Batch plan saved.');
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save batches.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      title={`Plan batches — ${itemLabel}`}
      widthClass="max-w-xl"
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-[var(--ln)] rounded text-xs cursor-pointer">
            Close
          </button>
          {!locked && (
            <button
              type="button"
              disabled={saving || liveErrors.length > 0}
              onClick={handleSave}
              className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer disabled:opacity-50"
            >
              {saving ? 'Saving...' : 'Save batches'}
            </button>
          )}
        </>
      }
    >
      {loading ? (
        <div className="text-xs text-[var(--mu)]">Loading batches...</div>
      ) : (
        <div className="flex flex-col gap-3 text-xs">
          <div className="p-2.5 bg-[var(--sf-2)] border border-[var(--ln)] rounded flex flex-wrap items-center justify-between gap-2">
            <div>
              Line quantity: <strong className="tabular-nums">{lineQty} {uom}</strong>
            </div>
            <div>
              Due: <strong className="tabular-nums">{lineDueDate ? formatIstShortDate(lineDueDate) : '—'}</strong>
            </div>
            <div>
              Min batch: <strong className="tabular-nums">{minBatchQty ?? 'None'}</strong>
            </div>
          </div>

          {locked && (
            <div className="p-2 bg-[var(--warn-bg)] text-[var(--warn)] rounded border border-[var(--ln)]">
              {!editable
                ? 'Only Admin or Planner can edit batch plans.'
                : 'Batches can only be changed while the order is Draft or Confirmed.'}
            </div>
          )}

          <div className="grid grid-cols-2 gap-2">
            {(['Single', 'Fixed batch size', 'Number of batches', 'Custom schedule'] as DeliveryMode[]).map((m) => (
              <label key={m} className="flex items-center gap-2 p-2 border border-[var(--ln)] rounded cursor-pointer">
                <input
                  type="radio"
                  name="delivery_mode"
                  disabled={locked}
                  checked={mode === m}
                  onChange={() => setMode(m)}
                />
                <span>{m}</span>
              </label>
            ))}
          </div>

          {!locked && mode !== 'Custom schedule' && (
            <div className="flex flex-wrap items-end gap-2 p-2.5 bg-[var(--sf-2)] border border-[var(--ln)] rounded">
              {mode === 'Fixed batch size' && (
                <label className="flex flex-col gap-1">
                  <span className="text-[var(--mu)]">Batch size</span>
                  <input
                    type="number"
                    min="1"
                    value={batchSize}
                    onChange={(e) => setBatchSize(e.target.value)}
                    className="w-24 h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] tabular-nums"
                  />
                </label>
              )}
              {mode === 'Number of batches' && (
                <label className="flex flex-col gap-1">
                  <span className="text-[var(--mu)]">Batch count</span>
                  <input
                    type="number"
                    min="1"
                    max="100"
                    value={batchCount}
                    onChange={(e) => setBatchCount(e.target.value)}
                    className="w-24 h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] tabular-nums"
                  />
                </label>
              )}
              {mode !== 'Single' && (
                <>
                  <label className="flex flex-col gap-1">
                    <span className="text-[var(--mu)]">Days between</span>
                    <input
                      type="number"
                      min="0"
                      value={daysBetween}
                      onChange={(e) => setDaysBetween(e.target.value)}
                      className="w-20 h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] tabular-nums"
                    />
                  </label>
                  <label className="inline-flex items-center gap-1.5 h-7">
                    <input
                      type="checkbox"
                      checked={mergeSmallLast}
                      onChange={(e) => setMergeSmallLast(e.target.checked)}
                    />
                    <span>Merge small last</span>
                  </label>
                </>
              )}
              <button
                type="button"
                onClick={handleGenerate}
                className="ml-auto px-2.5 h-7 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] font-medium cursor-pointer"
              >
                Generate batches
              </button>
            </div>
          )}

          <div className="border border-[var(--ln)] rounded overflow-hidden">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left">
                  <th className="px-2 py-2 w-16 font-semibold">Batch</th>
                  <th className="px-2 py-2 font-semibold">Quantity ({uom})</th>
                  <th className="px-2 py-2 font-semibold">Due date</th>
                  {!locked && <th className="px-2 py-2 w-8" />}
                </tr>
              </thead>
              <tbody>
                {batches.map((b, idx) => (
                  <tr key={idx} className="border-b border-[var(--ln)] last:border-b-0">
                    <td className="px-2 py-1.5 font-num font-semibold">B{idx + 1}</td>
                    <td className="px-2 py-1.5">
                      <input
                        type="number"
                        step="0.001"
                        disabled={locked}
                        value={b.qty}
                        onChange={(e) => {
                          setMode('Custom schedule');
                          setBatches((prev) => prev.map((x, i) => (i === idx ? { ...x, qty: Number(e.target.value) } : x)));
                        }}
                        className="w-28 h-7 px-2 border border-[var(--ln)] rounded tabular-nums"
                      />
                    </td>
                    <td className="px-2 py-1.5">
                      <input
                        type="date"
                        disabled={locked}
                        value={b.due_date}
                        onChange={(e) => {
                          setMode('Custom schedule');
                          setBatches((prev) => prev.map((x, i) => (i === idx ? { ...x, due_date: e.target.value } : x)));
                        }}
                        className="h-7 px-2 border border-[var(--ln)] rounded"
                      />
                    </td>
                    {!locked && (
                      <td className="px-1 py-1.5 text-center">
                        {batches.length > 1 && (
                          <button
                            type="button"
                            onClick={() => setBatches((prev) => prev.filter((_, i) => i !== idx).map((x, i) => ({ ...x, batch_no: i + 1 })))}
                            className="p-1 text-[var(--bad)] hover:bg-[var(--bad-bg)] rounded cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {!locked && (
            <button
              type="button"
              onClick={() => {
                setMode('Custom schedule');
                setBatches((prev) => [...prev, { batch_no: prev.length + 1, qty: 0, due_date: prev[prev.length - 1]?.due_date || lineDueDate }]);
              }}
              className="self-start px-2.5 py-1 border border-[var(--ln)] rounded inline-flex items-center gap-1 hover:bg-[var(--muted-bg)] cursor-pointer"
            >
              <Plus className="w-3.5 h-3.5" /> Add batch row
            </button>
          )}

          {(error || liveErrors.length > 0) && (
            <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)] flex flex-col gap-1">
              {(error ? [error] : liveErrors).map((m, i) => (
                <div key={i}>{m}</div>
              ))}
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}

// ============================================================
// Hold / Update Hold Modal (Section 30.4.4 / T49 / T52)
// ============================================================
export function HoldOrderModal({
  open,
  orderNo,
  mode,
  initialReason,
  initialNote,
  initialHoldUntil,
  onClose,
  onSaved,
}: {
  open: boolean;
  orderNo: string;
  mode: 'create' | 'edit';
  initialReason?: string | null;
  initialNote?: string | null;
  initialHoldUntil?: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { showToast } = useAuth();
  const [reason, setReason] = useState(initialReason || 'customer_request');
  const [note, setNote] = useState(initialNote || '');
  const [holdUntil, setHoldUntil] = useState(initialHoldUntil ? initialHoldUntil.slice(0, 16) : '');
  const [keepSlots, setKeepSlots] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setReason(initialReason || 'customer_request');
      setNote(initialNote || '');
      setHoldUntil(initialHoldUntil ? initialHoldUntil.slice(0, 16) : '');
      setKeepSlots(false);
      setError('');
    }
  }, [open, initialReason, initialNote, initialHoldUntil]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const payload = {
        reason,
        note: note.trim() || null,
        hold_until: holdUntil ? new Date(holdUntil).toISOString() : null,
        ...(mode === 'create' ? { keep_slots: keepSlots } : {}),
      };
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/hold`, {
        method: mode === 'create' ? 'POST' : 'PATCH',
        body: JSON.stringify(payload),
      });
      showToast(mode === 'create' ? `Order ${orderNo} placed on hold.` : `Hold updated for ${orderNo}.`);
      onSaved();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save hold.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      title={mode === 'create' ? `Put ${orderNo} on hold` : `Change hold — ${orderNo}`}
      widthClass="max-w-md"
      onClose={onClose}
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-3 text-xs">
        <label className="flex flex-col gap-1">
          <span className="font-medium">Reason</span>
          <select
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
          >
            <option value="customer_request">Customer request</option>
            <option value="payment_pending">Payment pending</option>
            <option value="drawing_awaited">Drawing awaited</option>
            <option value="material_awaited">Material awaited</option>
            <option value="other">Other</option>
          </select>
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Note {reason === 'other' ? '(required)' : '(optional)'}</span>
          <textarea
            rows={3}
            maxLength={200}
            required={reason === 'other'}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            className="p-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
          />
        </label>
        <label className="flex flex-col gap-1">
          <span className="font-medium">Hold until (optional, within 365 days)</span>
          <input
            type="datetime-local"
            value={holdUntil}
            onChange={(e) => setHoldUntil(e.target.value)}
            className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
          />
        </label>
        {mode === 'create' && (
          <label className="flex items-center gap-2">
            <input
              type="checkbox"
              checked={keepSlots}
              onChange={(e) => setKeepSlots(e.target.checked)}
            />
            <span>Keep scheduled machine slots while on hold</span>
          </label>
        )}
        {error && (
          <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]">
            {error}
          </div>
        )}
        <div className="flex justify-end gap-2 pt-2">
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
            Cancel
          </button>
          <button type="submit" disabled={saving} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer disabled:opacity-50">
            {saving ? 'Saving...' : mode === 'create' ? 'Put on hold' : 'Update hold'}
          </button>
        </div>
      </form>
    </Drawer>
  );
}

// ============================================================
// Flags Drawer / Popover (Section 30.4.3 / 30.14)
// ============================================================
export function FlagsDrawer({
  open,
  orderNo,
  onClose,
  onChanged,
}: {
  open: boolean;
  orderNo: string;
  onClose: () => void;
  onChanged: () => void;
}) {
  const { canEdit, showToast } = useAuth();
  const canBomRoute = canEdit('flags_bom_route');
  const canMat = canEdit('flags_material');

  const [lines, setLines] = useState<any[]>([]);
  const [events, setEvents] = useState<any[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const load = () => {
    if (!orderNo) return;
    setLoading(true);
    setError('');
    apiFetch<{ lines: any[]; events: any[] }>(`/api/orders/${encodeURIComponent(orderNo)}/flags`)
      .then((res) => {
        setLines(res.lines || []);
        setEvents(res.events || []);
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load flags.'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (open) load();
  }, [open, orderNo]);

  const toggleFlag = async (lineId: string, kind: 'bom-pending' | 'route-pending' | 'material', nextActive: boolean) => {
    setError('');
    try {
      await apiFetch(`/api/order-lines/${lineId}/flags/${kind}`, {
        method: 'POST',
        body: JSON.stringify({ active: nextActive }),
      });
      showToast('Flag updated.');
      load();
      onChanged();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to update flag.');
    }
  };

  return (
    <Drawer open={open} title={`Flags & pending items — ${orderNo}`} widthClass="max-w-xl" onClose={onClose}>
      {loading ? (
        <div className="text-xs text-[var(--mu)]">Loading flags...</div>
      ) : (
        <div className="flex flex-col gap-4 text-xs">
          {error && (
            <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]">
              {error}
            </div>
          )}
          <div className="flex flex-col gap-2">
            {lines.map((l) => (
              <div key={l.id} className="p-3 border border-[var(--ln)] rounded bg-[var(--sf-2)] flex flex-col gap-2">
                <div className="font-semibold">
                  Line {l.line_no}: <span className="font-num">{l.item_code}</span> — {l.item_name}
                </div>
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={!canBomRoute}
                    onClick={() => toggleFlag(l.id, 'bom-pending', !l.bom_pending)}
                    className={`px-2 py-1 rounded border text-[11px] cursor-pointer disabled:opacity-50 ${
                      l.bom_pending
                        ? 'border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] font-semibold'
                        : 'border-[var(--ln)] bg-[var(--sf)]'
                    }`}
                  >
                    BOM pending: {l.bom_pending ? `Yes (${l.bom_pending_source})` : 'No'}
                  </button>
                  <button
                    type="button"
                    disabled={!canBomRoute}
                    onClick={() => toggleFlag(l.id, 'route-pending', !l.route_pending)}
                    className={`px-2 py-1 rounded border text-[11px] cursor-pointer disabled:opacity-50 ${
                      l.route_pending
                        ? 'border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] font-semibold'
                        : 'border-[var(--ln)] bg-[var(--sf)]'
                    }`}
                  >
                    Route pending: {l.route_pending ? `Yes (${l.route_pending_source})` : 'No'}
                  </button>
                  <button
                    type="button"
                    disabled={!canMat}
                    onClick={() => toggleFlag(l.id, 'material', !l.material_shortage_manual)}
                    className={`px-2 py-1 rounded border text-[11px] cursor-pointer disabled:opacity-50 ${
                      l.material_shortage_manual || l.auto_mat_short_count > 0
                        ? 'border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)] font-semibold'
                        : 'border-[var(--ln)] bg-[var(--sf)]'
                    }`}
                  >
                    Material short: {l.auto_mat_short_count > 0 ? `Auto (${l.auto_mat_short_count})` : l.material_shortage_manual ? 'Manual' : 'No'}
                  </button>
                </div>
              </div>
            ))}
          </div>

          <div>
            <h3 className="text-xs font-semibold mb-2">History</h3>
            {events.length === 0 ? (
              <div className="text-[var(--mu)]">No flag events recorded yet.</div>
            ) : (
              <div className="border border-[var(--ln)] rounded overflow-hidden">
                <table className="w-full text-[11px] border-collapse">
                  <thead>
                    <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left">
                      <th className="px-2 py-1.5">Flag</th>
                      <th className="px-2 py-1.5">Source</th>
                      <th className="px-2 py-1.5">Set</th>
                      <th className="px-2 py-1.5">Cleared</th>
                      <th className="px-2 py-1.5">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {events.map((ev) => (
                      <tr key={ev.id} className="border-b border-[var(--ln)] last:border-b-0">
                        <td className="px-2 py-1 font-medium">{ev.flag}</td>
                        <td className="px-2 py-1">{ev.source}</td>
                        <td className="px-2 py-1 tabular-nums">{formatIstDateTime(ev.set_at)}</td>
                        <td className="px-2 py-1 tabular-nums">{ev.cleared_at ? formatIstDateTime(ev.cleared_at) : 'Active'}</td>
                        <td className="px-2 py-1">{ev.end_reason || ev.note || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        </div>
      )}
    </Drawer>
  );
}

// ============================================================
// Order Import Modal (Section 10.3)
// ============================================================
export function OrderImportModal({
  open,
  onClose,
  onImported,
}: {
  open: boolean;
  onClose: () => void;
  onImported: () => void;
}) {
  const { showToast } = useAuth();
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<{ rows: any[]; validCount: number; errorCount: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setFile(null);
      setPreview(null);
      setError('');
    }
  }, [open]);

  const handleCheck = async () => {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiFetch<{ rows: any[]; validCount: number; errorCount: number }>('/api/orders/import/check', {
        method: 'POST',
        body: fd,
      });
      setPreview(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to check file.');
    } finally {
      setBusy(false);
    }
  };

  const handleCommit = async () => {
    if (!file) return;
    setBusy(true);
    setError('');
    try {
      const fd = new FormData();
      fd.append('file', file);
      const res = await apiFetch<{ created_orders: string[]; imported_rows: number }>('/api/orders/import/commit', {
        method: 'POST',
        body: fd,
      });
      showToast(`Imported ${res.imported_rows} row(s) into ${res.created_orders.length} Draft order(s).`);
      onImported();
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to import orders.');
    } finally {
      setBusy(false);
    }
  };

  const handleDownloadErrors = async () => {
    if (!preview) return;
    try {
      const res = await fetch('/api/orders/import/errors.xlsx', {
        method: 'POST',
        credentials: 'include',
        headers: {
          'Content-Type': 'application/json',
          'X-CSRF-Token': document.cookie.match(/pp_csrf=([^;]+)/)?.[1] ? decodeURIComponent(document.cookie.match(/pp_csrf=([^;]+)/)![1]) : '',
        },
        body: JSON.stringify({ rows: preview.rows }),
      });
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'order_import_errors.xlsx';
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch {
      setError('Failed to download error workbook.');
    }
  };

  return (
    <Drawer open={open} title="Import orders" widthClass="max-w-3xl" onClose={onClose}>
      <div className="flex flex-col gap-3 text-xs">
        <div className="flex flex-wrap items-center justify-between gap-2 p-3 bg-[var(--sf-2)] border border-[var(--ln)] rounded">
          <div>Upload a .xlsx or .csv file (max 5 MB). Rows sharing customer, PO number and order date group into one Draft order.</div>
          <button
            type="button"
            onClick={() => downloadWithAuth('/api/orders/import/template.xlsx', 'orders_import_template.xlsx')}
            className="px-2.5 py-1.5 border border-[var(--ln)] rounded bg-[var(--sf)] inline-flex items-center gap-1.5 hover:bg-[var(--muted-bg)] cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            Download template
          </button>
        </div>

        <div className="flex items-center gap-2">
          <input
            type="file"
            accept=".xlsx,.csv"
            onChange={(e) => {
              setFile(e.target.files?.[0] || null);
              setPreview(null);
            }}
            className="flex-1 text-xs"
          />
          <button
            type="button"
            disabled={!file || busy}
            onClick={handleCheck}
            className="px-3 py-1.5 border border-[var(--ln)] rounded inline-flex items-center gap-1.5 hover:bg-[var(--muted-bg)] cursor-pointer disabled:opacity-50"
          >
            <Upload className="w-3.5 h-3.5" />
            Check file
          </button>
        </div>

        {error && (
          <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]">{error}</div>
        )}

        {preview && (
          <div className="flex flex-col gap-2">
            <div className="flex items-center justify-between">
              <div className="inline-flex items-center gap-3">
                <span className="inline-flex items-center gap-1 text-[var(--ok)] font-semibold">
                  <CheckCircle2 className="w-3.5 h-3.5" /> {preview.validCount} valid
                </span>
                <span className="inline-flex items-center gap-1 text-[var(--bad)] font-semibold">
                  <AlertTriangle className="w-3.5 h-3.5" /> {preview.errorCount} with errors
                </span>
              </div>
              <div className="flex items-center gap-2">
                {preview.errorCount > 0 && (
                  <button
                    type="button"
                    onClick={handleDownloadErrors}
                    className="px-2.5 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                  >
                    Download errors (.xlsx)
                  </button>
                )}
                <button
                  type="button"
                  disabled={preview.validCount === 0 || busy}
                  onClick={handleCommit}
                  className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer disabled:opacity-50"
                >
                  Import {preview.validCount} valid row(s)
                </button>
              </div>
            </div>

            <div className="max-h-72 overflow-auto border border-[var(--ln)] rounded">
              <table className="w-full text-[11px] border-collapse">
                <thead>
                  <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left">
                    <th className="px-2 py-1.5">Row</th>
                    <th className="px-2 py-1.5">Customer</th>
                    <th className="px-2 py-1.5">PO No</th>
                    <th className="px-2 py-1.5">Item</th>
                    <th className="px-2 py-1.5">Qty</th>
                    <th className="px-2 py-1.5">Order date</th>
                    <th className="px-2 py-1.5">Due date</th>
                    <th className="px-2 py-1.5">Status / Error</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.rows.map((r) => (
                    <tr key={r.row_no} className="border-b border-[var(--ln)] last:border-b-0">
                      <td className="px-2 py-1 tabular-nums">{r.row_no}</td>
                      <td className="px-2 py-1 font-num">{r.customer_code}</td>
                      <td className="px-2 py-1">{r.customer_po_no || '—'}</td>
                      <td className="px-2 py-1 font-num">{r.item_code}</td>
                      <td className="px-2 py-1 tabular-nums">{r.qty}</td>
                      <td className="px-2 py-1 tabular-nums">{r.order_date}</td>
                      <td className="px-2 py-1 tabular-nums">{r.due_date}</td>
                      <td className={`px-2 py-1 ${r.errors.length ? 'text-[var(--bad)] font-medium' : 'text-[var(--ok)]'}`}>
                        {r.errors.length ? r.errors.join('; ') : 'OK'}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
