import { useEffect, useMemo, useState } from 'react';
import { Play, Undo2, Redo2, Lock, Unlock, Plus, GitCompare, Upload, Trash2, Bookmark, ChevronLeft, ChevronRight, Download, Printer, Mail } from 'lucide-react';
import { apiFetch, deleteSavedViewAndRefresh, downloadWithAuth, listSavedViews } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { VirtualGantt, type GanttBar, type GanttRow } from '../components/VirtualGantt';
import { OperationDrawer } from '../components/OperationDrawer';
import { AutoPlanModal } from '../components/AutoPlanModal';
import { Drawer } from '../components/Drawer';
import { loadZone } from '../shared/planning';
import { toIstDateOnly } from '../shared/orders';

interface ScenarioItem {
  id: string;
  name: string;
  is_live: boolean;
  note?: string | null;
}

interface SchedulePayload {
  scenario_id: string;
  from: string;
  days: number;
  machines: Array<{ id: string; code: string; name: string; status: string; machine_group_id: string; group_name: string; is_constraint: boolean }>;
  groups: Array<{ id: string; code: string; name: string; is_constraint: boolean }>;
  departments: Array<{ id: string; code: string; name: string; supervisor_employee_id: string | null }>;
  employees: Array<{ id: string; name: string; department_id: string | null; dept_supervisor_id: string | null; supervisor_name: string | null }>;
  operations: Array<{
    operation_id: string; machine_id: string; planned_start: string; planned_end: string;
    locked: boolean; step_code: string; op_name: string; status: string; order_no: string;
    batch_code: string; item_name: string; customer_name: string; due_date: string; late: boolean;
    material_status: string; assigned_count: number; operators_needed: number; updated_at: string;
    machine_group_id: string; operators: Array<{ id: string; name: string }>;
  }>;
  unscheduled: Array<{
    operation_id: string; order_no: string; customer_name: string; item_name: string;
    op_name: string; step_code: string; machine_group_name: string; planned_minutes: number; due_date: string;
  }>;
  downtime: Array<{ id: string; machine_id: string; reason: string; start_time: string; end_time: string }>;
}

interface DayPlanCellOperation {
  operation_id: string;
  order_no: string;
  batch_code: string;
  item_code: string;
  item_name: string;
  op_name: string;
  step_code: string;
  status: string;
  locked: boolean;
  uom: string;
  day_target_qty: number;
  material_status: string;
  operators: string[];
  time_range: string;
}

interface DayPlanPayload {
  dates: string[];
  rows: Array<{
    machine: { id: string; code: string; name: string; group_name: string; is_constraint: boolean };
    cells: Array<{
      date: string;
      booked_min: number;
      available_min: number;
      load_pct: number;
      zone: 'green' | 'amber' | 'red';
      operations: DayPlanCellOperation[];
    }>;
  }>;
}

interface ShiftPlanPayload {
  date: string;
  shift_code: string;
  shifts: string[];
  prev_shift?: { date: string; shift_code: string };
  next_shift?: { date: string; shift_code: string };
  tiles: {
    machines_in_use: number; operations: number; planned_run_hours: number;
    operators_needed: number; operators_assigned: number; material_short: number; constraint_ops: number;
  };
  cards: Array<{
    machine: { id: string; code: string; name: string; department_name: string | null; supervisor_name?: string | null; is_constraint: boolean };
    operations: Array<{
      operation_id: string; order_no: string; batch_code: string; item_name: string; op_name: string;
      time_in_shift: string; shift_target: number; uom: string; notes: string[]; operators?: string[];
    }>;
    downtime?: Array<{ id: string; reason: string; start_time: string; end_time: string }>;
  }>;
}

interface SavedView {
  id: string;
  name: string;
  definition: { groupBy?: GroupBy; days?: number; viewTab?: ViewTab; showUnscheduled?: boolean };
}

type ViewTab = 'gantt' | 'day' | 'shift';
type GroupBy = 'machine' | 'group' | 'operator' | 'supervisor';

interface MoveEntry {
  operationId: string;
  fromMachineId: string;
  fromStart: string;
  toMachineId: string;
  toStart: string;
}

