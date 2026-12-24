import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Play, Wrench, Lock, Unlock, Trash2 } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { VirtualGantt, type GanttBar, type GanttRow } from '../components/VirtualGantt';
import { OperationDrawer } from '../components/OperationDrawer';
import { AutoPlanModal } from '../components/AutoPlanModal';
import { Drawer } from '../components/Drawer';
import { formatIstDateTimeShort, loadZone } from '../shared/planning';
import { toIstDateOnly } from '../shared/orders';

interface MachineListItem {
  id: string;
  code: string;
  name: string;
  status: string;
  group_name: string;
}

interface MachineViewData {
  machine: {
    id: string;
    code: string;
    name: string;
    status: string;
    machine_group_id: string;
    group_code: string;
    group_name: string;
    department_name: string | null;
    is_constraint: boolean;
  };
  all_machines: MachineListItem[];
  siblings: Array<{ id: string; code: string; name: string; status: string }>;
  from: string;
  days: number;
  cards: {
    status: string;
    down_since: string | null;
    load_pct: number;
    overloaded: boolean;
    booked_min: number;
    available_min: number;
    in_queue: number;
    late: number;
    downtime_min: number;
  };
  operations: Array<{
    operation_id: string;
    seq: number;
    order_no: string;
    customer_name: string;
    batch_code: string;
    item_name: string;
    step_code: string;
    op_name: string;
    status: string;
    planned_start: string;
    planned_end: string;
    planned_minutes: number;
    input_qty: string | number;
    uom: string;
    due_date: string;
    slack_hours: number;
    late: boolean;
    locked: boolean;
    assigned_count: number;
    operators_needed: number;
    material_status: string;
    buffer_zone: string;
    updated_at: string;
  }>;
  downtime: Array<{
    id: string;
    reason: string;
    start_time: string;
    end_time: string;
    note: string | null;
  }>;
}

