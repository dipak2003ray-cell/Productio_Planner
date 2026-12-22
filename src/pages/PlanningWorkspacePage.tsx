import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Sparkles, Check, Undo2, RotateCcw, Bookmark, Loader2, Trash2 } from 'lucide-react';
import { apiFetch, deleteSavedViewAndRefresh, listSavedViews } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { VirtualGantt, type GanttBar, type GanttRow } from '../components/VirtualGantt';
import { Drawer } from '../components/Drawer';
import { defaultPlanningWindow, formatIstDateTimeShort } from '../shared/planning';
import type { CreateProposalRequest, JobEnqueueResponse, JobStatusResponse } from '../shared/apiTypes';

type Mode = 'machine' | 'order' | 'division';
type Pool = 'in_production' | 'yet_to_plan' | 'yet_to_confirm';

interface WorkspaceOrder {
  id: string;
  order_no: string;
  customer_name: string;
  division_name: string | null;
  priority: string;
  status: string;
  first_due_date: string | null;
  days_to_due: number | null;
  health: string;
  plan_state: string;
  operations_left: number;
  total_ops: number;
  planned_ops: number;
  route_pending_lines: number;
  bom_pending_lines: number;
  short_mat_lines: number;
}

interface QueueMachine {
  machine: { id: string; code: string; name: string };
  machine_group: { id: string; name: string };
  department: { name: string } | null;
  is_constraint: boolean;
  available_ops: number;
  load_pct: number;
  mark: 'saved' | 'skipped' | 'none' | 'no_work';
}

interface AvailableOp {
  operation_id: string;
  order_no: string;
  batch_code: string;
  customer_name: string;
  item_name: string;
  step_code: string;
  operation_name: string;
  input_qty: number;
  minutes_on_machine: number;
  due_date: string;
  priority: string;
  material: string;
  held: boolean;
}

interface ProposalPayload {
  id: string;
  status: string;
  expires_at: string;
  mode: string;
  items: Array<{
    id: string;
    operation_id: string;
    order_no: string;
    batch_code: string;
    machine_id: string;
    machine_code: string;
    op_name: string;
    step_code: string;
    planned_start: string;
    planned_end: string;
    why_text: string;
    included: boolean;
    late: boolean;
  }>;
}

interface FilterPreset {
  id: string;
  name: string;
  definition: {
    mode?: Mode;
    pool?: Pool;
    showHeld?: boolean;
    includePlanned?: boolean;
    respectMaterial?: boolean;
    backward?: boolean;
  };
}