export function ScheduleBoardPage() {
  const { showToast, canEdit } = useAuth();
  const [viewTab, setViewTab] = useState<ViewTab>('gantt');
  const [groupBy, setGroupBy] = useState<GroupBy>('machine');
  const [fromDate, setFromDate] = useState(() => toIstDateOnly(new Date()));
  const [days, setDays] = useState(7);
  const [shiftCode, setShiftCode] = useState('AUTO');
  const [planDeptId, setPlanDeptId] = useState('');
  const [shiftConstraintOnly, setShiftConstraintOnly] = useState(false);
  const [shiftGroupBy, setShiftGroupBy] = useState<'department' | 'supervisor'>('department');
  const [departments, setDepartments] = useState<Array<{ id: string; code: string; name: string }>>([]);
  const [dayCellDrawer, setDayCellDrawer] = useState<{
    machineCode: string;
    machineName: string;
    date: string;
    load_pct: number;
    booked_min: number;
    available_min: number;
    operations: DayPlanCellOperation[];
  } | null>(null);
  const [showEmailConfirm, setShowEmailConfirm] = useState(false);
  const [showLinks, setShowLinks] = useState(false);
  const [showUnscheduled, setShowUnscheduled] = useState(false);
  const [scenarios, setScenarios] = useState<ScenarioItem[]>([]);
  const [scenarioId, setScenarioId] = useState<string>('');
  const [schedule, setSchedule] = useState<SchedulePayload | null>(null);
  const [dayPlan, setDayPlan] = useState<DayPlanPayload | null>(null);
  const [shiftPlan, setShiftPlan] = useState<ShiftPlanPayload | null>(null);
  const [savedViews, setSavedViews] = useState<SavedView[]>([]);
  const [selectedViewId, setSelectedViewId] = useState('');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [drawerOpId, setDrawerOpId] = useState<string | null>(null);
  const [showAutoPlan, setShowAutoPlan] = useState(false);
  const [showNewScenario, setShowNewScenario] = useState(false);
  const [newScenarioName, setNewScenarioName] = useState('');
  const [compareData, setCompareData] = useState<Record<string, unknown> | null>(null);
  const [showSaveView, setShowSaveView] = useState(false);
  const [newViewName, setNewViewName] = useState('');
  const [undoStack, setUndoStack] = useState<MoveEntry[]>([]);
  const [redoStack, setRedoStack] = useState<MoveEntry[]>([]);

  const activeScenario = useMemo(() => scenarios.find((s) => s.id === scenarioId) || null, [scenarios, scenarioId]);

  const loadScenarios = async () => {
    try {
      const res = await apiFetch<{ items: ScenarioItem[] }>('/api/scenarios');
      setScenarios(res.items || []);
      if (!scenarioId && res.items?.length) {
        const live = res.items.find((s) => s.is_live) || res.items[0];
        setScenarioId(live.id);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load scenarios.', 'error');
    }
  };

  const loadViews = async () => {
    try {
      const items = await listSavedViews<SavedView>('schedule');
      setSavedViews(items);
    } catch {
      // non-fatal
    }
  };

  const loadData = async (targetScenarioId?: string) => {
    const sid = targetScenarioId || scenarioId;
    const qsBase = new URLSearchParams({ from: fromDate, days: String(days) });
    if (sid) qsBase.set('scenario_id', sid);
    if (planDeptId) qsBase.set('department_id', planDeptId);
    try {
      if (viewTab === 'gantt') {
        const res = await apiFetch<SchedulePayload>(`/api/schedule?${qsBase}`);
        setSchedule(res);
      } else if (viewTab === 'day') {
        const res = await apiFetch<DayPlanPayload>(`/api/schedule/day-plan?${qsBase}`);
        setDayPlan(res);
      } else {
        const sq = new URLSearchParams({ date: fromDate, shift_code: shiftCode, group_by: shiftGroupBy });
        if (sid) sq.set('scenario_id', sid);
        if (planDeptId) sq.set('department_id', planDeptId);
        if (shiftConstraintOnly) sq.set('constraint_only', 'true');
        const res = await apiFetch<ShiftPlanPayload>(`/api/schedule/shift-plan?${sq}`);
        setShiftPlan(res);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load schedule.', 'error');
    }
  };

  useEffect(() => {
    loadScenarios();
    loadViews();
    apiFetch<{ items: Array<{ id: string; code: string; name: string }> }>('/api/masters/departments')
      .then((res) => setDepartments(res.items || []))
      .catch(() => {
        // non-blocking
      });
  }, []);

  useEffect(() => {
    loadData();
  }, [viewTab, fromDate, days, shiftCode, scenarioId, planDeptId, shiftConstraintOnly, shiftGroupBy]);

  const ganttContent = useMemo(() => {
    if (!schedule) return { rows: [] as GanttRow[], bars: [] as GanttBar[], dt: [] as Array<{ id: string; rowId: string; startMs: number; endMs: number; reason: string }> };
    let rows: GanttRow[] = [];
    let bars: GanttBar[] = [];
    const dt = schedule.downtime.map((d) => ({
      id: d.id,
      rowId: d.machine_id,
      startMs: new Date(d.start_time).getTime(),
      endMs: new Date(d.end_time).getTime(),
      reason: d.reason,
    }));

    const mkBar = (o: SchedulePayload['operations'][number], rowId: string): GanttBar => ({
      id: o.operation_id,
      rowId,
      startMs: new Date(o.planned_start).getTime(),
      endMs: new Date(o.planned_end).getTime(),
      label: `${o.order_no} · ${o.op_name}`,
      sublabel: `${o.customer_name} · ${o.batch_code}`,
      status: o.status,
      locked: o.locked,
      late: o.late,
      materialShort: o.material_status === 'Short',
      assignedCount: o.assigned_count,
      operatorsNeeded: o.operators_needed,
      orderNo: o.order_no,
      batchCode: o.batch_code,
      dueMs: Date.parse(`${o.due_date}T23:59:00+05:30`),
    });

    if (groupBy === 'machine') {
      rows = schedule.machines.map((m) => ({
        id: m.id,
        label: m.code,
        sublabel: m.name,
        isConstraint: m.is_constraint,
      }));
      bars = schedule.operations.map((o) => mkBar(o, o.machine_id));
    } else if (groupBy === 'group') {
      for (const g of schedule.groups) {
        rows.push({ id: `grp:${g.id}`, label: g.name, isGroupHeader: true, isConstraint: g.is_constraint });
        const gm = schedule.machines.filter((m) => m.machine_group_id === g.id);
        for (const m of gm) rows.push({ id: m.id, label: m.code, sublabel: m.name, isConstraint: m.is_constraint });
      }
      bars = schedule.operations.map((o) => mkBar(o, o.machine_id));
    } else if (groupBy === 'operator') {
      rows = schedule.employees.map((e) => ({ id: `emp:${e.id}`, label: e.name }));
      rows.push({ id: 'emp:unassigned', label: 'Unassigned', sublabel: 'no operator' });
      for (const o of schedule.operations) {
        if (o.operators.length === 0) {
          bars.push(mkBar(o, 'emp:unassigned'));
        } else {
          for (const opEmp of o.operators) {
            bars.push({ ...mkBar(o, `emp:${opEmp.id}`), id: `${o.operation_id}` });
          }
        }
      }
    } else {
      const supMap = new Map<string, string>();
      for (const e of schedule.employees) {
        if (e.dept_supervisor_id) supMap.set(e.dept_supervisor_id, e.supervisor_name || 'Supervisor');
      }
      for (const [id, name] of supMap.entries()) rows.push({ id: `sup:${id}`, label: name });
      rows.push({ id: 'sup:none', label: 'No supervisor assigned' });
      const empToSup = new Map(schedule.employees.map((e) => [e.id, e.dept_supervisor_id]));
      for (const o of schedule.operations) {
        const firstEmp = o.operators[0]?.id;
        const supId = firstEmp ? empToSup.get(firstEmp) : null;
        bars.push(mkBar(o, supId ? `sup:${supId}` : 'sup:none'));
      }
    }
    return { rows, bars, dt: groupBy === 'machine' || groupBy === 'group' ? dt : [] };
  }, [schedule, groupBy]);

  const handleMove = async (bar: GanttBar, targetRowId: string, newStartIso: string) => {
    if (groupBy !== 'machine' && groupBy !== 'group') {
      showToast('Switch grouping to Machine or Machine group to reschedule.', 'error');
      return;
    }
    if (targetRowId.startsWith('grp:')) return;
    const orig = schedule?.operations.find((o) => o.operation_id === bar.id);
    if (!orig) return;
    try {
      await apiFetch(`/api/operations/${bar.id}/schedule`, {
        method: 'PATCH',
        body: JSON.stringify({
          scenario_id: scenarioId || undefined,
          machine_id: targetRowId,
          planned_start: newStartIso,
          expected_updated_at: orig.updated_at,
        }),
      });
      setUndoStack((s) => [...s.slice(-19), { operationId: bar.id, fromMachineId: orig.machine_id, fromStart: orig.planned_start, toMachineId: targetRowId, toStart: newStartIso }]);
      setRedoStack([]);
      showToast('Moved operation.');
      await loadData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Move blocked.', 'error');
    }
  };

  const handleUndo = async () => {
    const last = undoStack[undoStack.length - 1];
    if (!last) return;
    try {
      await apiFetch(`/api/operations/${last.operationId}/schedule`, {
        method: 'PATCH',
        body: JSON.stringify({ scenario_id: scenarioId || undefined, machine_id: last.fromMachineId, planned_start: last.fromStart }),
      });
      setUndoStack((s) => s.slice(0, -1));
      setRedoStack((r) => [...r, last]);
      showToast('Undid last move.');
      await loadData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Undo failed.', 'error');
    }
  };

  const handleRedo = async () => {
    const next = redoStack[redoStack.length - 1];
    if (!next) return;
    try {
      await apiFetch(`/api/operations/${next.operationId}/schedule`, {
        method: 'PATCH',
        body: JSON.stringify({ scenario_id: scenarioId || undefined, machine_id: next.toMachineId, planned_start: next.toStart }),
      });
      setRedoStack((r) => r.slice(0, -1));
      setUndoStack((s) => [...s, next]);
      showToast('Redid move.');
      await loadData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Redo failed.', 'error');
    }
  };

  const handleBulkLock = async (locked: boolean) => {
    if (selectedIds.size === 0) return;
    try {
      await apiFetch('/api/operations/bulk-lock', {
        method: 'POST',
        body: JSON.stringify({ scenario_id: scenarioId || undefined, operation_ids: Array.from(selectedIds), locked }),
      });
      showToast(`${locked ? 'Locked' : 'Unlocked'} ${selectedIds.size} operation(s).`);
      await loadData();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Bulk lock failed.', 'error');
    }
  };

  const handleCreateScenario = async () => {
    if (newScenarioName.trim().length < 2) return;
    try {
      const res = await apiFetch<{ item: ScenarioItem }>('/api/scenarios', {
        method: 'POST',
        body: JSON.stringify({ name: newScenarioName.trim(), based_on_scenario_id: scenarioId || undefined }),
      });
      setShowNewScenario(false);
      setNewScenarioName('');
      await loadScenarios();
      setScenarioId(res.item.id);
      showToast(`Scenario "${res.item.name}" created.`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to create scenario.', 'error');
    }
  };

  const handleCompare = async () => {
    if (!scenarioId || activeScenario?.is_live) return;
    try {
      const res = await apiFetch<Record<string, unknown>>(`/api/scenarios/${scenarioId}/compare`);
      setCompareData(res);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Compare failed.', 'error');
    }
  };

  const handlePublish = async (mode: 'keep_live' | 'overwrite') => {
    if (!scenarioId || activeScenario?.is_live) return;
    try {
      await apiFetch(`/api/scenarios/${scenarioId}/publish`, { method: 'POST', body: JSON.stringify({ mode }) });
      showToast('Scenario published to Live.');
      setCompareData(null);
      await loadScenarios();
      const live = scenarios.find((s) => s.is_live);
      if (live) setScenarioId(live.id);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Publish failed.', 'error');
    }
  };

  const handleDiscardScenario = async () => {
    if (!scenarioId || activeScenario?.is_live) return;
    try {
      await apiFetch(`/api/scenarios/${scenarioId}`, { method: 'DELETE' });
      showToast('Scenario discarded.');
      const live = scenarios.find((s) => s.is_live);
      setScenarioId(live?.id || '');
      await loadScenarios();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Discard failed.', 'error');
    }
  };

  const handleSaveView = async () => {
    if (!newViewName.trim()) return;
    try {
      await apiFetch('/api/saved-views', {
        method: 'POST',
        body: JSON.stringify({
          name: newViewName.trim(),
          kind: 'schedule',
          definition: { groupBy, days, viewTab, showUnscheduled },
        }),
      });
      setNewViewName('');
      setShowSaveView(false);
      showToast('View saved.');
      await loadViews();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to save view.', 'error');
    }
  };

  const handleDeleteView = async (id: string) => {
    if (!id) return;
    try {
      const refreshed = await deleteSavedViewAndRefresh<SavedView>(id, 'schedule');
      setSavedViews(refreshed);
      setSelectedViewId('');
      showToast('Saved view deleted.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to delete view.', 'error');
    }
  };

  const windowStartMs = Date.parse(`${fromDate}T00:00:00+05:30`);
  const windowEndMs = windowStartMs + days * 86_400_000;
  const editable = canEdit('schedule_board');

  return (
    <div className="flex flex-col gap-3">
      {/* Toolbar */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md px-3 py-2 flex flex-wrap items-center gap-2 text-xs">
        <div className="flex border border-[var(--ln)] rounded overflow-hidden">
          {([['gantt', 'Gantt'], ['day', 'Day plan'], ['shift', 'Shift plan']] as const).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setViewTab(k)}
              className={`px-2.5 py-1.5 cursor-pointer ${viewTab === k ? 'bg-[var(--ac)] text-[var(--ac-ink)] font-semibold' : 'bg-[var(--sf)] hover:bg-[var(--muted-bg)]'}`}
            >
              {label}
            </button>
          ))}
        </div>

        <select
          value={scenarioId}
          onChange={(e) => setScenarioId(e.target.value)}
          className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] font-medium"
        >
          {scenarios.map((s) => (
            <option key={s.id} value={s.id}>{s.is_live ? `Live: ${s.name}` : `Scenario: ${s.name}`}</option>
          ))}
        </select>

        {editable && (
          <>
            <button type="button" onClick={() => setShowNewScenario(true)} className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer">
              <Plus className="w-3.5 h-3.5" /> New scenario
            </button>
            {activeScenario && !activeScenario.is_live && (
              <>
                <button type="button" onClick={handleCompare} className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer">
                  <GitCompare className="w-3.5 h-3.5" /> Compare
                </button>
                <button type="button" onClick={() => handlePublish('keep_live')} className="h-8 px-2 border border-[var(--ok)] text-[var(--ok)] rounded hover:bg-[var(--ok-bg)] inline-flex items-center gap-1 cursor-pointer">
                  <Upload className="w-3.5 h-3.5" /> Publish
                </button>
                <button type="button" onClick={handleDiscardScenario} className="h-8 px-2 border border-[var(--bad)] text-[var(--bad)] rounded hover:bg-[var(--bad-bg)] inline-flex items-center gap-1 cursor-pointer">
                  <Trash2 className="w-3.5 h-3.5" /> Discard
                </button>
              </>
            )}
          </>
        )}

        <input type="date" value={fromDate} onChange={(e) => setFromDate(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />

        {viewTab !== 'shift' ? (
          <select value={days} onChange={(e) => setDays(Number(e.target.value))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value={1}>Day</option>
            <option value={3}>3 days</option>
            <option value={7}>Week</option>
            <option value={14}>2 weeks</option>
            <option value={28}>4 weeks</option>
          </select>
        ) : (
          <div className="flex items-center gap-1">
            {shiftPlan?.prev_shift && (
              <button
                type="button"
                title="Previous shift"
                onClick={() => {
                  setFromDate(shiftPlan.prev_shift!.date);
                  setShiftCode(shiftPlan.prev_shift!.shift_code);
                }}
                className="h-8 px-1.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
            )}
            <select value={shiftCode === 'AUTO' ? (shiftPlan?.shift_code || 'ALL') : shiftCode} onChange={(e) => setShiftCode(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
              <option value="ALL">All shifts</option>
              {(shiftPlan?.shifts || []).map((sh) => <option key={sh} value={sh}>Shift {sh}</option>)}
            </select>
            {shiftPlan?.next_shift && (
              <button
                type="button"
                title="Next shift"
                onClick={() => {
                  setFromDate(shiftPlan.next_shift!.date);
                  setShiftCode(shiftPlan.next_shift!.shift_code);
                }}
                className="h-8 px-1.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}

        {viewTab !== 'gantt' && (
          <select value={planDeptId} onChange={(e) => setPlanDeptId(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All departments</option>
            {departments.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
          </select>
        )}

        {viewTab === 'day' && (
          <>
            <button
              type="button"
              onClick={() => {
                const qs = new URLSearchParams({ from: fromDate, days: String(days), format: 'csv' });
                if (scenarioId) qs.set('scenario_id', scenarioId);
                if (planDeptId) qs.set('department_id', planDeptId);
                downloadWithAuth(`/api/schedule/day-plan?${qs}`, `day-plan-${fromDate}.csv`)
                  .catch((err) => showToast(err instanceof Error ? err.message : 'Download failed.', 'error'));
              }}
              className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> Export CSV
            </button>
            <button
              type="button"
              onClick={() => {
                const qs = new URLSearchParams({ from: fromDate, days: String(days), format: 'pdf' });
                if (scenarioId) qs.set('scenario_id', scenarioId);
                if (planDeptId) qs.set('department_id', planDeptId);
                downloadWithAuth(`/api/schedule/day-plan?${qs}`, `day-plan-${fromDate}.pdf`)
                  .catch((err) => showToast(err instanceof Error ? err.message : 'Download failed.', 'error'));
              }}
              className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" /> Print
            </button>
          </>
        )}

        {viewTab === 'shift' && (
          <>
            <label className="inline-flex items-center gap-1 cursor-pointer">
              <input type="checkbox" checked={shiftConstraintOnly} onChange={(e) => setShiftConstraintOnly(e.target.checked)} />
              Constraint only
            </label>
            <select value={shiftGroupBy} onChange={(e) => setShiftGroupBy(e.target.value as 'department' | 'supervisor')} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
              <option value="department">Group: Department</option>
              <option value="supervisor">Group: Supervisor</option>
            </select>
            <button
              type="button"
              onClick={() => {
                const effShift = shiftCode === 'AUTO' ? (shiftPlan?.shift_code || 'ALL') : shiftCode;
                const sq = new URLSearchParams({ date: fromDate, shift_code: effShift, group_by: shiftGroupBy, format: 'csv' });
                if (scenarioId) sq.set('scenario_id', scenarioId);
                if (planDeptId) sq.set('department_id', planDeptId);
                if (shiftConstraintOnly) sq.set('constraint_only', 'true');
                downloadWithAuth(`/api/schedule/shift-plan?${sq}`, `shift-plan-${fromDate}-${effShift}.csv`)
                  .catch((err) => showToast(err instanceof Error ? err.message : 'Download failed.', 'error'));
              }}
              className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Download className="w-3.5 h-3.5" /> Export CSV
            </button>
            <button
              type="button"
              onClick={() => {
                const effShift = shiftCode === 'AUTO' ? (shiftPlan?.shift_code || 'ALL') : shiftCode;
                const sq = new URLSearchParams({ date: fromDate, shift_code: effShift, group_by: shiftGroupBy, format: 'pdf' });
                if (scenarioId) sq.set('scenario_id', scenarioId);
                if (planDeptId) sq.set('department_id', planDeptId);
                if (shiftConstraintOnly) sq.set('constraint_only', 'true');
                downloadWithAuth(`/api/schedule/shift-plan?${sq}`, `shift-plan-${fromDate}-${effShift}.pdf`)
                  .catch((err) => showToast(err instanceof Error ? err.message : 'Download failed.', 'error'));
              }}
              className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
            >
              <Printer className="w-3.5 h-3.5" /> Print
            </button>
            {canEdit('shift_plan') && (
              <button
                type="button"
                onClick={() => setShowEmailConfirm(true)}
                className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <Mail className="w-3.5 h-3.5" /> Email to supervisors
              </button>
            )}
          </>
        )}

        {viewTab === 'gantt' && (
          <>
            <select value={groupBy} onChange={(e) => setGroupBy(e.target.value as GroupBy)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
              <option value="machine">Group: Machine</option>
              <option value="group">Group: Machine group</option>
              <option value="operator">Group: Operator</option>
              <option value="supervisor">Group: Supervisor</option>
            </select>
            <label className="inline-flex items-center gap-1 cursor-pointer">
              <input type="checkbox" checked={showLinks} onChange={(e) => setShowLinks(e.target.checked)} />
              Links
            </label>
            <button type="button" onClick={() => setShowUnscheduled((v) => !v)} className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer">
              Unscheduled ({schedule?.unscheduled.length ?? 0})
            </button>
          </>
        )}

        <div className="ml-auto flex items-center gap-1.5">
          {savedViews.length > 0 && (
            <>
              <select
                value={selectedViewId}
                onChange={(e) => {
                  const id = e.target.value;
                  setSelectedViewId(id);
                  const v = savedViews.find((x) => x.id === id);
                  if (!v) return;
                  if (v.definition.viewTab) setViewTab(v.definition.viewTab);
                  if (v.definition.groupBy) setGroupBy(v.definition.groupBy);
                  if (v.definition.days) setDays(v.definition.days);
                  if (typeof v.definition.showUnscheduled === 'boolean') setShowUnscheduled(v.definition.showUnscheduled);
                }}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="">Saved views...</option>
                {savedViews.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
              </select>
              {selectedViewId && (
                <button
                  type="button"
                  onClick={() => handleDeleteView(selectedViewId)}
                  title="Delete selected saved view"
                  className="h-8 px-2 border border-[var(--bad)] text-[var(--bad)] rounded hover:bg-[var(--bad-bg)] cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              )}
            </>
          )}
          <button type="button" onClick={() => setShowSaveView(true)} title="Save view" className="h-8 px-2 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer">
            <Bookmark className="w-3.5 h-3.5" />
          </button>
          {editable && viewTab === 'gantt' && (
            <>
              <button type="button" disabled={undoStack.length === 0} onClick={handleUndo} title="Undo move" className="h-8 px-2 border border-[var(--ln)] rounded disabled:opacity-40 cursor-pointer">
                <Undo2 className="w-3.5 h-3.5" />
              </button>
              <button type="button" disabled={redoStack.length === 0} onClick={handleRedo} title="Redo move" className="h-8 px-2 border border-[var(--ln)] rounded disabled:opacity-40 cursor-pointer">
                <Redo2 className="w-3.5 h-3.5" />
              </button>
              {selectedIds.size > 0 && (
                <>
                  <button type="button" onClick={() => handleBulkLock(true)} className="h-8 px-2 border border-[var(--ln)] rounded inline-flex items-center gap-1 cursor-pointer">
                    <Lock className="w-3.5 h-3.5" /> Lock ({selectedIds.size})
                  </button>
                  <button type="button" onClick={() => handleBulkLock(false)} className="h-8 px-2 border border-[var(--ln)] rounded inline-flex items-center gap-1 cursor-pointer">
                    <Unlock className="w-3.5 h-3.5" />
                  </button>
                </>
              )}
            </>
          )}
          {canEdit('planning_actions') && (
            <button
              type="button"
              onClick={() => setShowAutoPlan(true)}
              className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Play className="w-3.5 h-3.5" /> Auto-plan all
            </button>
          )}
        </div>
      </div>

      {/* Main view */}
      {viewTab === 'gantt' && (
        <div className="flex gap-3">
          <div className="flex-1 min-w-0">
            <VirtualGantt
              rows={ganttContent.rows}
              bars={ganttContent.bars}
              downtime={ganttContent.dt}
              windowStartMs={windowStartMs}
              windowEndMs={windowEndMs}
              pxPerHour={days <= 1 ? 48 : days <= 3 ? 28 : days <= 7 ? 16 : 10}
              heightPx={560}
              selectedIds={selectedIds}
              showLinks={showLinks}
              readOnly={!editable}
              onSelectBar={(bar, multi) => {
                setSelectedIds((prev) => {
                  if (!multi) return new Set([bar.id]);
                  const next = new Set(prev);
                  if (next.has(bar.id)) next.delete(bar.id);
                  else next.add(bar.id);
                  return next;
                });
              }}
              onDoubleClickBar={(bar) => setDrawerOpId(bar.id)}
              onDropBar={handleMove}
            />
          </div>

          {showUnscheduled && (
            <div className="w-72 shrink-0 bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 max-h-[560px] overflow-y-auto text-xs">
              <div className="font-semibold mb-2">Unscheduled ({schedule?.unscheduled.length ?? 0})</div>
              {!schedule?.unscheduled.length ? (
                <p className="text-[var(--mu)] m-0">No unscheduled operations waiting.</p>
              ) : (
                <ul className="divide-y divide-[var(--ln)]">
                  {schedule.unscheduled.map((u) => (
                    <li key={u.operation_id} className="py-2 cursor-pointer hover:bg-[var(--sf-2)] px-1 rounded" onClick={() => setDrawerOpId(u.operation_id)}>
                      <div className="font-num font-semibold">{u.order_no} · {u.step_code}</div>
                      <div className="truncate">{u.op_name}</div>
                      <div className="text-[11px] text-[var(--mu)]">{u.machine_group_name} · {u.planned_minutes}m · Due {String(u.due_date).slice(0, 10)}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}

      {viewTab === 'day' && dayPlan && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2.5 py-2 sticky left-0 bg-[var(--sf-2)] border-r border-[var(--ln)]">Machine</th>
                {dayPlan.dates.map((d) => <th key={d} className="px-2.5 py-2 tabular-nums whitespace-nowrap">{d}</th>)}
              </tr>
            </thead>
            <tbody>
              {dayPlan.rows.length === 0 ? (
                <tr><td colSpan={dayPlan.dates.length + 1} className="p-6 text-center text-[var(--mu)]">No machines found.</td></tr>
              ) : (
                dayPlan.rows.map((r) => (
                  <tr key={r.machine.id} className="border-b border-[var(--ln)]/70">
                    <td className="px-2.5 py-2 sticky left-0 bg-[var(--sf)] border-r border-[var(--ln)] whitespace-nowrap">
                      <div className="font-num font-semibold">{r.machine.code}</div>
                      <div className="text-[11px] text-[var(--mu)]">{r.machine.group_name}</div>
                    </td>
                    {r.cells.map((c) => {
                      const z = loadZone(c.load_pct);
                      return (
                        <td
                          key={c.date}
                          onClick={() =>
                            setDayCellDrawer({
                              machineCode: r.machine.code,
                              machineName: r.machine.name,
                              date: c.date,
                              load_pct: c.load_pct,
                              booked_min: c.booked_min,
                              available_min: c.available_min,
                              operations: c.operations,
                            })
                          }
                          className="px-2 py-1.5 align-top min-w-[120px] border-r border-[var(--ln)]/40 hover:bg-[var(--sf-2)] cursor-pointer"
                        >
                          <div className={`text-[11px] font-semibold tabular-nums ${z === 'red' ? 'text-[var(--bad)]' : z === 'amber' ? 'text-[var(--warn)]' : 'text-[var(--ok)]'}`}>
                            {c.load_pct}% ({c.booked_min}/{c.available_min}m)
                          </div>
                          {c.operations.slice(0, 3).map((o) => (
                            <button
                              key={o.operation_id}
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                setDrawerOpId(o.operation_id);
                              }}
                              className="block w-full text-left text-[10px] truncate mt-0.5 px-1 py-0.5 bg-[var(--sf-2)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                            >
                              {o.order_no} · {o.op_name}
                            </button>
                          ))}
                          {c.operations.length > 3 && <div className="text-[10px] text-[var(--mu)] mt-0.5">+{c.operations.length - 3} more</div>}
                        </td>
                      );
                    })}
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {viewTab === 'shift' && shiftPlan && (
        <div className="flex flex-col gap-3">
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2 text-xs">
            {[
              ['Machines used', shiftPlan.tiles.machines_in_use],
              ['Operations', shiftPlan.tiles.operations],
              ['Planned hrs', shiftPlan.tiles.planned_run_hours],
              ['Ops needed', shiftPlan.tiles.operators_needed],
              ['Ops assigned', shiftPlan.tiles.operators_assigned],
              ['Mat short', shiftPlan.tiles.material_short],
              ['Constraint ops', shiftPlan.tiles.constraint_ops],
            ].map(([label, val]) => (
              <div key={String(label)} className="p-2.5 bg-[var(--sf)] border border-[var(--ln)] rounded">
                <div className="text-[var(--mu)]">{label}</div>
                <div className="font-bold text-sm tabular-nums mt-0.5">{val}</div>
              </div>
            ))}
          </div>
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            {shiftPlan.cards.filter((c) => c.operations.length > 0 || (c.downtime && c.downtime.length > 0)).length === 0 ? (
              <div className="col-span-full p-8 bg-[var(--sf)] border border-[var(--ln)] rounded-md text-center text-[var(--mu)]">
                No operations scheduled in this shift window.
              </div>
            ) : (
              shiftPlan.cards.filter((c) => c.operations.length > 0 || (c.downtime && c.downtime.length > 0)).map((card) => (
                <div key={card.machine.id} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                  <div className="flex items-center justify-between border-b border-[var(--ln)] pb-1.5 mb-2">
                    <div>
                      <span className="font-num font-bold">{card.machine.code} — {card.machine.name}</span>
                      <span className="text-[11px] text-[var(--mu)] ml-2">
                        {card.machine.department_name || 'Unassigned'}{card.machine.supervisor_name ? ` · ${card.machine.supervisor_name}` : ''}
                      </span>
                    </div>
                    {card.machine.is_constraint && <span className="px-1.5 py-0.5 text-[10px] font-semibold bg-[var(--warn-bg)] text-[var(--warn)] rounded">Constraint</span>}
                  </div>
                  {card.downtime && card.downtime.length > 0 && (
                    <div className="mb-2 space-y-1">
                      {card.downtime.map((d) => (
                        <div key={d.id} className="px-2 py-1 rounded bg-[var(--bad-bg)] text-[var(--bad)] text-[11px]">
                          Downtime: {d.reason}
                        </div>
                      ))}
                    </div>
                  )}
                  <ul className="divide-y divide-[var(--ln)]/60">
                    {card.operations.map((o) => (
                      <li key={o.operation_id} className="py-1.5 cursor-pointer hover:bg-[var(--sf-2)] px-1 rounded" onClick={() => setDrawerOpId(o.operation_id)}>
                        <div className="flex justify-between">
                          <span className="font-medium">{o.order_no} ({o.batch_code}) · {o.op_name}</span>
                          <span className="tabular-nums text-[var(--mu)]">{o.time_in_shift}</span>
                        </div>
                        <div className="flex flex-wrap justify-between gap-2 text-[11px] text-[var(--mu)] mt-0.5">
                          <span>Target: <strong className="text-[var(--ink)]">{o.shift_target} {o.uom}</strong></span>
                          {o.operators && o.operators.length > 0 && <span>Ops: {o.operators.join(', ')}</span>}
                          {o.notes.length > 0 && <span className="text-[var(--warn)]">{o.notes.join(' · ')}</span>}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      <OperationDrawer operationId={drawerOpId} scenarioId={scenarioId || undefined} onClose={() => setDrawerOpId(null)} onChanged={() => loadData()} />

      <AutoPlanModal
        open={showAutoPlan}
        scenarioId={scenarioId || undefined}
        defaultScope="all"
        onClose={() => setShowAutoPlan(false)}
        onApplied={(targetId) => {
          setScenarioId(targetId);
          loadScenarios();
          loadData(targetId);
        }}
      />

      <Drawer open={showNewScenario} title="New scenario" widthClass="max-w-sm" onClose={() => setShowNewScenario(false)}>
        <div className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Scenario name (2–40 chars)</span>
            <input type="text" maxLength={40} value={newScenarioName} onChange={(e) => setNewScenarioName(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          <p className="m-0 text-[var(--mu)]">Creates a copy of the currently selected plan. Up to 5 active scenarios allowed.</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowNewScenario(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
            <button type="button" onClick={handleCreateScenario} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Create</button>
          </div>
        </div>
      </Drawer>

      <Drawer open={showSaveView} title="Save current view" widthClass="max-w-sm" onClose={() => setShowSaveView(false)}>
        <div className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>View name</span>
            <input type="text" maxLength={80} value={newViewName} onChange={(e) => setNewViewName(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowSaveView(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
            <button type="button" onClick={handleSaveView} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Save</button>
          </div>
        </div>
      </Drawer>

      <Drawer open={Boolean(compareData)} title="Compare scenario with Live" widthClass="max-w-md" onClose={() => setCompareData(null)}>
        {compareData && (
          <div className="flex flex-col gap-3 text-xs">
            <pre className="p-2.5 bg-[var(--sf-2)] border border-[var(--ln)] rounded overflow-x-auto text-[11px] m-0">
              {JSON.stringify(compareData, null, 2)}
            </pre>
            {editable && (
              <div className="flex justify-end gap-2">
                <button type="button" onClick={() => handlePublish('keep_live')} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Publish (keep locked live)</button>
                <button type="button" onClick={() => handlePublish('overwrite')} className="px-3 py-1.5 border border-[var(--bad)] text-[var(--bad)] rounded cursor-pointer">Overwrite all</button>
              </div>
            )}
          </div>
        )}
      </Drawer>
      {/* 520px Day Drawer (Section 27.4) */}
      <Drawer
        open={Boolean(dayCellDrawer)}
        title={dayCellDrawer ? `${dayCellDrawer.machineCode} (${dayCellDrawer.machineName}) · ${dayCellDrawer.date}` : 'Day Plan'}
        widthClass="max-w-[520px]"
        onClose={() => setDayCellDrawer(null)}
      >
        {dayCellDrawer && (
          <div className="flex flex-col gap-3 text-xs">
            <div className="text-[var(--mu)]">
              Load: <strong className="text-[var(--ink)]">{dayCellDrawer.load_pct}%</strong> ({dayCellDrawer.booked_min}/{dayCellDrawer.available_min} min)
            </div>
            {dayCellDrawer.operations.length === 0 ? (
              <div className="p-4 text-center text-[var(--mu)] border border-[var(--ln)] rounded">No operations scheduled on this day.</div>
            ) : (
              <table className="w-full border-collapse">
                <thead>
                  <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2 py-1.5">Time</th>
                    <th className="px-2 py-1.5">Order / Batch</th>
                    <th className="px-2 py-1.5">Operation</th>
                    <th className="px-2 py-1.5">Operators</th>
                    <th className="px-2 py-1.5 text-right">Target</th>
                    <th className="px-2 py-1.5">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {dayCellDrawer.operations.map((o) => (
                    <tr
                      key={o.operation_id}
                      onClick={() => {
                        setDayCellDrawer(null);
                        setDrawerOpId(o.operation_id);
                      }}
                      className="border-b border-[var(--ln)]/60 hover:bg-[var(--sf-2)] cursor-pointer"
                    >
                      <td className="px-2 py-1.5 tabular-nums whitespace-nowrap">{o.time_range}</td>
                      <td className="px-2 py-1.5 font-num">{o.order_no} · {o.batch_code}</td>
                      <td className="px-2 py-1.5">
                        <div>{o.step_code} {o.op_name}</div>
                        <div className="text-[10px] text-[var(--mu)]">{o.item_name} · Mat: {o.material_status}</div>
                      </td>
                      <td className="px-2 py-1.5">{o.operators.length > 0 ? o.operators.join(', ') : '—'}</td>
                      <td className="px-2 py-1.5 text-right tabular-nums">{o.day_target_qty} {o.uom}</td>
                      <td className="px-2 py-1.5">{o.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        )}
      </Drawer>

      {/* Email Shift Plan Confirmation */}
      <Drawer open={showEmailConfirm} title="Email shift plan to supervisors" widthClass="max-w-sm" onClose={() => setShowEmailConfirm(false)}>
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0 text-[var(--mu)]">
            Send shift plan for <strong>{shiftPlan?.date || fromDate}</strong> (<strong>{shiftPlan?.shift_code || shiftCode}</strong>) to active department supervisors?
          </p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowEmailConfirm(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
            <button
              type="button"
              onClick={async () => {
                try {
                  const res = await apiFetch<{ toast: string }>('/api/schedule/shift-plan/email', {
                    method: 'POST',
                    body: JSON.stringify({ date: shiftPlan?.date || fromDate, shift_code: shiftPlan?.shift_code || shiftCode }),
                  });
                  setShowEmailConfirm(false);
                  showToast(res.toast);
                } catch (err) {
                  showToast(err instanceof Error ? err.message : 'Unable to send shift plan emails.', 'error');
                }
              }}
              className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer"
            >
              Send emails
            </button>
          </div>
        </div>
      </Drawer>
    </div>
  );
}
