import { useEffect, useMemo, useState } from 'react';
import { Download, Plus, RefreshCw, Trash2, UserCheck, Users } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Drawer } from '../components/Drawer';
import { toIstDateOnly } from '../shared/orders';
import { formatIstDateTimeShort } from '../shared/planning';
import type {
  LeaveRecordRow,
  PeopleLoadRow,
  PeopleRosterResponse,
  PoolAdjustmentRow,
  PoolHeadcountCell,
} from '../shared/apiTypes';

type TabKey = 'roster' | 'skills' | 'leave' | 'load' | 'pools';

interface RefItem {
  id: string;
  code?: string;
  name: string;
  shifts?: Array<{ shift_code: string }>;
}

interface SkillsMatrixPayload {
  skills: Array<{ id: string; code: string; name: string }>;
  rows: Array<{
    employee_id: string;
    code: string;
    name: string;
    division_name: string | null;
    levels: Record<string, number | null>;
    skills_held: number;
  }>;
  spof_counts: Array<{
    skill_id: string;
    code: string;
    count_level_2_plus: number;
    single_point_of_failure: boolean;
  }>;
}

interface PoolsPayload {
  mode: 'Pool' | 'Named';
  cells: PoolHeadcountCell[];
  adjustments: PoolAdjustmentRow[];
  strip: Array<{
    date: string;
    shift_code: string;
    skill_code: string;
    capacity: number;
    booked: number;
    over: boolean;
  }>;
}

interface ReplacementSuggestion {
  assignment_id: string;
  operation_id: string;
  op_name: string;
  machine_name: string;
  planned_start: string;
  planned_end: string;
  replacement_id: string | null;
  replacement_name: string;
}