export function MachineViewPage() {
  const { machineCode } = useParams<{ machineCode?: string }>();
  const navigate = useNavigate();
  const { showToast, canEdit } = useAuth();

  const [machines, setMachines] = useState<MachineListItem[]>([]);
  const [data, setData] = useState<MachineViewData | null>(null);
  const [loading, setLoading] = useState(false);
  const [fromDate, setFromDate] = useState(() => toIstDateOnly(new Date()));
  const [days, setDays] = useState(7);
  const [showCompleted, setShowCompleted] = useState(false);
  const [drawerOpId, setDrawerOpId] = useState<string | null>(null);
  const [showAutoPlan, setShowAutoPlan] = useState(false);
  const [speedSuggestions, setSpeedSuggestions] = useState<{
    current_speed_factor: number;
    note: string;
    can_apply: boolean;
    items: Array<{
      id: string;
      step_code: string;
      routing_step_name: string;
      completed_count: number;
      median_ratio: number;
      current_speed_factor: number;
      suggested_speed_factor: number;
      apply_allowed: boolean;
      applied_at: string | null;
    }>;
  } | null>(null);
  const [applyingSuggestionId, setApplyingSuggestionId] = useState<string | null>(null);
  const [showDtDrawer, setShowDtDrawer] = useState(false);
  const [dtForm, setDtForm] = useState({
    reason: 'Breakdown',
    start_time: '',
    end_time: '',
    note: '',
  });
  const [frozenPrompt, setFrozenPrompt] = useState<{
    operationId: string;
    machineId: string;
    plannedStart: string;
    expectedUpdatedAt: string;
    message: string;
    reason: string;
  } | null>(null);

  const loadDirectory = async () => {
    try {
      const res = await apiFetch<{ machines: MachineListItem[] }>(`/api/schedule?from=${fromDate}&days=1`);
      setMachines(res.machines || []);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load machines.', 'error');
    }
  };

  const loadView = async (code: string) => {
    setLoading(true);
    try {
      const qs = new URLSearchParams({ from: fromDate, days: String(days), show_completed: String(showCompleted) });
      const res = await apiFetch<MachineViewData>(`/api/machines/${encodeURIComponent(code)}/view?${qs}`);
      setData(res);
      setMachines(res.all_machines || []);
      if (res.machine?.id) {
        apiFetch<{
          current_speed_factor: number;
          note: string;
          can_apply: boolean;
          items: Array<{
            id: string;
            step_code: string;
            routing_step_name: string;
            completed_count: number;
            median_ratio: number;
            current_speed_factor: number;
            suggested_speed_factor: number;
            apply_allowed: boolean;
            applied_at: string | null;
          }>;
        }>(`/api/machines/${encodeURIComponent(res.machine.id)}/duration-suggestions`)
          .then(setSpeedSuggestions)
          .catch(() => setSpeedSuggestions(null));
      } else {
        setSpeedSuggestions(null);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load machine view.', 'error');
      setData(null);
      setSpeedSuggestions(null);
    } finally {
      setLoading(false);
    }
  };

  const handleApplySpeedFactor = async (suggestionId: string) => {
    if (!data?.machine?.id) return;
    setApplyingSuggestionId(suggestionId);
    try {
      const res = await apiFetch<{ previous_speed_factor: number; new_speed_factor: number }>(
        `/api/machines/${encodeURIComponent(data.machine.id)}/apply-speed-factor`,
        {
          method: 'POST',
          body: JSON.stringify({ suggestion_id: suggestionId }),
        },
      );
      showToast(`Speed factor updated from ${res.previous_speed_factor.toFixed(2)} to ${res.new_speed_factor.toFixed(2)}.`);
      if (machineCode) await loadView(machineCode);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to apply speed factor.', 'error');
    } finally {
      setApplyingSuggestionId(null);
    }
  };

  useEffect(() => {
    if (machineCode) {
      loadView(machineCode);
    } else {
      loadDirectory();
    }
  }, [machineCode, fromDate, days, showCompleted]);

  const ganttRows: GanttRow[] = useMemo(() => {
    if (!data) return [];
    const list: GanttRow[] = [
      {
        id: data.machine.id,
        label: data.machine.code,
        sublabel: data.machine.name,
        isConstraint: data.machine.is_constraint,
        badge: `${data.cards.load_pct}%`,
      },
    ];
    for (const sib of data.siblings) {
      list.push({ id: sib.id, label: sib.code, sublabel: `${sib.name} (sibling)` });
    }
    return list;
  }, [data]);

  const ganttBars: GanttBar[] = useMemo(() => {
    if (!data) return [];
    return data.operations.map((o) => ({
      id: o.operation_id,
      rowId: data.machine.id,
      startMs: new Date(o.planned_start).getTime(),
      endMs: new Date(o.planned_end).getTime(),
      label: `${o.order_no} · ${o.op_name}`,
      sublabel: `${o.item_name} (${o.batch_code})`,
      status: o.status,
      locked: o.locked,
      late: o.late,
      materialShort: o.material_status === 'Short',
      assignedCount: o.assigned_count,
      operatorsNeeded: o.operators_needed,
      orderNo: o.order_no,
      batchCode: o.batch_code,
      dueMs: Date.parse(`${o.due_date}T23:59:00+05:30`),
    }));
  }, [data]);

  const windowStartMs = Date.parse(`${fromDate}T00:00:00+05:30`);
  const windowEndMs = windowStartMs + days * 86_400_000;

  const submitMove = async (
    operationId: string,
    targetMachineId: string,
    newStartIso: string,
    expectedUpdatedAt?: string,
    overrideFrozenReason?: string,
  ) => {
    try {
      await apiFetch(`/api/operations/${operationId}/schedule`, {
        method: 'PATCH',
        body: JSON.stringify({
          machine_id: targetMachineId,
          planned_start: newStartIso,
          expected_updated_at: expectedUpdatedAt,
          override_frozen_reason: overrideFrozenReason,
        }),
      });
      showToast('Operation rescheduled.');
      setFrozenPrompt(null);
      if (machineCode) await loadView(machineCode);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Move blocked.';
      if (msg.toLowerCase().includes('frozen window') && !overrideFrozenReason) {
        setFrozenPrompt({
          operationId,
          machineId: targetMachineId,
          plannedStart: newStartIso,
          expectedUpdatedAt: expectedUpdatedAt || '',
          message: msg,
          reason: '',
        });
      } else {
        showToast(msg, 'error');
      }
    }
  };

  const handleToggleLock = async (opId: string, locked: boolean) => {
    try {
      await apiFetch(`/api/operations/${opId}/lock`, { method: 'POST', body: JSON.stringify({ locked: !locked }) });
      showToast(locked ? 'Unlocked' : 'Locked');
      if (machineCode) await loadView(machineCode);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to update lock.', 'error');
    }
  };

  const handleRecordDowntime = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!data) return;
    try {
      const res = await apiFetch<{ affected_count: number }>(`/api/machines/${data.machine.id}/downtime`, {
        method: 'POST',
        body: JSON.stringify({
          reason: dtForm.reason,
          start_time: new Date(dtForm.start_time).toISOString(),
          end_time: new Date(dtForm.end_time).toISOString(),
          note: dtForm.note || null,
        }),
      });
      showToast(res.affected_count > 0 ? `Downtime saved. ${res.affected_count} operation(s) affected.` : 'Downtime saved.');
      setShowDtDrawer(false);
      setDtForm({ reason: 'Breakdown', start_time: '', end_time: '', note: '' });
      if (machineCode) await loadView(machineCode);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to save downtime.', 'error');
    }
  };

  const handleDeleteDowntime = async (id: string) => {
    try {
      await apiFetch(`/api/downtime/${id}`, { method: 'DELETE' });
      showToast('Downtime removed.');
      if (machineCode) await loadView(machineCode);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to delete downtime.', 'error');
    }
  };

  if (!machineCode) {
    return (
      <div className="flex flex-col gap-4">
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-base font-bold m-0">Machine View</h1>
            <p className="text-xs text-[var(--mu)] m-0">Pick a machine to inspect its queue, load, downtime, and timeline.</p>
          </div>
        </div>
        {machines.length === 0 ? (
          <div className="p-8 bg-[var(--sf)] border border-[var(--ln)] rounded-md text-center text-xs text-[var(--mu)]">
            No active machines found. Add machines in Masters → Machines.
          </div>
        ) : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {machines.map((m) => (
              <Link
                key={m.id}
                to={`/machines/${encodeURIComponent(m.code)}`}
                className="p-3.5 bg-[var(--sf)] border border-[var(--ln)] rounded-md hover:border-[var(--ac)] transition-colors"
              >
                <div className="flex items-center justify-between">
                  <span className="font-num font-bold text-sm">{m.code}</span>
                  <span className={`text-[11px] font-medium ${m.status === 'Available' ? 'text-[var(--ok)]' : 'text-[var(--bad)]'}`}>{m.status}</span>
                </div>
                <div className="text-xs text-[var(--ink)] mt-0.5">{m.name}</div>
                <div className="text-[11px] text-[var(--mu)] mt-0.5">{m.group_name}</div>
              </Link>
            ))}
          </div>
        )}
      </div>
    );
  }

  const editable = canEdit('machine_view');
  const zone = data ? loadZone(data.cards.load_pct) : 'green';

  return (
    <div className="flex flex-col gap-3">
      {/* Header */}
      <div className="flex flex-wrap items-center gap-2 bg-[var(--sf)] border border-[var(--ln)] rounded-md px-3 py-2">
        <select
          value={machineCode}
          onChange={(e) => navigate(`/machines/${encodeURIComponent(e.target.value)}`)}
          className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] text-xs font-semibold"
        >
          {machines.map((m) => (
            <option key={m.id} value={m.code}>{m.code} — {m.name}</option>
          ))}
        </select>
        {data?.machine.is_constraint && (
          <span className="px-2 py-0.5 text-[11px] font-semibold bg-[var(--warn-bg)] text-[var(--warn)] rounded">Constraint</span>
        )}
        <input
          type="date"
          value={fromDate}
          onChange={(e) => setFromDate(e.target.value)}
          className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] text-xs"
        />
        <select
          value={days}
          onChange={(e) => setDays(Number(e.target.value))}
          className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] text-xs"
        >
          <option value={1}>1 day</option>
          <option value={3}>3 days</option>
          <option value={7}>7 days</option>
          <option value={14}>14 days</option>
        </select>
        <label className="inline-flex items-center gap-1.5 text-xs ml-1 cursor-pointer">
          <input type="checkbox" checked={showCompleted} onChange={(e) => setShowCompleted(e.target.checked)} />
          Show completed
        </label>
        <div className="ml-auto flex items-center gap-2">
          {editable && (
            <button
              type="button"
              onClick={() => setShowDtDrawer(true)}
              className="h-8 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] text-xs inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Wrench className="w-3.5 h-3.5" /> Record downtime
            </button>
          )}
          {canEdit('planning_actions') && data && (
            <button
              type="button"
              onClick={() => setShowAutoPlan(true)}
              className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" /> Auto-plan
            </button>
          )}
        </div>
      </div>

      {/* Summary cards */}
      {data && (
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2 text-xs">
          <div className="p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded">
            <div className="text-[var(--mu)]">Status</div>
            <div className="font-bold mt-0.5">{data.cards.status}</div>
            {data.cards.down_since && <div className="text-[11px] text-[var(--bad)]">Since {data.cards.down_since}</div>}
          </div>
          <div className="p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded">
            <div className="text-[var(--mu)]">Load</div>
            <div className={`font-bold tabular-nums mt-0.5 ${zone === 'red' ? 'text-[var(--bad)]' : zone === 'amber' ? 'text-[var(--warn)]' : 'text-[var(--ok)]'}`}>
              {data.cards.load_pct}% {data.cards.overloaded ? '(Over)' : ''}
            </div>
          </div>
          <div className="p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded">
            <div className="text-[var(--mu)]">Booked / Avail</div>
            <div className="font-bold tabular-nums mt-0.5">{data.cards.booked_min} / {data.cards.available_min} min</div>
          </div>
          <div className="p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded">
            <div className="text-[var(--mu)]">In queue</div>
            <div className="font-bold tabular-nums mt-0.5">{data.cards.in_queue}</div>
          </div>
          <div className="p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded">
            <div className="text-[var(--mu)]">Late</div>
            <div className={`font-bold tabular-nums mt-0.5 ${data.cards.late > 0 ? 'text-[var(--bad)]' : ''}`}>{data.cards.late}</div>
          </div>
          <div className="p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded">
            <div className="text-[var(--mu)]">Downtime</div>
            <div className="font-bold tabular-nums mt-0.5">{data.cards.downtime_min} min</div>
          </div>
        </div>
      )}

      {/* Single-machine timeline (+ siblings for drag-to-sibling) */}
      {loading && !data ? (
        <div className="p-8 text-center text-xs text-[var(--mu)]">Loading machine timeline...</div>
      ) : data && (
        <VirtualGantt
          rows={ganttRows}
          bars={ganttBars}
          downtime={data.downtime.map((d) => ({
            id: d.id,
            rowId: data.machine.id,
            startMs: new Date(d.start_time).getTime(),
            endMs: new Date(d.end_time).getTime(),
            reason: d.reason,
          }))}
          windowStartMs={windowStartMs}
          windowEndMs={windowEndMs}
          heightPx={Math.max(180, Math.min(340, ganttRows.length * 32 + 72))}
          pxPerHour={days <= 3 ? 36 : days <= 7 ? 20 : 12}
          readOnly={!editable}
          onSelectBar={(b) => setDrawerOpId(b.id)}
          onDoubleClickBar={(b) => setDrawerOpId(b.id)}
          onDropBar={(bar, targetRowId, newStartIso) => {
            const orig = data.operations.find((o) => o.operation_id === bar.id);
            submitMove(bar.id, targetRowId, newStartIso, orig?.updated_at);
          }}
        />
      )}

      {/* Queue table */}
      {data && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2.5 py-2">#</th>
                <th className="px-2.5 py-2">Order / Batch</th>
                <th className="px-2.5 py-2">Operation</th>
                <th className="px-2.5 py-2">Start (IST)</th>
                <th className="px-2.5 py-2">End (IST)</th>
                <th className="px-2.5 py-2">Due</th>
                <th className="px-2.5 py-2 text-right">Slack (h)</th>
                <th className="px-2.5 py-2">People</th>
                <th className="px-2.5 py-2">Material</th>
                <th className="px-2.5 py-2">Status</th>
                <th className="px-2.5 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.operations.length === 0 ? (
                <tr><td colSpan={11} className="px-3 py-6 text-center text-[var(--mu)]">No operations scheduled in this window.</td></tr>
              ) : (
                data.operations.map((o) => (
                  <tr
                    key={o.operation_id}
                    onClick={() => setDrawerOpId(o.operation_id)}
                    className="border-b border-[var(--ln)]/70 hover:bg-[var(--sf-2)] cursor-pointer"
                  >
                    <td className="px-2.5 py-2 tabular-nums">{o.seq}</td>
                    <td className="px-2.5 py-2">
                      <div className="font-num font-semibold">{o.order_no}</div>
                      <div className="text-[11px] text-[var(--mu)]">{o.batch_code}</div>
                    </td>
                    <td className="px-2.5 py-2">{o.step_code} {o.op_name}</td>
                    <td className="px-2.5 py-2 tabular-nums">{formatIstDateTimeShort(o.planned_start)}</td>
                    <td className="px-2.5 py-2 tabular-nums">{formatIstDateTimeShort(o.planned_end)}</td>
                    <td className="px-2.5 py-2 tabular-nums">{o.due_date}</td>
                    <td className={`px-2.5 py-2 text-right tabular-nums font-medium ${o.late ? 'text-[var(--bad)]' : ''}`}>{o.slack_hours}</td>
                    <td className="px-2.5 py-2 tabular-nums">{o.assigned_count}/{o.operators_needed}</td>
                    <td className={`px-2.5 py-2 ${o.material_status === 'Short' ? 'text-[var(--bad)] font-semibold' : ''}`}>{o.material_status}</td>
                    <td className="px-2.5 py-2">{o.status}{o.locked ? ' · Locked' : ''}</td>
                    <td className="px-2.5 py-2 text-right" onClick={(e) => e.stopPropagation()}>
                      {editable && (
                        <button
                          type="button"
                          onClick={() => handleToggleLock(o.operation_id, o.locked)}
                          aria-label={o.locked ? 'Unlock' : 'Lock'}
                          className="p-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                        >
                          {o.locked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                        </button>
                      )}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Downtime list */}
      {data && data.downtime.length > 0 && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 text-xs">
          <div className="font-semibold mb-2">Scheduled downtime in window</div>
          <ul className="divide-y divide-[var(--ln)]">
            {data.downtime.map((d) => (
              <li key={d.id} className="py-1.5 flex items-center justify-between gap-2">
                <div>
                  <span className="font-semibold">{d.reason}</span>
                  <span className="text-[var(--mu)] ml-2 tabular-nums">
                    {formatIstDateTimeShort(d.start_time)} – {formatIstDateTimeShort(d.end_time)}
                  </span>
                  {d.note && <span className="text-[var(--mu)] ml-2">({d.note})</span>}
                </div>
                {editable && (
                  <button
                    type="button"
                    onClick={() => handleDeleteDowntime(d.id)}
                    className="p-1 text-[var(--bad)] hover:bg-[var(--bad-bg)] rounded cursor-pointer"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      {/* Suggested speed factor (Section 15.3 Duration learning) */}
      {data && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 text-xs">
          <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
            <div className="font-semibold">Suggested speed factor</div>
            <div className="text-[11px] text-[var(--mu)]">
              Current speed factor:{' '}
              <span className="tabular-nums font-semibold text-[var(--ink)]">
                {(speedSuggestions?.current_speed_factor ?? 1).toFixed(2)}
              </span>
            </div>
          </div>
          {!speedSuggestions || speedSuggestions.items.length === 0 ? (
            <div className="text-[var(--mu)]">
              No duration learning suggestions yet. Suggestions appear after the nightly job finds at least 5 completed operations for a routing step in the last 90 days.
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--ln)] text-[11px] text-[var(--mu)]">
                      <th className="py-1.5 pr-3">Routing step</th>
                      <th className="py-1.5 pr-3 text-right">Completed</th>
                      <th className="py-1.5 pr-3 text-right">Median ratio</th>
                      <th className="py-1.5 pr-3 text-right">Current speed factor</th>
                      <th className="py-1.5 pr-3 text-right">Suggested speed factor</th>
                      <th className="py-1.5 text-right">Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--ln)]">
                    {speedSuggestions.items.map((row) => (
                      <tr key={row.id}>
                        <td className="py-1.5 pr-3">
                          <span className="font-num font-semibold">{row.step_code}</span>{' '}
                          <span className="text-[var(--mu)]">{row.routing_step_name}</span>
                        </td>
                        <td className="py-1.5 pr-3 text-right tabular-nums">{row.completed_count}</td>
                        <td className="py-1.5 pr-3 text-right tabular-nums">{row.median_ratio.toFixed(2)}</td>
                        <td className="py-1.5 pr-3 text-right tabular-nums">{row.current_speed_factor.toFixed(2)}</td>
                        <td className="py-1.5 pr-3 text-right tabular-nums font-semibold">{row.suggested_speed_factor.toFixed(2)}</td>
                        <td className="py-1.5 text-right">
                          {speedSuggestions.can_apply && row.apply_allowed ? (
                            <button
                              type="button"
                              disabled={applyingSuggestionId === row.id}
                              onClick={() => handleApplySpeedFactor(row.id)}
                              className="px-2.5 py-1 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold hover:opacity-90 disabled:opacity-50 cursor-pointer"
                            >
                              {applyingSuggestionId === row.id ? 'Applying...' : 'Apply'}
                            </button>
                          ) : row.applied_at ? (
                            <span className="text-[11px] text-[var(--ok)]">Applied</span>
                          ) : (
                            <span className="text-[11px] text-[var(--mu)]">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="mt-2 mb-0 text-[11px] text-[var(--mu)]">
                {speedSuggestions.note} Only the row with the most completed operations shows Apply.
              </p>
            </>
          )}
        </div>
      )}

      <OperationDrawer
        operationId={drawerOpId}
        onClose={() => setDrawerOpId(null)}
        onChanged={() => machineCode && loadView(machineCode)}
      />

      <AutoPlanModal
        open={showAutoPlan}
        defaultScope="machine"
        defaultMachineId={data?.machine.id}
        onClose={() => setShowAutoPlan(false)}
        onApplied={() => machineCode && loadView(machineCode)}
      />

      {/* Record downtime drawer */}
      <Drawer open={showDtDrawer} title="Record downtime" widthClass="max-w-sm" onClose={() => setShowDtDrawer(false)}>
        <form onSubmit={handleRecordDowntime} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Reason</span>
            <select
              value={dtForm.reason}
              onChange={(e) => setDtForm((p) => ({ ...p, reason: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            >
              {['Breakdown', 'Planned maintenance', 'Power cut', 'No operator', 'Other'].map((r) => (
                <option key={r} value={r}>{r}</option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span>Start time</span>
            <input
              type="datetime-local"
              required
              value={dtForm.start_time}
              onChange={(e) => setDtForm((p) => ({ ...p, start_time: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span>End time</span>
            <input
              type="datetime-local"
              required
              value={dtForm.end_time}
              onChange={(e) => setDtForm((p) => ({ ...p, end_time: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <label className="flex flex-col gap-1">
            <span>Note (optional)</span>
            <input
              type="text"
              maxLength={200}
              value={dtForm.note}
              onChange={(e) => setDtForm((p) => ({ ...p, note: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setShowDtDrawer(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button type="submit" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
              Save downtime
            </button>
          </div>
        </form>
      </Drawer>

      {/* Supervisor frozen-window override (R9) */}
      <Drawer
        open={Boolean(frozenPrompt)}
        title="Frozen window approval"
        widthClass="max-w-sm"
        onClose={() => setFrozenPrompt(null)}
      >
        {frozenPrompt && (
          <div className="flex flex-col gap-3 text-xs">
            <p className="m-0 text-[var(--warn)] font-medium">{frozenPrompt.message}</p>
            <label className="flex flex-col gap-1">
              <span>Approval reason (Supervisor only)</span>
              <textarea
                rows={3}
                value={frozenPrompt.reason}
                onChange={(e) => setFrozenPrompt((p) => (p ? { ...p, reason: e.target.value } : null))}
                className="p-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              />
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setFrozenPrompt(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
                Cancel
              </button>
              <button
                type="button"
                disabled={!frozenPrompt.reason.trim()}
                onClick={() =>
                  submitMove(
                    frozenPrompt.operationId,
                    frozenPrompt.machineId,
                    frozenPrompt.plannedStart,
                    frozenPrompt.expectedUpdatedAt,
                    frozenPrompt.reason.trim(),
                  )
                }
                className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer disabled:opacity-50"
              >
                Approve move
              </button>
            </div>
          </div>
        )}
      </Drawer>
    </div>
  );
}
