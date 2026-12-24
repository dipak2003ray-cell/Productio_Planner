import { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Drawer } from './Drawer';
import type { DespatchRecordDto, DueForDespatchBatchRow } from '../shared/apiTypes';
import { toIstDateOnly } from '../shared/orders';

interface DespatchModalProps {
  open: boolean;
  orderNo: string;
  batches?: DueForDespatchBatchRow[];
  onClose: () => void;
  onSaved: (created: DespatchRecordDto) => void;
}

export function DespatchModal({ open, orderNo, batches: initialBatches, onClose, onSaved }: DespatchModalProps) {
  const { showToast } = useAuth();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [batches, setBatches] = useState<DueForDespatchBatchRow[]>(initialBatches || []);
  const [despatchDate, setDespatchDate] = useState(() => toIstDateOnly(new Date()));
  const [vehicleNo, setVehicleNo] = useState('');
  const [note, setNote] = useState('');
  const [qtyByBatch, setQtyByBatch] = useState<Record<string, string>>({});

  useEffect(() => {
    if (!open || !orderNo) return;
    if (initialBatches && initialBatches.length > 0) setBatches(initialBatches);
    setError('');
    setDespatchDate(toIstDateOnly(new Date()));
    setVehicleNo('');
    setNote('');
    setLoading(true);
    apiFetch<{ batches: DueForDespatchBatchRow[] }>(`/api/orders/${encodeURIComponent(orderNo)}/despatches`)
      .then((res) => {
        const rows = res.batches || [];
        setBatches(rows);
        const init: Record<string, string> = {};
        for (const b of rows) {
          init[b.batch_id] = String(b.ready_to_despatch > 0 ? b.ready_to_despatch : 0);
        }
        setQtyByBatch(init);
      })
      .catch((err) => {
        setError(err instanceof Error ? err.message : 'Unable to load order despatch lines.');
      })
      .finally(() => setLoading(false));
  }, [open, orderNo]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    const today = toIstDateOnly(new Date());
    if (!despatchDate || despatchDate > today) {
      setError('Despatch date cannot be in the future.');
      return;
    }

    const lines: Array<{ batch_id: string; qty: number }> = [];
    for (const b of batches) {
      const q = Number(qtyByBatch[b.batch_id] || 0);
      if (q < 0) {
        setError('Quantities must be zero or positive.');
        return;
      }
      const remaining = Math.max(0, b.batch_qty - b.already_despatched);
      const maxAllowed = b.ready_to_despatch > 0 ? b.ready_to_despatch : remaining;
      if (q > maxAllowed + 1e-6) {
        setError(`This despatch cannot be more than ${maxAllowed}.`);
        return;
      }
      if (q > 0) lines.push({ batch_id: b.batch_id, qty: q });
    }
    if (lines.length === 0) {
      setError('Enter a quantity for at least one batch.');
      return;
    }

    setSaving(true);
    try {
      const res = await apiFetch<{ item?: DespatchRecordDto } & DespatchRecordDto>(
        `/api/orders/${encodeURIComponent(orderNo)}/despatches`,
        {
          method: 'POST',
          body: JSON.stringify({
            despatch_date: despatchDate,
            vehicle_no: vehicleNo.trim() || undefined,
            note: note.trim() || undefined,
            lines,
          }),
        },
      );
      const record = res.item || res;
      showToast(`Despatch ${record.despatch_no} saved.`);
      onSaved(record);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to save despatch.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Drawer
      open={open}
      title={`Record despatch · ${orderNo}`}
      widthClass="max-w-2xl"
      onClose={onClose}
      footer={
        <>
          <button type="button" onClick={onClose} className="px-3 py-1.5 border border-[var(--ln)] rounded text-xs cursor-pointer">
            Cancel
          </button>
          <button
            type="submit"
            form="despatch-form"
            disabled={saving || loading}
            className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer disabled:opacity-50"
          >
            {saving ? 'Saving...' : 'Save despatch'}
          </button>
        </>
      }
    >
      <form id="despatch-form" onSubmit={handleSubmit} className="flex flex-col gap-3 text-xs">
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
          <label className="flex flex-col gap-1">
            <span>Despatch date</span>
            <input
              type="date"
              required
              max={toIstDateOnly(new Date())}
              value={despatchDate}
              onChange={(e) => setDespatchDate(e.target.value)}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span>Vehicle number</span>
            <input
              type="text"
              maxLength={40}
              value={vehicleNo}
              onChange={(e) => setVehicleNo(e.target.value)}
              placeholder="e.g. WB-02-AB-1234"
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span>Note</span>
            <input
              type="text"
              maxLength={300}
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
        </div>

        <div className="border border-[var(--ln)] rounded overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2 py-1.5">Item</th>
                <th className="px-2 py-1.5">Batch</th>
                <th className="px-2 py-1.5">Due</th>
                <th className="px-2 py-1.5 text-right">Batch qty</th>
                <th className="px-2 py-1.5 text-right">Already desp.</th>
                <th className="px-2 py-1.5 text-right">Ready</th>
                <th className="px-2 py-1.5 text-right">This despatch</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr><td colSpan={7} className="px-3 py-4 text-center text-[var(--mu)]">Loading batches...</td></tr>
              ) : batches.length === 0 ? (
                <tr><td colSpan={7} className="px-3 py-4 text-center text-[var(--mu)]">No batches available for despatch.</td></tr>
              ) : (
                batches.map((b) => (
                  <tr key={b.batch_id} className="border-b border-[var(--ln)]/60">
                    <td className="px-2 py-1.5">{b.item_code} · {b.item_name}</td>
                    <td className="px-2 py-1.5 font-num">{b.batch_code}</td>
                    <td className="px-2 py-1.5 tabular-nums">{b.due_date}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{b.batch_qty} {b.uom}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums">{b.already_despatched}</td>
                    <td className="px-2 py-1.5 text-right tabular-nums font-semibold">{b.ready_to_despatch}</td>
                    <td className="px-2 py-1.5 text-right">
                      <input
                        type="number"
                        min={0}
                        max={b.ready_to_despatch > 0 ? b.ready_to_despatch : Math.max(0, b.batch_qty - b.already_despatched)}
                        step="any"
                        value={qtyByBatch[b.batch_id] ?? '0'}
                        onChange={(e) => setQtyByBatch((prev) => ({ ...prev, [b.batch_id]: e.target.value }))}
                        className="h-7 w-24 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] text-right tabular-nums"
                      />
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        {error && <div className="p-2 rounded bg-[var(--bad-bg)] text-[var(--bad)] font-medium">{error}</div>}
      </form>
    </Drawer>
  );
}