export function PeoplePage() {
  const { showToast, canEdit } = useAuth();
  const canEditPeople = canEdit('people');
  const canEditLeave = canEdit('leave_entry');

  const [mode, setMode] = useState<'Pool' | 'Named'>('Pool');
  const [tab, setTab] = useState<TabKey>('pools');
  const [loading, setLoading] = useState(false);

  // Reference lists for filters & forms
  const [divisions, setDivisions] = useState<RefItem[]>([]);
  const [skills, setSkills] = useState<RefItem[]>([]);
  const [employeesRef, setEmployeesRef] = useState<RefItem[]>([]);
  const [calendars, setCalendars] = useState<RefItem[]>([]);

  // Roster state (Named mode)
  const [rosterFrom, setRosterFrom] = useState(() => toIstDateOnly(new Date()));
  const [rosterDays, setRosterDays] = useState(7);
  const [rosterDiv, setRosterDiv] = useState('');
  const [rosterSkill, setRosterSkill] = useState('');
  const [rosterOnlyFree, setRosterOnlyFree] = useState(false);
  const [roster, setRoster] = useState<PeopleRosterResponse | null>(null);
  const [reassignTarget, setReassignTarget] = useState<{
    assignment_id: string;
    from_name: string;
    op_name: string;
    to_employee_id: string;
  } | null>(null);

  // Skills matrix state (Named mode)
  const [matrix, setMatrix] = useState<SkillsMatrixPayload | null>(null);
  const [skillPopover, setSkillPopover] = useState<{
    employee_id: string;
    employee_name: string;
    skill_id: string;
    skill_code: string;
    level: number | null;
  } | null>(null);

  // Leave state (Named mode)
  const [leaves, setLeaves] = useState<LeaveRecordRow[]>([]);
  const [showLeaveDrawer, setShowLeaveDrawer] = useState(false);
  const [editingLeave, setEditingLeave] = useState<LeaveRecordRow | null>(null);
  const [leaveForm, setLeaveForm] = useState({
    employee_id: '',
    from_date: toIstDateOnly(new Date()),
    to_date: toIstDateOnly(new Date()),
    leave_type: 'Planned leave' as 'Planned leave' | 'Sick' | 'Absent',
    note: '',
  });
  const [replacementLeaveId, setReplacementLeaveId] = useState<string | null>(null);
  const [replacements, setReplacements] = useState<ReplacementSuggestion[]>([]);

  // Load state
  const [loadDays, setLoadDays] = useState(7);
  const [loadDiv, setLoadDiv] = useState('');
  const [loadSkill, setLoadSkill] = useState('');
  const [loadRows, setLoadRows] = useState<PeopleLoadRow[]>([]);
  const [avgLoadPct, setAvgLoadPct] = useState(0);

  // Pools state (Pool mode)
  const [pools, setPools] = useState<PoolsPayload | null>(null);
  const [newHeadcount, setNewHeadcount] = useState({
    calendar_id: '',
    shift_code: '',
    skill_id: '',
    headcount: '0',
  });
  const [adjForm, setAdjForm] = useState({
    adj_date: toIstDateOnly(new Date()),
    shift_code: '',
    skill_id: '',
    reduce_by: '1',
    reason: '',
  });

  const loadRefs = async () => {
    const [d, s, e, c] = await Promise.all([
      apiFetch<{ items: RefItem[] }>('/api/masters/divisions').catch(() => ({ items: [] })),
      apiFetch<{ items: RefItem[] }>('/api/masters/skills').catch(() => ({ items: [] })),
      apiFetch<{ items: RefItem[] }>('/api/masters/employees').catch(() => ({ items: [] })),
      apiFetch<{ items: RefItem[] }>('/api/masters/calendars').catch(() => ({ items: [] })),
    ]);
    setDivisions(d.items || []);
    setSkills(s.items || []);
    setEmployeesRef(e.items || []);
    setCalendars(c.items || []);
    const firstShift = c.items?.[0]?.shifts?.[0]?.shift_code || '';
    if (!newHeadcount.calendar_id && c.items?.[0]?.id) {
      setNewHeadcount((prev) => ({
        ...prev,
        calendar_id: c.items[0].id,
        shift_code: prev.shift_code || firstShift,
      }));
    } else if (!newHeadcount.shift_code && firstShift) {
      setNewHeadcount((prev) => ({ ...prev, shift_code: firstShift }));
    }
    if (!newHeadcount.skill_id && s.items?.[0]?.id) {
      setNewHeadcount((prev) => ({ ...prev, skill_id: s.items[0].id }));
    }
    if (!adjForm.skill_id && s.items?.[0]?.id) {
      setAdjForm((prev) => ({ ...prev, skill_id: s.items[0].id, shift_code: prev.shift_code || firstShift }));
    } else if (!adjForm.shift_code && firstShift) {
      setAdjForm((prev) => ({ ...prev, shift_code: firstShift }));
    }
    if (!leaveForm.employee_id && e.items?.[0]?.id) {
      setLeaveForm((prev) => ({ ...prev, employee_id: e.items[0].id }));
    }
  };

  const loadMode = async () => {
    try {
      const res = await apiFetch<{ mode: 'Pool' | 'Named' }>('/api/people/mode');
      setMode(res.mode);
      setTab((cur) => {
        if (res.mode === 'Pool' && (cur === 'roster' || cur === 'skills' || cur === 'leave')) {
          return 'pools';
        }
        if (res.mode === 'Named' && cur === 'pools') {
          return 'roster';
        }
        return cur;
      });
    } catch {
      // keep default
    }
  };

  const loadTabData = async (activeTab: TabKey) => {
    setLoading(true);
    try {
      if (activeTab === 'roster') {
        const p = new URLSearchParams({
          from: rosterFrom,
          days: String(rosterDays),
          ...(rosterDiv ? { division_id: rosterDiv } : {}),
          ...(rosterSkill ? { skill_id: rosterSkill } : {}),
          ...(rosterOnlyFree ? { only_free: 'true' } : {}),
        });
        const res = await apiFetch<PeopleRosterResponse>(`/api/people/roster?${p.toString()}`);
        setRoster(res);
      } else if (activeTab === 'skills') {
        const res = await apiFetch<SkillsMatrixPayload>('/api/people/skills-matrix');
        setMatrix(res);
      } else if (activeTab === 'leave') {
        const res = await apiFetch<{ items: LeaveRecordRow[] }>('/api/people/leaves');
        setLeaves(res.items || []);
      } else if (activeTab === 'load') {
        const p = new URLSearchParams({
          days: String(loadDays),
          ...(loadDiv ? { division_id: loadDiv } : {}),
          ...(loadSkill ? { skill_id: loadSkill } : {}),
        });
        const res = await apiFetch<{ rows: PeopleLoadRow[]; average_load_pct: number }>(`/api/people/load?${p.toString()}`);
        setLoadRows(res.rows || []);
        setAvgLoadPct(res.average_load_pct || 0);
      } else if (activeTab === 'pools') {
        const res = await apiFetch<PoolsPayload>('/api/people/pools');
        setPools(res);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load people data.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadRefs();
    loadMode();
  }, []);

  useEffect(() => {
    loadTabData(tab);
  }, [tab, rosterFrom, rosterDays, rosterDiv, rosterSkill, rosterOnlyFree, loadDays, loadDiv, loadSkill]);

  const availableTabs: Array<{ key: TabKey; label: string }> = mode === 'Pool'
    ? [
        { key: 'pools', label: 'Pool headcount' },
        { key: 'load', label: 'Load' },
      ]
    : [
        { key: 'roster', label: 'Roster' },
        { key: 'skills', label: 'Skills' },
        { key: 'leave', label: 'Leave' },
        { key: 'load', label: 'Load' },
        { key: 'pools', label: 'Pool headcount' },
      ];

  const handleReassign = async () => {
    if (!reassignTarget || !reassignTarget.to_employee_id) return;
    try {
      await apiFetch('/api/people/roster/reassign', {
        method: 'POST',
        body: JSON.stringify({
          assignment_id: reassignTarget.assignment_id,
          to_employee_id: reassignTarget.to_employee_id,
        }),
      });
      showToast('Operator reassigned.');
      setReassignTarget(null);
      await loadTabData('roster');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Reassignment rejected by rule R7.', 'error');
    }
  };

  const handleSetSkillLevel = async (level: number | null) => {
    if (!skillPopover) return;
    try {
      await apiFetch('/api/people/skills-matrix', {
        method: 'PUT',
        body: JSON.stringify({
          employee_id: skillPopover.employee_id,
          skill_id: skillPopover.skill_id,
          level,
        }),
      });
      setSkillPopover(null);
      showToast('Skill level updated.');
      await loadTabData('skills');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to update skill level.', 'error');
    }
  };

  const handleSaveLeave = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      if (editingLeave) {
        await apiFetch(`/api/people/leaves/${editingLeave.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            from_date: leaveForm.from_date,
            to_date: leaveForm.to_date,
            leave_type: leaveForm.leave_type,
            note: leaveForm.note || undefined,
          }),
        });
        showToast('Leave updated.');
        setShowLeaveDrawer(false);
        setEditingLeave(null);
        await loadTabData('leave');
      } else {
        const res = await apiFetch<{ id: string; affected_assignments: Array<{ assignment_id: string }> }>('/api/people/leaves', {
          method: 'POST',
          body: JSON.stringify({
            employee_id: leaveForm.employee_id,
            from_date: leaveForm.from_date,
            to_date: leaveForm.to_date,
            leave_type: leaveForm.leave_type,
            note: leaveForm.note || undefined,
          }),
        });
        setShowLeaveDrawer(false);
        await loadTabData('leave');
        if (res.affected_assignments?.length > 0) {
          showToast(`Leave saved. ${res.affected_assignments.length} assignment(s) need replacement.`);
          await handleFindReplacements(res.id);
        } else {
          showToast('Leave recorded.');
        }
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to save leave.', 'error');
    }
  };

  const handleDeleteLeave = async (id: string) => {
    try {
      await apiFetch(`/api/people/leaves/${id}`, { method: 'DELETE' });
      showToast('Leave removed.');
      await loadTabData('leave');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to delete leave.', 'error');
    }
  };

  const handleFindReplacements = async (leaveId: string) => {
    try {
      const res = await apiFetch<{ suggestions: ReplacementSuggestion[] }>(
        `/api/people/leaves/${leaveId}/find-replacements`,
        { method: 'POST' },
      );
      setReplacementLeaveId(leaveId);
      setReplacements(res.suggestions || []);
      if (!res.suggestions?.length) {
        showToast('No affected assignments found for this leave.');
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to find replacements.', 'error');
    }
  };

  const handleApplyReplacements = async () => {
    if (!replacementLeaveId) return;
    const valid = replacements
      .filter((r) => Boolean(r.replacement_id))
      .map((r) => ({ assignment_id: r.assignment_id, replacement_id: r.replacement_id! }));
    if (valid.length === 0) {
      showToast('No replacement candidates available to apply.', 'error');
      return;
    }
    try {
      const res = await apiFetch<{ applied: number }>(
        `/api/people/leaves/${replacementLeaveId}/apply-replacements`,
        {
          method: 'POST',
          body: JSON.stringify({ replacements: valid }),
        },
      );
      showToast(`Applied ${res.applied} replacement(s).`);
      setReplacementLeaveId(null);
      setReplacements([]);
      await loadTabData('leave');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to apply replacements.', 'error');
    }
  };

  const handleUpdateHeadcount = async (cell: { calendar_id: string; shift_code: string; skill_id: string }, value: number) => {
    if (!Number.isInteger(value) || value < 0) return;
    try {
      await apiFetch('/api/people/pools/headcount', {
        method: 'PUT',
        body: JSON.stringify({
          calendar_id: cell.calendar_id,
          shift_code: cell.shift_code,
          skill_id: cell.skill_id,
          headcount: value,
        }),
      });
      showToast('Pool headcount saved.');
      await loadTabData('pools');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to save pool headcount.', 'error');
    }
  };

  const handleAddHeadcountRow = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newHeadcount.calendar_id || !newHeadcount.skill_id || !newHeadcount.shift_code.trim()) return;
    await handleUpdateHeadcount(
      {
        calendar_id: newHeadcount.calendar_id,
        shift_code: newHeadcount.shift_code.trim(),
        skill_id: newHeadcount.skill_id,
      },
      Math.max(0, Math.round(Number(newHeadcount.headcount) || 0)),
    );
  };

  const handleAddAdjustment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!adjForm.shift_code.trim()) {
      showToast('Enter a shift code.', 'error');
      return;
    }
    try {
      await apiFetch('/api/people/pools/adjustments', {
        method: 'POST',
        body: JSON.stringify({
          adj_date: adjForm.adj_date,
          shift_code: adjForm.shift_code.trim(),
          skill_id: adjForm.skill_id,
          reduce_by: Math.max(0, Math.round(Number(adjForm.reduce_by) || 0)),
          reason: adjForm.reason.trim(),
        }),
      });
      showToast('Pool adjustment added.');
      setAdjForm((p) => ({ ...p, reason: '' }));
      await loadTabData('pools');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to add adjustment.', 'error');
    }
  };

  const handleDeleteAdjustment = async (id: string) => {
    try {
      await apiFetch(`/api/people/pools/adjustments/${id}`, { method: 'DELETE' });
      showToast('Pool adjustment removed.');
      await loadTabData('pools');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to delete adjustment.', 'error');
    }
  };

  const stripByDate = useMemo(() => {
    if (!pools?.strip?.length) return [];
    const dates = Array.from(new Set(pools.strip.map((s) => s.date))).sort();
    return dates.slice(0, 14).map((d) => {
      const items = pools.strip.filter((s) => s.date === d);
      const cap = items.reduce((s, x) => s + x.capacity, 0);
      const booked = items.reduce((s, x) => s + x.booked, 0);
      const over = items.some((x) => x.over);
      return { date: d, capacity: cap, booked, over };
    });
  }, [pools]);

  return (
    <div className="flex flex-col gap-3">
      {/* Header */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md px-4 py-3 flex flex-wrap items-center gap-3">
        <div>
          <h1 className="text-base font-bold m-0 inline-flex items-center gap-2">
            <Users className="w-4 h-4" /> People & Skills
          </h1>
          <p className="text-xs text-[var(--mu)] m-0 mt-0.5">
            Operator mode: <strong className="text-[var(--ink)]">{mode}</strong>
            {mode === 'Pool'
              ? ' — capacity managed by shift & skill headcount.'
              : ' — individual assignments validated against rule R7.'}
          </p>
        </div>
        <div className="ml-auto flex items-center gap-2 text-xs">
          <button
            type="button"
            onClick={() => { loadMode(); loadTabData(tab); }}
            className="h-8 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
          >
            <RefreshCw className="w-3.5 h-3.5" /> Refresh
          </button>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-[var(--ln)] text-xs">
        {availableTabs.map((t) => (
          <button
            key={t.key}
            type="button"
            onClick={() => setTab(t.key)}
            className={`px-3 py-2 border-b-2 -mb-px cursor-pointer ${
              tab === t.key
                ? 'border-[var(--ac)] text-[var(--ink)] font-semibold'
                : 'border-transparent text-[var(--mu)] hover:text-[var(--ink)]'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {/* ROSTER (Named mode) */}
      {tab === 'roster' && mode === 'Named' && (
        <div className="flex flex-col gap-3 text-xs">
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[var(--mu)]">From</span>
              <input
                type="date"
                value={rosterFrom}
                onChange={(e) => setRosterFrom(e.target.value)}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[var(--mu)]">Days</span>
              <select
                value={rosterDays}
                onChange={(e) => setRosterDays(Number(e.target.value))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                {[1, 3, 7, 14].map((d) => <option key={d} value={d}>{d}d</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[var(--mu)]">Division</span>
              <select
                value={rosterDiv}
                onChange={(e) => setRosterDiv(e.target.value)}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="">All</option>
                {divisions.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[var(--mu)]">Skill</span>
              <select
                value={rosterSkill}
                onChange={(e) => setRosterSkill(e.target.value)}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="">All</option>
                {skills.map((s) => <option key={s.id} value={s.id}>{s.code ? `${s.code} — ` : ''}{s.name}</option>)}
              </select>
            </label>
            <label className="inline-flex items-center gap-1.5 h-8 px-2 cursor-pointer">
              <input
                type="checkbox"
                checked={rosterOnlyFree}
                onChange={(e) => setRosterOnlyFree(e.target.checked)}
              />
              <span>Free ≥ 2 h</span>
            </label>
          </div>

          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2.5 py-2">Employee</th>
                  <th className="px-2.5 py-2">Division</th>
                  <th className="px-2.5 py-2">Skills</th>
                  <th className="px-2.5 py-2 text-right">Free h</th>
                  <th className="px-2.5 py-2">Leave</th>
                  <th className="px-2.5 py-2">Assignments</th>
                </tr>
              </thead>
              <tbody>
                {loading && !roster ? (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-[var(--mu)]">Loading roster...</td></tr>
                ) : !roster?.employees?.length ? (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-[var(--mu)]">No matching employees.</td></tr>
                ) : (
                  roster.employees.map((emp) => (
                    <tr key={emp.id} className="border-b border-[var(--ln)]/70 align-top">
                      <td className="px-2.5 py-2">
                        <div className="font-semibold">{emp.name}</div>
                        <div className="text-[var(--mu)] font-num">{emp.code}</div>
                      </td>
                      <td className="px-2.5 py-2">{emp.division_name || '—'}</td>
                      <td className="px-2.5 py-2">
                        {emp.skills.length ? emp.skills.map((s) => `${s.code} L${s.level}`).join(', ') : '—'}
                      </td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{emp.free_hours}</td>
                      <td className="px-2.5 py-2">
                        {emp.leaves.length ? (
                          emp.leaves.map((l) => (
                            <div key={l.id} className="text-[var(--warn)]">
                              {l.leave_type}: {l.from_date}–{l.to_date}
                            </div>
                          ))
                        ) : '—'}
                      </td>
                      <td className="px-2.5 py-2">
                        {emp.assignments.length === 0 ? (
                          <span className="text-[var(--mu)]">Unassigned</span>
                        ) : (
                          <div className="flex flex-col gap-1">
                            {emp.assignments.map((a) => (
                              <div key={a.assignment_id} className="flex flex-wrap items-center gap-2 bg-[var(--sf-2)] border border-[var(--ln)] rounded px-2 py-1">
                                <span className="font-medium">{a.order_no} · {a.batch_code}</span>
                                <span>{a.op_name} ({a.machine_name || '—'})</span>
                                <span className="text-[var(--mu)] tabular-nums">
                                  {formatIstDateTimeShort(a.planned_start)}–{formatIstDateTimeShort(a.planned_end)}
                                </span>
                                {canEditPeople && (
                                  <button
                                    type="button"
                                    onClick={() => setReassignTarget({
                                      assignment_id: a.assignment_id,
                                      from_name: emp.name,
                                      op_name: a.op_name,
                                      to_employee_id: '',
                                    })}
                                    className="ml-auto text-[var(--ac)] underline cursor-pointer"
                                  >
                                    Reassign
                                  </button>
                                )}
                              </div>
                            ))}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* SKILLS MATRIX (Named mode) */}
      {tab === 'skills' && mode === 'Named' && (
        <div className="flex flex-col gap-3 text-xs">
          <div className="flex items-center justify-between">
            <p className="m-0 text-[var(--mu)]">Click a cell to set level (None / 1 / 2 / 3). Bottom row flags skills with fewer than 2 people at Level 2+.</p>
            <a
              href="/api/people/skills-matrix/export.csv"
              className="h-8 px-2.5 border border-[var(--ln)] bg-[var(--sf)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1"
            >
              <Download className="w-3.5 h-3.5" /> Export CSV
            </a>
          </div>
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2.5 py-2">Employee</th>
                  {(matrix?.skills || []).map((sk) => (
                    <th key={sk.id} className="px-2.5 py-2 text-center">{sk.code}</th>
                  ))}
                  <th className="px-2.5 py-2 text-right">Skills held</th>
                </tr>
              </thead>
              <tbody>
                {!matrix?.rows?.length ? (
                  <tr><td colSpan={(matrix?.skills?.length || 0) + 2} className="px-3 py-6 text-center text-[var(--mu)]">No employees or skills configured.</td></tr>
                ) : (
                  matrix.rows.map((r) => (
                    <tr key={r.employee_id} className="border-b border-[var(--ln)]/70">
                      <td className="px-2.5 py-2 font-medium">{r.name}</td>
                      {matrix.skills.map((sk) => {
                        const lv = r.levels[sk.id] ?? null;
                        return (
                          <td key={sk.id} className="px-2.5 py-2 text-center">
                            <button
                              type="button"
                              disabled={!canEditPeople}
                              onClick={() => setSkillPopover({
                                employee_id: r.employee_id,
                                employee_name: r.name,
                                skill_id: sk.id,
                                skill_code: sk.code,
                                level: lv,
                              })}
                              className={`w-8 h-7 rounded border tabular-nums ${
                                lv ? 'border-[var(--ac)] bg-[var(--muted-bg)] font-semibold' : 'border-[var(--ln)] text-[var(--mu)]'
                              } ${canEditPeople ? 'cursor-pointer hover:bg-[var(--sf-2)]' : 'cursor-default'}`}
                            >
                              {lv ?? '—'}
                            </button>
                          </td>
                        );
                      })}
                      <td className="px-2.5 py-2 text-right tabular-nums">{r.skills_held}</td>
                    </tr>
                  ))
                )}
              </tbody>
              {matrix?.skills?.length ? (
                <tfoot>
                  <tr className="bg-[var(--sf-2)] border-t border-[var(--ln)] font-semibold">
                    <td className="px-2.5 py-2">Level 2+ count (SPOF &lt; 2)</td>
                    {matrix.spof_counts.map((c) => (
                      <td
                        key={c.skill_id}
                        className={`px-2.5 py-2 text-center tabular-nums ${c.single_point_of_failure ? 'text-[var(--bad)] bg-[var(--bad-bg)]' : 'text-[var(--ok)]'}`}
                      >
                        {c.count_level_2_plus}
                      </td>
                    ))}
                    <td />
                  </tr>
                </tfoot>
              ) : null}
            </table>
          </div>
        </div>
      )}

      {/* LEAVE (Named mode) */}
      {tab === 'leave' && mode === 'Named' && (
        <div className="flex flex-col gap-3 text-xs">
          <div className="flex items-center justify-between">
            <p className="m-0 text-[var(--mu)]">Record Planned leave, Sick, or Absent. Use Find replacements to reassign affected operations under R7.</p>
            {canEditLeave && (
              <button
                type="button"
                onClick={() => {
                  setEditingLeave(null);
                  setLeaveForm({
                    employee_id: employeesRef[0]?.id || '',
                    from_date: toIstDateOnly(new Date()),
                    to_date: toIstDateOnly(new Date()),
                    leave_type: 'Planned leave',
                    note: '',
                  });
                  setShowLeaveDrawer(true);
                }}
                className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> Record leave
              </button>
            )}
          </div>
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2.5 py-2">Employee</th>
                  <th className="px-2.5 py-2">From</th>
                  <th className="px-2.5 py-2">To</th>
                  <th className="px-2.5 py-2">Type</th>
                  <th className="px-2.5 py-2">Note</th>
                  <th className="px-2.5 py-2 text-right">Affected ops</th>
                  <th className="px-2.5 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody>
                {leaves.length === 0 ? (
                  <tr><td colSpan={7} className="px-3 py-6 text-center text-[var(--mu)]">No leave records found.</td></tr>
                ) : (
                  leaves.map((l) => (
                    <tr key={l.id} className="border-b border-[var(--ln)]/70">
                      <td className="px-2.5 py-2 font-medium">{l.employee_name}</td>
                      <td className="px-2.5 py-2 tabular-nums">{l.from_date}</td>
                      <td className="px-2.5 py-2 tabular-nums">{l.to_date}</td>
                      <td className="px-2.5 py-2">{l.leave_type}</td>
                      <td className="px-2.5 py-2 text-[var(--mu)]">{l.note || '—'}</td>
                      <td className={`px-2.5 py-2 text-right tabular-nums ${l.affected_ops > 0 ? 'text-[var(--bad)] font-semibold' : ''}`}>
                        {l.affected_ops}
                      </td>
                      <td className="px-2.5 py-2 text-right whitespace-nowrap">
                        {canEditLeave && (
                          <div className="inline-flex items-center gap-2">
                            <button
                              type="button"
                              onClick={() => handleFindReplacements(l.id)}
                              className="text-[var(--ac)] underline cursor-pointer inline-flex items-center gap-1"
                            >
                              <UserCheck className="w-3 h-3" /> Find replacements
                            </button>
                            <button
                              type="button"
                              onClick={() => {
                                setEditingLeave(l);
                                setLeaveForm({
                                  employee_id: l.employee_id,
                                  from_date: l.from_date,
                                  to_date: l.to_date,
                                  leave_type: l.leave_type,
                                  note: l.note || '',
                                });
                                setShowLeaveDrawer(true);
                              }}
                              className="underline cursor-pointer"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              onClick={() => handleDeleteLeave(l.id)}
                              className="text-[var(--bad)] underline cursor-pointer"
                            >
                              Delete
                            </button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>

          {replacementLeaveId && (
            <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 flex flex-col gap-2">
              <div className="flex items-center justify-between">
                <div className="font-semibold">Suggested replacements (R7)</div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => { setReplacementLeaveId(null); setReplacements([]); }}
                    className="h-7 px-2.5 border border-[var(--ln)] rounded cursor-pointer"
                  >
                    Dismiss
                  </button>
                  <button
                    type="button"
                    onClick={handleApplyReplacements}
                    className="h-7 px-2.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer"
                  >
                    Apply replacements
                  </button>
                </div>
              </div>
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2 py-1.5">Operation</th>
                    <th className="px-2 py-1.5">Machine</th>
                    <th className="px-2 py-1.5">Window</th>
                    <th className="px-2 py-1.5">Suggested replacement</th>
                  </tr>
                </thead>
                <tbody>
                  {replacements.length === 0 ? (
                    <tr><td colSpan={4} className="px-2 py-4 text-center text-[var(--mu)]">No affected assignments.</td></tr>
                  ) : (
                    replacements.map((r) => (
                      <tr key={r.assignment_id} className="border-b border-[var(--ln)]/60">
                        <td className="px-2 py-1.5">{r.op_name}</td>
                        <td className="px-2 py-1.5">{r.machine_name}</td>
                        <td className="px-2 py-1.5 tabular-nums">{formatIstDateTimeShort(r.planned_start)}–{formatIstDateTimeShort(r.planned_end)}</td>
                        <td className={`px-2 py-1.5 font-medium ${r.replacement_id ? 'text-[var(--ok)]' : 'text-[var(--bad)]'}`}>
                          {r.replacement_name}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* LOAD (Both modes, includes T70 waiting share) */}
      {tab === 'load' && (
        <div className="flex flex-col gap-3 text-xs">
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3 flex flex-wrap items-end gap-2">
            <label className="flex flex-col gap-1">
              <span className="text-[var(--mu)]">Horizon</span>
              <select
                value={loadDays}
                onChange={(e) => setLoadDays(Number(e.target.value))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                {[7, 14, 28].map((d) => <option key={d} value={d}>{d} days</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[var(--mu)]">Division</span>
              <select
                value={loadDiv}
                onChange={(e) => setLoadDiv(e.target.value)}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="">All</option>
                {divisions.map((d) => <option key={d.id} value={d.id}>{d.name}</option>)}
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span className="text-[var(--mu)]">Skill</span>
              <select
                value={loadSkill}
                onChange={(e) => setLoadSkill(e.target.value)}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="">All</option>
                {skills.map((s) => <option key={s.id} value={s.id}>{s.code ? `${s.code} — ` : ''}{s.name}</option>)}
              </select>
            </label>
            <div className="ml-auto text-xs text-[var(--mu)]">
              Average load: <strong className="text-[var(--ink)] tabular-nums">{avgLoadPct}%</strong>
            </div>
          </div>
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2.5 py-2">Employee</th>
                  <th className="px-2.5 py-2">Skills</th>
                  <th className="px-2.5 py-2 text-right">Available h</th>
                  <th className="px-2.5 py-2 text-right">Booked h</th>
                  <th className="px-2.5 py-2 text-right">Productive h</th>
                  <th className="px-2.5 py-2 text-right">Waiting h</th>
                  <th className="px-2.5 py-2 text-right">Waiting share %</th>
                  <th className="px-2.5 py-2 text-right">Load %</th>
                  <th className="px-2.5 py-2 text-right">Overtime h</th>
                </tr>
              </thead>
              <tbody>
                {loadRows.length === 0 ? (
                  <tr><td colSpan={9} className="px-3 py-6 text-center text-[var(--mu)]">No active employees matching filters.</td></tr>
                ) : (
                  loadRows.map((r) => (
                    <tr key={r.employee_id} className="border-b border-[var(--ln)]/70">
                      <td className="px-2.5 py-2 font-medium">{r.name}</td>
                      <td className="px-2.5 py-2 text-[var(--mu)]">{r.skills || '—'}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{r.available_hours}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{r.booked_hours}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{r.productive_hours}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{r.waiting_hours}</td>
                      <td className={`px-2.5 py-2 text-right tabular-nums ${r.waiting_share_pct >= 30 ? 'text-[var(--warn)] font-semibold' : ''}`}>
                        {r.waiting_share_pct}%
                      </td>
                      <td className={`px-2.5 py-2 text-right tabular-nums font-semibold ${r.load_pct > 100 ? 'text-[var(--bad)]' : ''}`}>
                        {r.load_pct}%
                      </td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{r.overtime_hours}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* POOL HEADCOUNT (Pool mode active; Named mode informational) */}
      {tab === 'pools' && (
        mode === 'Named' ? (
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-6 text-xs text-[var(--mu)]">
            Pool headcount is not used in Named mode.
          </div>
        ) : (
          <div className="flex flex-col gap-3 text-xs">
            {/* 14-day booked vs capacity strip */}
            {stripByDate.length > 0 && (
              <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
                <div className="font-semibold mb-2">14-day pool capacity vs booked</div>
                <div className="grid grid-cols-7 lg:grid-cols-14 gap-1.5">
                  {stripByDate.map((s) => (
                    <div
                      key={s.date}
                      className={`p-1.5 rounded border text-center ${
                        s.over ? 'border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]' : 'border-[var(--ln)] bg-[var(--sf-2)]'
                      }`}
                    >
                      <div className="text-[10px] font-num">{s.date.slice(5)}</div>
                      <div className="font-semibold tabular-nums">{s.booked}/{s.capacity}</div>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {/* Pool headcount table */}
            <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
              <div className="px-3 py-2 border-b border-[var(--ln)] font-semibold">Skill pool headcount (edit inline and blur to save)</div>
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2.5 py-2">Skill</th>
                    <th className="px-2.5 py-2">Calendar</th>
                    <th className="px-2.5 py-2">Shift</th>
                    <th className="px-2.5 py-2 text-right">Headcount</th>
                  </tr>
                </thead>
                <tbody>
                  {!pools?.cells?.length ? (
                    <tr><td colSpan={4} className="px-3 py-6 text-center text-[var(--mu)]">No skill pool headcounts configured.</td></tr>
                  ) : (
                    pools.cells.map((c) => (
                      <tr key={`${c.skill_id}:${c.calendar_id}:${c.shift_code}`} className="border-b border-[var(--ln)]/70">
                        <td className="px-2.5 py-2 font-medium">{c.skill_code} — {c.skill_name}</td>
                        <td className="px-2.5 py-2">{c.calendar_name}</td>
                        <td className="px-2.5 py-2 font-num">{c.shift_code}</td>
                        <td className="px-2.5 py-2 text-right">
                          <input
                            type="number"
                            min={0}
                            disabled={!canEditPeople}
                            defaultValue={c.headcount}
                            onBlur={(e) => {
                              const next = Number(e.target.value);
                              if (Number.isInteger(next) && next >= 0 && next !== c.headcount) {
                                handleUpdateHeadcount(c, next);
                              }
                            }}
                            className="w-20 h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] text-right tabular-nums"
                          />
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
              {canEditPeople && (
                <form onSubmit={handleAddHeadcountRow} className="p-3 border-t border-[var(--ln)] bg-[var(--sf-2)] flex flex-wrap items-end gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-[var(--mu)]">Calendar</span>
                    <select
                      value={newHeadcount.calendar_id}
                      onChange={(e) => setNewHeadcount((p) => ({ ...p, calendar_id: e.target.value }))}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                    >
                      {calendars.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[var(--mu)]">Skill</span>
                    <select
                      value={newHeadcount.skill_id}
                      onChange={(e) => setNewHeadcount((p) => ({ ...p, skill_id: e.target.value }))}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                    >
                      {skills.map((s) => <option key={s.id} value={s.id}>{s.code ? `${s.code} — ` : ''}{s.name}</option>)}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 w-20">
                    <span className="text-[var(--mu)]">Shift</span>
                    <input
                      type="text"
                      required
                      maxLength={5}
                      placeholder="Shift"
                      value={newHeadcount.shift_code}
                      onChange={(e) => setNewHeadcount((p) => ({ ...p, shift_code: e.target.value }))}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                    />
                  </label>
                  <label className="flex flex-col gap-1 w-24">
                    <span className="text-[var(--mu)]">Headcount</span>
                    <input
                      type="number"
                      min={0}
                      value={newHeadcount.headcount}
                      onChange={(e) => setNewHeadcount((p) => ({ ...p, headcount: e.target.value }))}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] tabular-nums"
                    />
                  </label>
                  <button type="submit" className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
                    Set headcount
                  </button>
                </form>
              )}
            </div>

            {/* Pool adjustments */}
            <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
              <div className="px-3 py-2 border-b border-[var(--ln)] font-semibold">Pool adjustments (temporary headcount reductions)</div>
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2.5 py-2">Date</th>
                    <th className="px-2.5 py-2">Shift</th>
                    <th className="px-2.5 py-2">Skill</th>
                    <th className="px-2.5 py-2 text-right">Reduce by</th>
                    <th className="px-2.5 py-2">Reason</th>
                    <th className="px-2.5 py-2 text-right">Action</th>
                  </tr>
                </thead>
                <tbody>
                  {!pools?.adjustments?.length ? (
                    <tr><td colSpan={6} className="px-3 py-6 text-center text-[var(--mu)]">No pool adjustments recorded.</td></tr>
                  ) : (
                    pools.adjustments.map((a) => (
                      <tr key={a.id} className="border-b border-[var(--ln)]/70">
                        <td className="px-2.5 py-2 tabular-nums">{a.adj_date}</td>
                        <td className="px-2.5 py-2 font-num">{a.shift_code}</td>
                        <td className="px-2.5 py-2 font-medium">{a.skill_code}</td>
                        <td className="px-2.5 py-2 text-right tabular-nums">{a.reduce_by}</td>
                        <td className="px-2.5 py-2">{a.reason}</td>
                        <td className="px-2.5 py-2 text-right">
                          {canEditPeople && (
                            <button
                              type="button"
                              onClick={() => handleDeleteAdjustment(a.id)}
                              className="text-[var(--bad)] inline-flex items-center gap-1 cursor-pointer"
                            >
                              <Trash2 className="w-3.5 h-3.5" /> Remove
                            </button>
                          )}
                        </td>
                      </tr>
                    ))
                  )}
                </tbody>
              </table>
              {canEditPeople && (
                <form onSubmit={handleAddAdjustment} className="p-3 border-t border-[var(--ln)] bg-[var(--sf-2)] flex flex-wrap items-end gap-2">
                  <label className="flex flex-col gap-1">
                    <span className="text-[var(--mu)]">Date</span>
                    <input
                      type="date"
                      required
                      value={adjForm.adj_date}
                      onChange={(e) => setAdjForm((p) => ({ ...p, adj_date: e.target.value }))}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                    />
                  </label>
                  <label className="flex flex-col gap-1 w-20">
                    <span className="text-[var(--mu)]">Shift</span>
                    <input
                      type="text"
                      required
                      maxLength={5}
                      value={adjForm.shift_code}
                      onChange={(e) => setAdjForm((p) => ({ ...p, shift_code: e.target.value }))}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                    />
                  </label>
                  <label className="flex flex-col gap-1">
                    <span className="text-[var(--mu)]">Skill</span>
                    <select
                      required
                      value={adjForm.skill_id}
                      onChange={(e) => setAdjForm((p) => ({ ...p, skill_id: e.target.value }))}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                    >
                      {skills.map((s) => <option key={s.id} value={s.id}>{s.code ? `${s.code} — ` : ''}{s.name}</option>)}
                    </select>
                  </label>
                  <label className="flex flex-col gap-1 w-24">
                    <span className="text-[var(--mu)]">Reduce by</span>
                    <input
                      type="number"
                      min={0}
                      required
                      value={adjForm.reduce_by}
                      onChange={(e) => setAdjForm((p) => ({ ...p, reduce_by: e.target.value }))}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] tabular-nums"
                    />
                  </label>
                  <label className="flex flex-col gap-1 flex-1 min-w-[160px]">
                    <span className="text-[var(--mu)]">Reason</span>
                    <input
                      type="text"
                      required
                      maxLength={100}
                      value={adjForm.reason}
                      onChange={(e) => setAdjForm((p) => ({ ...p, reason: e.target.value }))}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                    />
                  </label>
                  <button type="submit" className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
                    Add adjustment
                  </button>
                </form>
              )}
            </div>
          </div>
        )
      )}

      {/* Reassign Drawer (R7) */}
      <Drawer
        open={Boolean(reassignTarget)}
        title="Reassign operator (R7)"
        widthClass="max-w-sm"
        onClose={() => setReassignTarget(null)}
      >
        {reassignTarget && (
          <div className="flex flex-col gap-3 text-xs">
            <p className="m-0 text-[var(--mu)]">
              Reassigning <strong>{reassignTarget.op_name}</strong> from <strong>{reassignTarget.from_name}</strong>.
            </p>
            <label className="flex flex-col gap-1">
              <span>New operator</span>
              <select
                value={reassignTarget.to_employee_id}
                onChange={(e) => setReassignTarget((p) => (p ? { ...p, to_employee_id: e.target.value } : null))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="">Select employee...</option>
                {employeesRef.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
              </select>
            </label>
            <div className="flex justify-end gap-2">
              <button type="button" onClick={() => setReassignTarget(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
                Cancel
              </button>
              <button
                type="button"
                disabled={!reassignTarget.to_employee_id}
                onClick={handleReassign}
                className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer disabled:opacity-50"
              >
                Reassign
              </button>
            </div>
          </div>
        )}
      </Drawer>

      {/* Skill Level Popover Drawer */}
      <Drawer
        open={Boolean(skillPopover)}
        title={skillPopover ? `${skillPopover.employee_name} — ${skillPopover.skill_code}` : 'Skill level'}
        widthClass="max-w-xs"
        onClose={() => setSkillPopover(null)}
      >
        {skillPopover && (
          <div className="flex flex-col gap-2 text-xs">
            <p className="m-0 text-[var(--mu)]">Choose proficiency level:</p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => handleSetSkillLevel(null)}
                className={`py-2 rounded border cursor-pointer ${skillPopover.level === null ? 'border-[var(--ac)] bg-[var(--muted-bg)] font-semibold' : 'border-[var(--ln)]'}`}
              >
                None
              </button>
              {[1, 2, 3].map((lv) => (
                <button
                  key={lv}
                  type="button"
                  onClick={() => handleSetSkillLevel(lv)}
                  className={`py-2 rounded border cursor-pointer ${skillPopover.level === lv ? 'border-[var(--ac)] bg-[var(--muted-bg)] font-semibold' : 'border-[var(--ln)]'}`}
                >
                  Level {lv}
                </button>
              ))}
            </div>
          </div>
        )}
      </Drawer>

      {/* Leave Drawer */}
      <Drawer
        open={showLeaveDrawer}
        title={editingLeave ? 'Edit leave' : 'Record leave'}
        widthClass="max-w-sm"
        onClose={() => setShowLeaveDrawer(false)}
      >
        <form onSubmit={handleSaveLeave} className="flex flex-col gap-3 text-xs">
          {!editingLeave && (
            <label className="flex flex-col gap-1">
              <span>Employee</span>
              <select
                required
                value={leaveForm.employee_id}
                onChange={(e) => setLeaveForm((p) => ({ ...p, employee_id: e.target.value }))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                {employeesRef.map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
              </select>
            </label>
          )}
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span>From</span>
              <input
                type="date"
                required
                value={leaveForm.from_date}
                onChange={(e) => setLeaveForm((p) => ({ ...p, from_date: e.target.value }))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span>To</span>
              <input
                type="date"
                required
                value={leaveForm.to_date}
                onChange={(e) => setLeaveForm((p) => ({ ...p, to_date: e.target.value }))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              />
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span>Type</span>
            <select
              value={leaveForm.leave_type}
              onChange={(e) => setLeaveForm((p) => ({ ...p, leave_type: e.target.value as typeof p.leave_type }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            >
              {['Planned leave', 'Sick', 'Absent'].map((t) => <option key={t} value={t}>{t}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span>Note</span>
            <input
              type="text"
              maxLength={200}
              value={leaveForm.note}
              onChange={(e) => setLeaveForm((p) => ({ ...p, note: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowLeaveDrawer(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button type="submit" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
              Save
            </button>
          </div>
        </form>
      </Drawer>
    </div>
  );
}
