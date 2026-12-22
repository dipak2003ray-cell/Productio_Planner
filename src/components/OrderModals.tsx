import { useEffect, useState } from 'react';
import { Plus, Trash2, Upload, Download, AlertTriangle, CheckCircle2 } from 'lucide-react';
import { Drawer } from './Drawer';
import { apiFetch, ApiError, downloadWithAuth, formatIstDateTime } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import {
  computeBomInfoWarnings,
  computeQuantityFlow,
  formatIstShortDate,
  generateBatches,
  toIstDateOnly,
  validateBatches,
  type BatchDraft,
  type DeliveryMode,
} from '../shared/orders';
import { validateBom } from '../shared/validators';

interface ItemLite {
  id: string;
  code: string;
  name: string;
  item_type: string;
  uom: string;
  std_cost_paise?: number;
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
  itemId,
  orderNo,
  title,
  onClose,
  onSaved,
}: {
  open: boolean;
  ownerType: 'Item' | 'OrderLine';
  ownerId: string;
  itemId?: string;
  orderNo?: string;
  title: string;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { canEdit, showToast } = useAuth();
  const editable = canEdit(ownerType === 'OrderLine' ? 'custom_routing_bom' : 'masters_commercial');

  const [lines, setLines] = useState<BomRowDraft[]>([]);
  const [steps, setSteps] = useState<{ step_code: string; name: string; yield_pct?: number; output_item_id?: string | null }[]>([]);
  const [links, setLinks] = useState<{ predecessor_step: string; successor_step: string; qty_ratio?: number }[]>([]);
  const [materials, setMaterials] = useState<ItemLite[]>([]);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [checkErrors, setCheckErrors] = useState<string[]>([]);
  const [checkInfos, setCheckInfos] = useState<string[]>([]);
  const [itemBomPicker, setItemBomPicker] = useState<(BomRowDraft & { id: string; material_code?: string; material_name?: string; material_uom?: string })[] | null>(null);
  const [selectedItemBomIds, setSelectedItemBomIds] = useState<Set<string>>(new Set());

  const load = () => {
    if (!ownerId) return;
    setLoading(true);
    setError('');
    setCheckErrors([]);
    setCheckInfos([]);
    Promise.all([
      apiFetch<{ items: (BomRowDraft & { id: string })[] }>(`/api/masters/boms/${ownerType}/${ownerId}`),
      apiFetch<{ steps: { step_code: string; name: string; yield_pct?: number; output_item_id?: string | null }[]; links?: { predecessor_step: string; successor_step: string; qty_ratio?: number }[] }>(`/api/masters/routings/${ownerType}/${ownerId}`),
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
        setLinks(r.links || []);
        setMaterials((it.items || []).filter((m) => m.item_type === 'RM' || m.item_type === 'SFG'));
      })
      .catch((err) => setError(err instanceof Error ? err.message : 'Failed to load BOM.'))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    if (open) load();
  }, [open, ownerType, ownerId]);

  const materialMap = new Map(materials.map((m) => [m.id, m]));

  // Section 24.7: Standard material cost for 1 finished unit (unrounded exact flow x std_cost)
  const stdMaterialCostInr = (() => {
    if (lines.length === 0) return 0;
    const flow = computeQuantityFlow(
      1,
      'nos',
      steps.map((s) => ({ step_code: s.step_code, yield_pct: Number(s.yield_pct || 100) })),
      links.map((l) => ({ predecessor_step: l.predecessor_step, successor_step: l.successor_step, qty_ratio: Number(l.qty_ratio || 1) })),
    );
    let totalPaise = 0;
    for (const l of lines) {
      if (l.supply === 'Earlier step') continue;
      const mat = materialMap.get(l.material_item_id);
      if (!mat) continue;
      const stepInput = flow.get(l.step_code)?.input_qty_exact ?? 1;
      const needed = stepInput * Number(l.qty_per_unit || 0) * (1 + Number(l.scrap_pct || 0) / 100);
      totalPaise += needed * Number(mat.std_cost_paise || 0);
    }
    return totalPaise / 100;
  })();

  const handleCheckBom = () => {
    const errs = validateBom(
      lines.map((l) => ({
        ...l,
        material_label: materialMap.get(l.material_item_id)?.code || l.material_item_id,
      })),
      steps,
      links,
    );
    const infos = computeBomInfoWarnings(steps, lines);
    setCheckErrors(errs);
    setCheckInfos(infos);
    if (errs.length === 0) {
      showToast('BOM check passed.');
    }
  };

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

  const handleOpenItemBomPicker = async () => {
    if (!itemId) {
      // Fallback if caller didn't pass itemId
      if (!orderNo) return;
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
      return;
    }
    setError('');
    try {
      const res = await apiFetch<{ items: (BomRowDraft & { id: string; material_code?: string; material_name?: string; material_uom?: string })[] }>(
        `/api/masters/boms/Item/${itemId}`,
      );
      const list = res.items || [];
      setItemBomPicker(list);
      setSelectedItemBomIds(new Set(list.map((x) => x.id)));
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to load item BOM.');
    }
  };

  const handleAddSelectedFromItem = () => {
    if (!itemBomPicker) return;
    const validStepSet = new Set(steps.map((s) => s.step_code));
    const chosen = itemBomPicker.filter((x) => selectedItemBomIds.has(x.id));
    const added: BomRowDraft[] = [];
    const skipped: string[] = [];
    for (const x of chosen) {
      if (steps.length > 0 && !validStepSet.has(x.step_code)) {
        skipped.push(x.step_code);
        continue;
      }
      added.push({
        step_code: x.step_code,
        material_item_id: x.material_item_id,
        qty_per_unit: Number(x.qty_per_unit),
        scrap_pct: Number(x.scrap_pct || 0),
        supply: x.supply === 'Earlier step' ? 'Earlier step' : 'Stock',
        from_step_code: x.from_step_code || '',
        issue_timing: x.issue_timing === 'In daily lots' ? 'In daily lots' : 'At step start',
      });
    }
    if (added.length > 0) setLines((prev) => [...prev, ...added]);
    if (skipped.length > 0) {
      showToast(`Added ${added.length} line(s). Skipped steps not on custom routing: ${[...new Set(skipped)].join(', ')}.`, 'error');
    } else if (added.length > 0) {
      showToast(`Added ${added.length} line(s) from item BOM.`);
    }
    setItemBomPicker(null);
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
      widthClass="max-w-4xl"
      onClose={onClose}
      footer={
        <>
          <button
            type="button"
            onClick={handleCheckBom}
            className="px-3 py-1.5 border border-[var(--ln)] rounded text-xs hover:bg-[var(--muted-bg)] cursor-pointer mr-auto"
          >
            Check BOM
          </button>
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
                {ownerType === 'OrderLine' && (orderNo || itemId) && (
                  <button
                    type="button"
                    onClick={handleOpenItemBomPicker}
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

          {checkErrors.length > 0 && (
            <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)] flex flex-col gap-1">
              {checkErrors.map((e, i) => <div key={i}>{e}</div>)}
            </div>
          )}

          {checkInfos.length > 0 && (
            <div className="p-2.5 rounded border border-[var(--ln)] bg-[var(--sf-2)] text-[var(--mu)] flex flex-col gap-0.5">
              {checkInfos.map((info, i) => <div key={i}>{info}</div>)}
            </div>
          )}

          <div className="overflow-x-auto border border-[var(--ln)] rounded">
            <table className="w-full text-xs border-collapse">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left">
                  <th className="px-2 py-2 font-semibold">Step</th>
                  <th className="px-2 py-2 font-semibold">Material</th>
                  <th className="px-2 py-2 font-semibold w-14">Unit</th>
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
                    <td colSpan={editable ? 9 : 8} className="px-3 py-6 text-center text-[var(--mu)]">
                      No BOM lines defined yet.
                    </td>
                  </tr>
                )}
                {lines.map((l, idx) => {
                  const mat = materialMap.get(l.material_item_id);
                  return (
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
                          <option key={m.id} value={m.id}>{m.code} — {m.name}</option>
                        ))}
                      </select>
                    </td>
                    <td className="px-2 py-1.5 text-[var(--mu)]">{mat?.uom || '—'}</td>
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
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="p-2.5 bg-[var(--sf-2)] border border-[var(--ln)] rounded text-xs font-medium tabular-nums">
            Standard material cost for 1 finished unit: ₹{stdMaterialCostInr.toFixed(2)}
          </div>

          {itemBomPicker && (
            <div className="p-3 border border-[var(--ac)] rounded bg-[var(--sf)] flex flex-col gap-2">
              <div className="font-semibold">Select lines from item standard BOM</div>
              {itemBomPicker.length === 0 ? (
                <div className="text-[var(--mu)]">This item has no standard BOM lines defined.</div>
              ) : (
                <div className="flex flex-col gap-1.5 max-h-48 overflow-auto">
                  {itemBomPicker.map((row) => (
                    <label key={row.id} className="flex items-center gap-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={selectedItemBomIds.has(row.id)}
                        onChange={(e) => {
                          setSelectedItemBomIds((prev) => {
                            const next = new Set(prev);
                            if (e.target.checked) next.add(row.id);
                            else next.delete(row.id);
                            return next;
                          });
                        }}
                      />
                      <span className="font-num">{row.step_code}</span>
                      <span>{row.material_code || materialMap.get(row.material_item_id)?.code} — {row.material_name || materialMap.get(row.material_item_id)?.name}</span>
                      <span className="ml-auto tabular-nums text-[var(--mu)]">{row.qty_per_unit} {row.material_uom || ''}</span>
                    </label>
                  ))}
                </div>
              )}
              <div className="flex justify-end gap-2 pt-1">
                <button type="button" onClick={() => setItemBomPicker(null)} className="px-2.5 py-1 border border-[var(--ln)] rounded cursor-pointer">
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={selectedItemBomIds.size === 0}
                  onClick={handleAddSelectedFromItem}
                  className="px-2.5 py-1 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer disabled:opacity-50"
                >
                  Add selected
                </button>
              </div>
            </div>
          )}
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

          <div className={`text-xs font-semibold tabular-nums ${Math.abs(Math.round(batches.reduce((s, b) => s + Number(b.qty || 0), 0) * 1000) / 1000 - Math.round(lineQty * 1000) / 1000) > 1e-6 ? 'text-[var(--bad)]' : 'text-[var(--ok)]'}`}>
            Total {Math.round(batches.reduce((s, b) => s + Number(b.qty || 0), 0) * 1000) / 1000} of {lineQty}
          </div>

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
function defaultTomorrow0800Local(): string {
  const d = new Date(Date.now() + 86_400_000);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}T08:00`;
}

export function HoldOrderModal({
  open,
  orderNo,
  mode,
  initialReason,
  initialNote,
  initialHoldUntil,
  defaultKeepSlots,
  onClose,
  onSaved,
  onSubmitOverride,
}: {
  open: boolean;
  orderNo: string;
  mode: 'create' | 'edit';
  initialReason?: string | null;
  initialNote?: string | null;
  initialHoldUntil?: string | null;
  defaultKeepSlots?: boolean;
  onClose: () => void;
  onSaved: () => void;
  onSubmitOverride?: (payload: { reason: string; note: string | null; hold_until: string | null; keep_slots: boolean }) => Promise<void>;
}) {
  const { showToast } = useAuth();
  const [reason, setReason] = useState(initialReason || 'customer_request');
  const [note, setNote] = useState(initialNote || '');
  const [holdType, setHoldType] = useState<'indefinite' | 'until'>(initialHoldUntil ? 'until' : 'indefinite');
  const [holdUntil, setHoldUntil] = useState(initialHoldUntil ? initialHoldUntil.slice(0, 16) : defaultTomorrow0800Local());
  const [keepSlots, setKeepSlots] = useState(Boolean(defaultKeepSlots));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    if (open) {
      setReason(initialReason || 'customer_request');
      setNote(initialNote || '');
      setHoldType(initialHoldUntil ? 'until' : 'indefinite');
      setHoldUntil(initialHoldUntil ? initialHoldUntil.slice(0, 16) : defaultTomorrow0800Local());
      setKeepSlots(Boolean(defaultKeepSlots));
      setError('');
    }
  }, [open, initialReason, initialNote, initialHoldUntil, defaultKeepSlots]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const resolvedHoldUntil = holdType === 'until' && holdUntil ? new Date(holdUntil).toISOString() : null;
      const payload = {
        reason,
        note: note.trim() || null,
        hold_until: resolvedHoldUntil,
        keep_slots: keepSlots,
      };
      if (onSubmitOverride) {
        await onSubmitOverride(payload);
        onClose();
        return;
      }
      await apiFetch(`/api/orders/${encodeURIComponent(orderNo)}/hold`, {
        method: mode === 'create' ? 'POST' : 'PATCH',
        body: JSON.stringify(mode === 'create' ? payload : { reason: payload.reason, note: payload.note, hold_until: payload.hold_until }),
      });
      if (mode === 'create') {
        showToast(
          resolvedHoldUntil
            ? `Order put on hold till ${formatIstShortDate(resolvedHoldUntil)}.`
            : 'Order put on hold.',
        );
      } else {
        showToast(
          resolvedHoldUntil
            ? `Order put on hold till ${formatIstShortDate(resolvedHoldUntil)}.`
            : 'Order put on hold.',
        );
      }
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
      title={onSubmitOverride ? `Hold selected orders` : mode === 'create' ? `Put ${orderNo} on hold` : `Change hold — ${orderNo}`}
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
        <div className="flex flex-col gap-1.5">
          <span className="font-medium">Hold type</span>
          <div className="flex items-center gap-4">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="radio" name="hold_type" checked={holdType === 'indefinite'} onChange={() => setHoldType('indefinite')} />
              <span>Until I resume</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input type="radio" name="hold_type" checked={holdType === 'until'} onChange={() => setHoldType('until')} />
              <span>Until a date</span>
            </label>
          </div>
          {holdType === 'until' && (
            <input
              type="datetime-local"
              value={holdUntil}
              onChange={(e) => setHoldUntil(e.target.value)}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] mt-1"
            />
          )}
        </div>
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
  onOpenRouting,
  onOpenBom,
}: {
  open: boolean;
  orderNo: string;
  onClose: () => void;
  onChanged: () => void;
  onOpenRouting?: (lineId: string, label: string) => void;
  onOpenBom?: (lineId: string, label: string) => void;
}) {
  const { canEdit, showToast } = useAuth();
  const canBomRoute = canEdit('flags_bom_route');
  const canMat = canEdit('flags_material');

  const [lines, setLines] = useState<any[]>([]);
  const [events, setEvents] = useState<any[]>([]);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const [markDialog, setMarkDialog] = useState<{ lineId: string; itemCode: string; kind: 'bom-pending' | 'route-pending' | 'material' } | null>(null);
  const [markNote, setMarkNote] = useState('');
  const [markExpectedDate, setMarkExpectedDate] = useState('');
  const [removeOpsConfirm, setRemoveOpsConfirm] = useState<{ lineId: string; note: string | null; expected_date: string | null; message: string } | null>(null);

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
    if (open) {
      setMarkDialog(null);
      setRemoveOpsConfirm(null);
      load();
    }
  }, [open, orderNo]);

  const submitFlag = async (
    lineId: string,
    kind: 'bom-pending' | 'route-pending' | 'material',
    nextActive: boolean,
    opts?: { note?: string | null; expected_date?: string | null; confirm_remove_ops?: boolean },
  ) => {
    setError('');
    try {
      await apiFetch(`/api/order-lines/${lineId}/flags/${kind}`, {
        method: 'POST',
        body: JSON.stringify({
          active: nextActive,
          note: opts?.note ?? null,
          expected_date: opts?.expected_date ?? null,
          confirm_remove_ops: Boolean(opts?.confirm_remove_ops),
        }),
      });
      if (kind === 'bom-pending') showToast(nextActive ? 'BOM marked pending.' : 'BOM received.');
      else if (kind === 'route-pending') showToast(nextActive ? 'Route marked pending.' : 'Route received.');
      else showToast(nextActive ? 'Material shortage marked.' : 'Material shortage cleared.');
      setMarkDialog(null);
      setRemoveOpsConfirm(null);
      load();
      onChanged();
    } catch (err) {
      if (err instanceof ApiError && err.code === 'confirm_remove_ops') {
        setRemoveOpsConfirm({
          lineId,
          note: opts?.note ?? null,
          expected_date: opts?.expected_date ?? null,
          message: err.message,
        });
        return;
      }
      setError(err instanceof Error ? err.message : 'Unable to update flag.');
    }
  };

  const openMarkDialog = (lineId: string, itemCode: string, kind: 'bom-pending' | 'route-pending' | 'material') => {
    setMarkNote('');
    setMarkExpectedDate('');
    setError('');
    setMarkDialog({ lineId, itemCode, kind });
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

          {markDialog && (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submitFlag(markDialog.lineId, markDialog.kind, true, {
                  note: markNote.trim() || null,
                  expected_date: markExpectedDate || null,
                });
              }}
              className="p-3 border border-[var(--ac)] rounded bg-[var(--sf)] flex flex-col gap-2"
            >
              <div className="font-semibold">
                {markDialog.kind === 'bom-pending' ? 'Mark BOM pending' : markDialog.kind === 'route-pending' ? 'Mark Route pending' : 'Mark material shortage'} — {markDialog.itemCode}
              </div>
              <label className="flex flex-col gap-1">
                <span className="text-[var(--mu)]">Note (optional, max 200)</span>
                <input maxLength={200} value={markNote} onChange={(e) => setMarkNote(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded" />
              </label>
              <label className="flex flex-col gap-1">
                <span className="text-[var(--mu)]">Expected date (optional, today or later)</span>
                <input type="date" min={toIstDateOnly(new Date())} value={markExpectedDate} onChange={(e) => setMarkExpectedDate(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded" />
              </label>
              <div className="flex justify-end gap-2 pt-1">
                <button type="button" onClick={() => setMarkDialog(null)} className="px-2.5 py-1 border border-[var(--ln)] rounded cursor-pointer">
                  Cancel
                </button>
                <button type="submit" className="px-2.5 py-1 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
                  Save
                </button>
              </div>
            </form>
          )}

          {removeOpsConfirm && (
            <div className="p-3 border border-[var(--bad)] rounded bg-[var(--bad-bg)] text-[var(--bad)] flex flex-col gap-2">
              <div className="font-medium">{removeOpsConfirm.message}</div>
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => setRemoveOpsConfirm(null)} className="px-2.5 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] text-[var(--ink)] cursor-pointer">
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() =>
                    submitFlag(removeOpsConfirm.lineId, 'route-pending', true, {
                      note: removeOpsConfirm.note,
                      expected_date: removeOpsConfirm.expected_date,
                      confirm_remove_ops: true,
                    })
                  }
                  className="px-2.5 py-1 rounded bg-[var(--bad)] text-white font-semibold cursor-pointer"
                >
                  Continue
                </button>
              </div>
            </div>
          )}

          <div className="flex flex-col gap-2">
            {lines.map((l) => {
              const autoBom = l.bom_pending && l.bom_pending_source === 'auto';
              const autoRoute = l.route_pending && l.route_pending_source === 'auto';
              const autoMatOnly = l.auto_mat_short_count > 0 && !l.material_shortage_manual;
              return (
                <div key={l.id} className="p-3 border border-[var(--ln)] rounded bg-[var(--sf-2)] flex flex-col gap-2">
                  <div className="font-semibold">
                    Line {l.line_no}: <span className="font-num">{l.item_code}</span> — {l.item_name}
                  </div>
                  <div className="flex flex-wrap gap-2 items-center">
                    <button
                      type="button"
                      disabled={!canBomRoute || autoBom}
                      title={autoBom ? 'Define the BOM to clear this.' : undefined}
                      onClick={() => (l.bom_pending ? submitFlag(l.id, 'bom-pending', false) : openMarkDialog(l.id, l.item_code, 'bom-pending'))}
                      className={`px-2 py-1 rounded border text-[11px] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                        l.bom_pending
                          ? 'border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] font-semibold'
                          : 'border-[var(--ln)] bg-[var(--sf)]'
                      }`}
                    >
                      BOM pending: {l.bom_pending ? `Yes (${l.bom_pending_source})` : 'No'}
                    </button>
                    {autoBom && onOpenBom && (
                      <button
                        type="button"
                        onClick={() => { onClose(); onOpenBom(l.id, `${l.item_code} (L${l.line_no})`); }}
                        className="text-[11px] text-[var(--ac)] underline cursor-pointer"
                      >
                        Define BOM
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={!canBomRoute || autoRoute}
                      title={autoRoute ? 'Define the routing to clear this.' : undefined}
                      onClick={() => (l.route_pending ? submitFlag(l.id, 'route-pending', false) : openMarkDialog(l.id, l.item_code, 'route-pending'))}
                      className={`px-2 py-1 rounded border text-[11px] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                        l.route_pending
                          ? 'border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] font-semibold'
                          : 'border-[var(--ln)] bg-[var(--sf)]'
                      }`}
                    >
                      Route pending: {l.route_pending ? `Yes (${l.route_pending_source})` : 'No'}
                    </button>
                    {autoRoute && onOpenRouting && (
                      <button
                        type="button"
                        onClick={() => { onClose(); onOpenRouting(l.id, `${l.item_code} (L${l.line_no})`); }}
                        className="text-[11px] text-[var(--ac)] underline cursor-pointer"
                      >
                        Define routing
                      </button>
                    )}

                    <button
                      type="button"
                      disabled={!canMat || autoMatOnly}
                      title={autoMatOnly ? 'Stock is short. Request purchase or wait for receipt.' : undefined}
                      onClick={() => (l.material_shortage_manual ? submitFlag(l.id, 'material', false) : openMarkDialog(l.id, l.item_code, 'material'))}
                      className={`px-2 py-1 rounded border text-[11px] cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed ${
                        l.material_shortage_manual || l.auto_mat_short_count > 0
                          ? 'border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)] font-semibold'
                          : 'border-[var(--ln)] bg-[var(--sf)]'
                      }`}
                    >
                      Material short: {l.auto_mat_short_count > 0 ? `Auto (${l.auto_mat_short_count})` : l.material_shortage_manual ? 'Manual' : 'No'}
                    </button>
                  </div>
                </div>
              );
            })}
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
      showToast(`Created ${res.created_orders.length} orders.`);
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
                <button
                  type="button"
                  onClick={() => setPreview(null)}
                  className="px-2.5 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                >
                  Back
                </button>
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