export function PlanningWorkspacePage() {
  const { showToast, canEdit } = useAuth();
  const defWin = useMemo(() => defaultPlanningWindow(14), []);
  const [mode, setMode] = useState<Mode>('machine');
  const [pool, setPool] = useState<Pool>('yet_to_plan');
  const [showHeld, setShowHeld] = useState(false);
  const [respectMaterial, setRespectMaterial] = useState(true);
  const [backward, setBackward] = useState(false);
  const [queueOrder, setQueueOrder] = useState<'constraint_first' | 'most_work' | 'code'>('constraint_first');
  const [includePlanned, setIncludePlanned] = useState(false);
  const [windowFrom, setWindowFrom] = useState(defWin.from);
  const [windowTo, setWindowTo] = useState(defWin.to);

  const [orders, setOrders] = useState<WorkspaceOrder[]>([]);
  const [poolCounts, setPoolCounts] = useState({ in_production: 0, yet_to_plan: 0, yet_to_confirm: 0 });
  const [machines, setMachines] = useState<QueueMachine[]>([]);
  const [selectedMachineId, setSelectedMachineId] = useState<string>('');
  const [availableOps, setAvailableOps] = useState<AvailableOp[]>([]);
  const [selectedOpIds, setSelectedOpIds] = useState<Set<string>>(new Set());
  const [selectedOrderNos, setSelectedOrderNos] = useState<Set<string>>(new Set());

  const [proposal, setProposal] = useState<ProposalPayload | null>(null);
  const [suggesting, setSuggesting] = useState(false);
  const [lockOnSave, setLockOnSave] = useState(false);
  const [acceptWarnings, setAcceptWarnings] = useState(false);
  const [latestSave, setLatestSave] = useState<{ id: string; created_at: string } | null>(null);
  const [presets, setPresets] = useState<FilterPreset[]>([]);
  const [selectedPresetId, setSelectedPresetId] = useState('');
  const [showSavePreset, setShowSavePreset] = useState(false);
  const [presetName, setPresetName] = useState('');

  const loadOrders = async () => {
    try {
      const res = await apiFetch<{ items: WorkspaceOrder[]; counts: typeof poolCounts }>(
        `/api/planning/orders?pool=${pool}&show_held=${showHeld}`,
      );
      setOrders(res.items || []);
      setPoolCounts(res.counts || { in_production: 0, yet_to_plan: 0, yet_to_confirm: 0 });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load orders.', 'error');
    }
  };

  const loadQueue = async () => {
    try {
      const res = await apiFetch<{ machines: QueueMachine[] }>(`/api/planning/machines/queue?order=${queueOrder}`);
      setMachines(res.machines || []);
      if (!selectedMachineId && res.machines?.length) {
        setSelectedMachineId(res.machines[0].machine.id);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load machine queue.', 'error');
    }
  };

  const loadAvailable = async (mid: string) => {
    if (!mid) return;
    try {
      const res = await apiFetch<{ rows: AvailableOp[] }>(
        `/api/planning/machines/${mid}/available?include_planned=${includePlanned}&respect_material=${respectMaterial}&show_held=${showHeld}`,
      );
      setAvailableOps(res.rows || []);
      setSelectedOpIds(new Set((res.rows || []).filter((r) => !r.held).map((r) => r.operation_id)));
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load available operations.', 'error');
    }
  };

  const loadLatestSave = async () => {
    try {
      const res = await apiFetch<{ save: { id: string; created_at: string } | null }>('/api/planning/saves/latest');
      setLatestSave(res.save);
    } catch {
      // non-fatal
    }
  };

  const loadPresets = async () => {
    try {
      const items = await listSavedViews<FilterPreset>('planning_filter');
      setPresets(items);
    } catch {
      // non-fatal
    }
  };

  useEffect(() => {
    loadOrders();
    loadQueue();
    loadLatestSave();
    loadPresets();
  }, []);

  useEffect(() => {
    loadOrders();
  }, [pool, showHeld]);

  useEffect(() => {
    loadQueue();
  }, [queueOrder]);

  useEffect(() => {
    if (selectedMachineId) loadAvailable(selectedMachineId);
  }, [selectedMachineId, includePlanned, respectMaterial, showHeld]);

  const markMachine = async (machineId: string, mark: 'saved' | 'skipped' | 'none') => {
    const next = machines
      .filter((m) => m.machine.id === machineId || m.mark === 'saved' || m.mark === 'skipped')
      .map((m) => ({ machine_id: m.machine.id, mark: m.machine.id === machineId ? mark : m.mark }));
    try {
      await apiFetch('/api/planning/session', { method: 'PUT', body: JSON.stringify({ marks: next }) });
      await loadQueue();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to update session mark.', 'error');
    }
  };

  const resetSession = async () => {
    try {
      await apiFetch('/api/planning/session/reset', { method: 'POST', body: JSON.stringify({}) });
      showToast('Session marks cleared.');
      await loadQueue();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Reset failed.', 'error');
    }
  };

  const pollProposalJob = async (jobId: string) => {
    for (let i = 0; i < 45; i++) {
      const job = await apiFetch<JobStatusResponse>(`/api/jobs/${jobId}`);
      const proposalId = (job.result as { proposal_id?: string } | null)?.proposal_id;
      if (job.status === 'succeeded' && proposalId) {
        const prop = await apiFetch<ProposalPayload>(`/api/planning/proposals/${proposalId}`);
        setProposal(prop);
        return;
      }
      if (job.status === 'failed' || job.status === 'cancelled') {
        throw new Error(job.error_message || 'Proposal generation stopped.');
      }
      await new Promise((r) => setTimeout(r, 1200));
    }
    throw new Error('Proposal timed out.');
  };

  const handleSuggest = async () => {
    setSuggesting(true);
    setProposal(null);
    try {
      const options = {
        include_planned: includePlanned,
        respect_material: respectMaterial,
        backward,
      };
      const body: CreateProposalRequest =
        mode === 'machine'
          ? { mode: 'machine', machine_id: selectedMachineId, operation_ids: Array.from(selectedOpIds), from: windowFrom, to: windowTo, options }
          : { mode, order_nos: Array.from(selectedOrderNos), from: windowFrom, to: windowTo, options };
      const res = await apiFetch<JobEnqueueResponse>('/api/planning/proposals', { method: 'POST', body: JSON.stringify(body) });
      const jid = res.id || res.job_id || '';
      if (!jid) throw new Error('Proposal job ID missing in response.');
      await pollProposalJob(jid);
      showToast('Proposal ready. Review ghost blocks below.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to suggest plan.', 'error');
    } finally {
      setSuggesting(false);
    }
  };

  const handleToggleProposalItem = async (itemId: string, included: boolean) => {
    if (!proposal) return;
    try {
      const res = await apiFetch<{ items: ProposalPayload['items'] }>(`/api/planning/proposals/${proposal.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ items: [{ id: itemId, included }] }),
      });
      setProposal({ ...proposal, items: res.items });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to update proposal.', 'error');
    }
  };

  const handleSaveProposal = async () => {
    if (!proposal) return;
    try {
      const includedIds = proposal.items.filter((i) => i.included).map((i) => i.operation_id);
      await apiFetch(`/api/planning/proposals/${proposal.id}/save`, {
        method: 'POST',
        body: JSON.stringify({ lock: lockOnSave, accept_warnings: acceptWarnings, operation_ids: includedIds }),
      });
      showToast('Proposal saved to schedule.');
      if (mode === 'machine' && selectedMachineId) await markMachine(selectedMachineId, 'saved');
      setProposal(null);
      await loadOrders();
      if (selectedMachineId) await loadAvailable(selectedMachineId);
      await loadLatestSave();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Save failed.', 'error');
    }
  };

  const handleUndoLastSave = async () => {
    if (!latestSave) return;
    try {
      await apiFetch(`/api/planning/saves/${latestSave.id}/undo`, { method: 'POST' });
      showToast('Last save undone.');
      setLatestSave(null);
      await loadOrders();
      if (selectedMachineId) await loadAvailable(selectedMachineId);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Undo failed.', 'error');
    }
  };

  const handleSavePreset = async () => {
    if (!presetName.trim()) return;
    try {
      await apiFetch('/api/saved-views', {
        method: 'POST',
        body: JSON.stringify({
          name: presetName.trim(),
          kind: 'planning_filter',
          definition: { mode, pool, showHeld, includePlanned, respectMaterial, backward },
        }),
      });
      setPresetName('');
      setShowSavePreset(false);
      showToast('Filter preset saved.');
      await loadPresets();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to save preset.', 'error');
    }
  };

  const handleDeletePreset = async (id: string) => {
    if (!id) return;
    try {
      const refreshed = await deleteSavedViewAndRefresh<FilterPreset>(id, 'planning_filter');
      setPresets(refreshed);
      setSelectedPresetId('');
      showToast('Filter preset deleted.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to delete preset.', 'error');
    }
  };

  const proposalGantt = useMemo(() => {
    if (!proposal || proposal.items.length === 0) return null;
    const machineMap = new Map<string, string>();
    for (const it of proposal.items) machineMap.set(it.machine_id, it.machine_code);
    const rows: GanttRow[] = Array.from(machineMap.entries()).map(([id, code]) => ({ id, label: code }));
    const bars: GanttBar[] = proposal.items
      .filter((it) => it.included)
      .map((it) => ({
        id: it.id,
        rowId: it.machine_id,
        startMs: new Date(it.planned_start).getTime(),
        endMs: new Date(it.planned_end).getTime(),
        label: `${it.order_no} · ${it.op_name}`,
        status: 'Scheduled',
        isGhost: true,
        late: it.late,
        colorOverride: it.late ? '#dc2626' : '#2563eb',
      }));
    const startMs = Math.min(...bars.map((b) => b.startMs)) - 3_600_000 * 4;
    const endMs = Math.max(...bars.map((b) => b.endMs)) + 3_600_000 * 8;
    return { rows, bars, startMs, endMs: Math.max(endMs, startMs + 86_400_000) };
  }, [proposal]);

  const markSymbol = (mark: QueueMachine['mark']) =>
    mark === 'saved' ? '●' : mark === 'skipped' ? '⏭' : mark === 'no_work' ? '–' : '○';

  const editable = canEdit('planning_actions');

  return (
    <div className="flex flex-col gap-3">
      {/* Header bar */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md px-3 py-2 flex flex-wrap items-center gap-2 text-xs">
        <div className="flex border border-[var(--ln)] rounded overflow-hidden">
          {([['machine', 'Machine by machine'], ['order', 'Order-wise'], ['division', 'Division-wise']] as const).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setMode(k)}
              className={`px-2.5 py-1.5 cursor-pointer ${mode === k ? 'bg-[var(--ac)] text-[var(--ac-ink)] font-semibold' : 'bg-[var(--sf)] hover:bg-[var(--muted-bg)]'}`}
            >
              {label}
            </button>
          ))}
        </div>

        <input type="date" value={windowFrom} onChange={(e) => setWindowFrom(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
        <span className="text-[var(--mu)]">to</span>
        <input type="date" value={windowTo} onChange={(e) => setWindowTo(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />

        <label className="inline-flex items-center gap-1 cursor-pointer ml-1">
          <input type="checkbox" checked={showHeld} onChange={(e) => setShowHeld(e.target.checked)} />
          Show held
        </label>

        <label className="inline-flex items-center gap-1 cursor-pointer ml-1" title="Filter and wait for available/incoming material (R8)">
          <input type="checkbox" checked={respectMaterial} onChange={(e) => setRespectMaterial(e.target.checked)} />
          Respect material
        </label>

        <label className="inline-flex items-center gap-1 cursor-pointer ml-1" title="Place operations as late as possible before due date minus shipping buffer (Section 30.10 / D75)">
          <input type="checkbox" checked={backward} onChange={(e) => setBackward(e.target.checked)} />
          Plan backward from due date
        </label>

        <div className="ml-auto flex items-center gap-2">
          {presets.length > 0 && (
            <>
              <select
                value={selectedPresetId}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedPresetId(id);
                  const p = presets.find((x) => x.id === id);
                  if (!p) return;
                  if (p.definition.mode) setMode(p.definition.mode);
                  if (p.definition.pool) setPool(p.definition.pool);
                  if (typeof p.definition.showHeld === 'boolean') setShowHeld(p.definition.showHeld);
                  if (typeof p.definition.includePlanned === 'boolean') setIncludePlanned(p.definition.includePlanned);
                  if (typeof p.definition.respectMaterial === 'boolean') setRespectMaterial(p.definition.respectMaterial);
                  if (typeof p.definition.backward === 'boolean') setBackward(p.definition.backward);
                }}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="">My filters...</option>
                {presets.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </select>
              {selectedPresetId && (
                <button
                  type="button"
                  onClick={() => handleDeletePreset(selectedPresetId)}
                  title="Delete selected filter preset"
                  className="h-8 px-2 border border-[var(--bad)] text-[var(--bad)] rounded hover:bg-[var(--bad-bg)] cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </>
          )}
          <button type="button" onClick={() => setShowSavePreset(true)} title="Save filter preset" className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer">
            <Bookmark className="w-3.5 h-3.5" />
          </button>
          {editable && latestSave && (
            <button type="button" onClick={handleUndoLastSave} className="h-8 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer">
              <Undo2 className="w-3.5 h-3.5" /> Undo last save
            </button>
          )}
          {editable && (
            <button
              type="button"
              disabled={suggesting || (mode === 'machine' ? selectedOpIds.size === 0 : selectedOrderNos.size === 0)}
              onClick={handleSuggest}
              className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
            >
              {suggesting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Sparkles className="w-3.5 h-3.5" />}
              Suggest plan
            </button>
          )}
        </div>
      </div>

      {/* Main mode area */}
      {mode === 'machine' ? (
        <div className="grid grid-cols-1 lg:grid-cols-[260px_1fr] gap-3 text-xs">
          {/* Machine queue */}
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-2.5 flex flex-col gap-2 max-h-[460px] overflow-y-auto">
            <div className="flex items-center justify-between gap-1">
              <span className="font-semibold">Machine queue</span>
              <button type="button" onClick={resetSession} title="Reset marks" className="p-1 hover:bg-[var(--muted-bg)] rounded cursor-pointer">
                <RotateCcw className="w-3.5 h-3.5" />
              </button>
            </div>
            <select
              value={queueOrder}
              onChange={(e) => setQueueOrder(e.target.value as typeof queueOrder)}
              className="h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] text-[11px]"
            >
              <option value="constraint_first">Constraint first</option>
              <option value="most_work">Most work</option>
              <option value="code">Code</option>
            </select>
            {machines.length === 0 ? (
              <p className="text-[var(--mu)] m-0 p-2">No active machines.</p>
            ) : (
              <ul className="flex flex-col gap-1">
                {machines.map((m) => (
                  <li
                    key={m.machine.id}
                    onClick={() => setSelectedMachineId(m.machine.id)}
                    className={`px-2 py-1.5 rounded border cursor-pointer flex items-center justify-between gap-1 ${
                      selectedMachineId === m.machine.id ? 'border-[var(--ac)] bg-[var(--muted-bg)]' : 'border-[var(--ln)] hover:bg-[var(--sf-2)]'
                    }`}
                  >
                    <div className="min-w-0">
                      <div className="font-num font-semibold truncate">
                        <span className="mr-1.5">{markSymbol(m.mark)}</span>
                        {m.machine.code}
                      </div>
                      <div className="text-[10px] text-[var(--mu)] truncate">{m.machine_group.name}</div>
                    </div>
                    <span className="tabular-nums text-[11px] font-semibold shrink-0">{m.available_ops}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Available operations for selected machine */}
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 overflow-x-auto">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
              <div className="font-semibold">
                Available operations ({availableOps.length})
              </div>
              <div className="flex items-center gap-3">
                <label className="inline-flex items-center gap-1 cursor-pointer">
                  <input type="checkbox" checked={includePlanned} onChange={(e) => setIncludePlanned(e.target.checked)} />
                  Include unlocked planned
                </label>
                {selectedMachineId && (
                  <button
                    type="button"
                    onClick={() => markMachine(selectedMachineId, 'skipped')}
                    className="px-2 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                  >
                    Skip machine
                  </button>
                )}
              </div>
            </div>
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2 py-1.5 w-8">
                    <input
                      type="checkbox"
                      checked={availableOps.length > 0 && selectedOpIds.size === availableOps.length}
                      onChange={(e) => setSelectedOpIds(e.target.checked ? new Set(availableOps.map((o) => o.operation_id)) : new Set())}
                    />
                  </th>
                  <th className="px-2 py-1.5">Order / Batch</th>
                  <th className="px-2 py-1.5">Operation</th>
                  <th className="px-2 py-1.5 text-right">Min</th>
                  <th className="px-2 py-1.5">Due</th>
                  <th className="px-2 py-1.5">Priority</th>
                  <th className="px-2 py-1.5">Material</th>
                </tr>
              </thead>
              <tbody>
                {availableOps.length === 0 ? (
                  <tr><td colSpan={7} className="p-6 text-center text-[var(--mu)]">No available operations for this machine.</td></tr>
                ) : (
                  availableOps.map((o) => (
                    <tr key={o.operation_id} className={`border-b border-[var(--ln)]/60 ${o.held ? 'opacity-50' : ''}`}>
                      <td className="px-2 py-1.5">
                        <input
                          type="checkbox"
                          checked={selectedOpIds.has(o.operation_id)}
                          onChange={(e) => {
                            const next = new Set(selectedOpIds);
                            if (e.target.checked) next.add(o.operation_id);
                            else next.delete(o.operation_id);
                            setSelectedOpIds(next);
                          }}
                        />
                      </td>
                      <td className="px-2 py-1.5 font-num">{o.order_no} <span className="text-[var(--mu)]">/ {o.batch_code}</span></td>
                      <td className="px-2 py-1.5">{o.step_code} {o.operation_name}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{o.minutes_on_machine}</td>
                      <td className="px-2 py-1.5 tabular-nums">{o.due_date}</td>
                      <td className="px-2 py-1.5">{o.priority}</td>
                      <td className={`px-2 py-1.5 ${o.material === 'Short' ? 'text-[var(--bad)] font-semibold' : ''}`}>{o.material}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 text-xs">
          {/* Order pools */}
          <div className="flex flex-wrap gap-2 mb-3">
            {([
              ['in_production', `In production (${poolCounts.in_production})`],
              ['yet_to_plan', `Yet to plan (${poolCounts.yet_to_plan})`],
              ['yet_to_confirm', `Yet to confirm (${poolCounts.yet_to_confirm})`],
            ] as const).map(([k, label]) => (
              <button
                key={k}
                type="button"
                onClick={() => setPool(k)}
                className={`px-3 py-1.5 rounded border cursor-pointer ${
                  pool === k ? 'border-[var(--ac)] bg-[var(--muted-bg)] font-semibold' : 'border-[var(--ln)] hover:bg-[var(--sf-2)]'
                }`}
              >
                {label}
              </button>
            ))}
          </div>
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2 py-1.5 w-8">
                  <input
                    type="checkbox"
                    checked={orders.length > 0 && selectedOrderNos.size === orders.length}
                    onChange={(e) => setSelectedOrderNos(e.target.checked ? new Set(orders.map((o) => o.order_no)) : new Set())}
                  />
                </th>
                <th className="px-2 py-1.5">Order</th>
                <th className="px-2 py-1.5">Customer</th>
                <th className="px-2 py-1.5">Division</th>
                <th className="px-2 py-1.5">Due</th>
                <th className="px-2 py-1.5">Ops left</th>
                <th className="px-2 py-1.5">State</th>
                <th className="px-2 py-1.5">Health</th>
              </tr>
            </thead>
            <tbody>
              {orders.length === 0 ? (
                <tr><td colSpan={8} className="p-6 text-center text-[var(--mu)]">No orders in this pool.</td></tr>
              ) : (
                orders.map((o) => (
                  <tr key={o.id} className="border-b border-[var(--ln)]/60">
                    <td className="px-2 py-1.5">
                      <input
                        type="checkbox"
                        checked={selectedOrderNos.has(o.order_no)}
                        onChange={(e) => {
                          const next = new Set(selectedOrderNos);
                          if (e.target.checked) next.add(o.order_no);
                          else next.delete(o.order_no);
                          setSelectedOrderNos(next);
                        }}
                      />
                    </td>
                    <td className="px-2 py-1.5 font-num font-semibold">
                      <Link to={`/orders/${encodeURIComponent(o.order_no)}`} className="hover:underline">{o.order_no}</Link>
                    </td>
                    <td className="px-2 py-1.5">{o.customer_name}</td>
                    <td className="px-2 py-1.5">{o.division_name || '—'}</td>
                    <td className="px-2 py-1.5 tabular-nums">{o.first_due_date || '—'}</td>
                    <td className="px-2 py-1.5 tabular-nums">{o.operations_left}/{o.total_ops}</td>
                    <td className="px-2 py-1.5">{o.plan_state}</td>
                    <td className={`px-2 py-1.5 font-medium ${o.health === 'Late' ? 'text-[var(--bad)]' : ''}`}>{o.health}</td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Proposal review (Ghost Gantt + Why here + Save) */}
      {proposal && (
        <div className="bg-[var(--sf)] border border-[var(--ac)]/50 rounded-md p-3 flex flex-col gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-3">
            <div className="font-bold text-sm">Proposed plan ({proposal.items.filter((i) => i.included).length} included)</div>
            <label className="inline-flex items-center gap-1 cursor-pointer">
              <input type="checkbox" checked={lockOnSave} onChange={(e) => setLockOnSave(e.target.checked)} />
              Lock saved ops
            </label>
            <label className="inline-flex items-center gap-1 cursor-pointer">
              <input type="checkbox" checked={acceptWarnings} onChange={(e) => setAcceptWarnings(e.target.checked)} />
              Accept soft warnings
            </label>
            <div className="ml-auto flex gap-2">
              <button type="button" onClick={() => setProposal(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Discard</button>
              <button type="button" onClick={handleSaveProposal} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1 cursor-pointer">
                <Check className="w-3.5 h-3.5" /> Save proposal
              </button>
            </div>
          </div>

          {proposalGantt && proposalGantt.bars.length > 0 && (
            <VirtualGantt
              rows={proposalGantt.rows}
              bars={proposalGantt.bars}
              windowStartMs={proposalGantt.startMs}
              windowEndMs={proposalGantt.endMs}
              heightPx={Math.min(260, proposalGantt.rows.length * 32 + 72)}
              readOnly
            />
          )}

          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2 py-1.5 w-8">Keep</th>
                  <th className="px-2 py-1.5">Order / Op</th>
                  <th className="px-2 py-1.5">Machine</th>
                  <th className="px-2 py-1.5">Window (IST)</th>
                  <th className="px-2 py-1.5">Why here</th>
                </tr>
              </thead>
              <tbody>
                {proposal.items.map((it) => (
                  <tr key={it.id} className={`border-b border-[var(--ln)]/60 ${!it.included ? 'opacity-50' : ''}`}>
                    <td className="px-2 py-1.5">
                      <input type="checkbox" checked={it.included} onChange={(e) => handleToggleProposalItem(it.id, e.target.checked)} />
                    </td>
                    <td className="px-2 py-1.5 font-num">{it.order_no} · {it.step_code} {it.op_name}</td>
                    <td className="px-2 py-1.5">{it.machine_code}</td>
                    <td className="px-2 py-1.5 tabular-nums">{formatIstDateTimeShort(it.planned_start)} – {formatIstDateTimeShort(it.planned_end)}</td>
                    <td className="px-2 py-1.5 text-[var(--mu)]">{it.why_text}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      <Drawer open={showSavePreset} title="Save filter preset" widthClass="max-w-sm" onClose={() => setShowSavePreset(false)}>
        <div className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Preset name</span>
            <input type="text" maxLength={80} value={presetName} onChange={(e) => setPresetName(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowSavePreset(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
            <button type="button" onClick={handleSavePreset} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Save</button>
          </div>
        </div>
      </Drawer>
    </div>
  );
}
