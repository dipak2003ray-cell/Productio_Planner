import { useCallback, useEffect, useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { DataTable, type ColumnDef } from '../components/DataTable';
import { Drawer } from '../components/Drawer';
import { computeShiftWorkingMinutes, parseTimeToMinutes, validateShiftBreaks } from '../shared/validators';

const WEEKDAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

interface ShiftBreakRow {
  break_start: string;
  break_end: string;
  paid?: boolean;
}

interface ShiftRow {
  shift_code: string;
  weekday: number;
  start_time: string;
  end_time: string;
  breaks: ShiftBreakRow[];
}

interface HolidayRow {
  holiday_date: string;
  name: string;
}

interface CalendarItem {
  id: string;
  code: string;
  name: string;
  is_active: boolean;
  shifts: ShiftRow[];
  holidays: HolidayRow[];
}

function totalWeeklyHours(shifts: ShiftRow[]): number {
  let mins = 0;
  for (const s of shifts) {
    try {
      const st = parseTimeToMinutes(s.start_time.slice(0, 5));
      const en = parseTimeToMinutes(s.end_time.slice(0, 5));
      const brks = (s.breaks || []).map((b) => ({
        startMin: parseTimeToMinutes(b.break_start.slice(0, 5)),
        endMin: parseTimeToMinutes(b.break_end.slice(0, 5)),
        paid: b.paid,
      }));
      mins += computeShiftWorkingMinutes(st, en, brks);
    } catch {
      // ignore invalid typing state
    }
  }
  return Number((mins / 60).toFixed(1));
}

interface CalendarExceptionItem {
  id: string;
  machine_id: string | null;
  machine_code: string | null;
  machine_name: string | null;
  machine_group_id: string | null;
  machine_group_code: string | null;
  machine_group_name: string | null;
  exception_date: string;
  start_time: string;
  end_time: string;
  exception_type: 'Extra time' | 'Closed';
  reason: string;
  is_active: boolean;
}

interface RefOption {
  id: string;
  code: string;
  name: string;
}

export function CalendarsPage() {
  const { canEdit, showToast } = useAuth();
  const [tab, setTab] = useState<'calendars' | 'exceptions'>('calendars');
  const [items, setItems] = useState<CalendarItem[]>([]);
  const [exceptions, setExceptions] = useState<CalendarExceptionItem[]>([]);
  const [machines, setMachines] = useState<RefOption[]>([]);
  const [groups, setGroups] = useState<RefOption[]>([]);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);

  // Calendar drawer
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editingActive, setEditingActive] = useState(true);
  const [code, setCode] = useState('');
  const [name, setName] = useState('');
  const [shifts, setShifts] = useState<ShiftRow[]>([]);
  const [holidays, setHolidays] = useState<HolidayRow[]>([]);
  const [error, setError] = useState('');

  // Exception drawer
  const [exDrawerOpen, setExDrawerOpen] = useState(false);
  const [editingEx, setEditingEx] = useState<CalendarExceptionItem | null>(null);
  const [exTargetType, setExTargetType] = useState<'machine' | 'group'>('machine');
  const [exTargetId, setExTargetId] = useState('');
  const [exDate, setExDate] = useState('');
  const [exStart, setExStart] = useState('08:00');
  const [exEnd, setExEnd] = useState('12:00');
  const [exType, setExType] = useState<'Extra time' | 'Closed'>('Extra time');
  const [exReason, setExReason] = useState('');
  const [exError, setExError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [cals, exs, ms, gs] = await Promise.all([
        apiFetch<{ items: CalendarItem[] }>(`/api/masters/calendars?show_inactive=${showInactive}`),
        apiFetch<{ items: CalendarExceptionItem[] }>(`/api/masters/calendar-exceptions?show_inactive=${showInactive}`),
        apiFetch<{ items: RefOption[] }>('/api/masters/machines'),
        apiFetch<{ items: RefOption[] }>('/api/masters/machine-groups'),
      ]);
      setItems(cals.items);
      setExceptions(exs.items);
      setMachines(ms.items);
      setGroups(gs.items);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load calendars.', 'error');
    } finally {
      setLoading(false);
    }
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const tabCls = (t: typeof tab) =>
    `px-3 py-1.5 text-xs font-medium border-b-2 cursor-pointer whitespace-nowrap ${
      tab === t ? 'border-[var(--ac)] text-[var(--ink)]' : 'border-transparent text-[var(--mu)] hover:text-[var(--ink)]'
    }`;

  const openNew = () => {
    setEditingId(null);
    setEditingActive(true);
    setCode('');
    setName('');
    setShifts([]);
    setHolidays([]);
    setError('');
    setDrawerOpen(true);
  };

  const openEdit = (c: CalendarItem) => {
    setEditingId(c.id);
    setEditingActive(c.is_active);
    setCode(c.code);
    setName(c.name);
    setShifts(
      c.shifts.map((s) => ({
        shift_code: s.shift_code,
        weekday: s.weekday,
        start_time: s.start_time.slice(0, 5),
        end_time: s.end_time.slice(0, 5),
        breaks: (s.breaks || []).map((b) => ({
          break_start: b.break_start.slice(0, 5),
          break_end: b.break_end.slice(0, 5),
          paid: Boolean(b.paid),
        })),
      })),
    );
    setHolidays(c.holidays.map((h) => ({ holiday_date: h.holiday_date.slice(0, 10), name: h.name })));
    setError('');
    setDrawerOpen(true);
  };

  const openNewException = () => {
    setEditingEx(null);
    setExTargetType('machine');
    setExTargetId(machines[0]?.id || '');
    setExDate('');
    setExStart('08:00');
    setExEnd('12:00');
    setExType('Extra time');
    setExReason('');
    setExError('');
    setExDrawerOpen(true);
  };

  const openEditException = (ex: CalendarExceptionItem) => {
    setEditingEx(ex);
    if (ex.machine_id) {
      setExTargetType('machine');
      setExTargetId(ex.machine_id);
    } else {
      setExTargetType('group');
      setExTargetId(ex.machine_group_id || '');
    }
    setExDate(String(ex.exception_date).slice(0, 10));
    setExStart(ex.start_time.slice(0, 5));
    setExEnd(ex.end_time.slice(0, 5));
    setExType(ex.exception_type);
    setExReason(ex.reason);
    setExError('');
    setExDrawerOpen(true);
  };

  const addShift = (weekday: number) => {
    const existing = shifts.filter((s) => s.weekday === weekday);
    if (existing.length >= 3) return;
    const nextCode = ['A', 'B', 'C'][existing.length] || 'D';
    setShifts((prev) => [
      ...prev,
      { shift_code: nextCode, weekday, start_time: '08:00', end_time: '16:30', breaks: [] },
    ]);
  };

  const updateShift = (idx: number, patch: Partial<ShiftRow>) => {
    setShifts((prev) => prev.map((s, i) => (i === idx ? { ...s, ...patch } : s)));
  };

  const addBreak = (shiftIdx: number) => {
    setShifts((prev) =>
      prev.map((s, i) =>
        i === shiftIdx && s.breaks.length < 3
          ? { ...s, breaks: [...s.breaks, { break_start: '12:00', break_end: '12:30', paid: false }] }
          : s,
      ),
    );
  };

  const save = async () => {
    setError('');
    if (!code.trim() || !name.trim()) {
      setError('Code and name are required.');
      return;
    }
    for (const s of shifts) {
      try {
        const errs = validateShiftBreaks(
          parseTimeToMinutes(s.start_time),
          parseTimeToMinutes(s.end_time),
          s.breaks.map((b) => ({
            startMin: parseTimeToMinutes(b.break_start),
            endMin: parseTimeToMinutes(b.break_end),
            paid: b.paid,
          })),
        );
        if (errs.length > 0) {
          setError(`${WEEKDAYS[s.weekday]} shift ${s.shift_code}: ${errs[0]}`);
          return;
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'Invalid shift time.');
        return;
      }
    }

    try {
      if (editingId) {
        await apiFetch(`/api/masters/calendars/${editingId}`, {
          method: 'PUT',
          body: JSON.stringify({ name, shifts, holidays }),
        });
      } else {
        await apiFetch('/api/masters/calendars', {
          method: 'POST',
          body: JSON.stringify({ code, name, shifts, holidays }),
        });
      }
      setDrawerOpen(false);
      showToast('Calendar saved.');
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save calendar.');
    }
  };

  const toggleActive = async () => {
    if (!editingId) return;
    setError('');
    try {
      await apiFetch(`/api/masters/calendars/${editingId}/toggle-active`, {
        method: 'POST',
        body: JSON.stringify({ is_active: !editingActive }),
      });
      setDrawerOpen(false);
      showToast(editingActive ? 'Calendar deactivated.' : 'Calendar reactivated.');
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to update calendar status.');
    }
  };

  const saveException = async () => {
    setExError('');
    if (!exTargetId || !exDate || !exStart || !exEnd || !exReason.trim()) {
      setExError('Target, date, start time, end time, and reason are required.');
      return;
    }
    const payload = {
      machine_id: exTargetType === 'machine' ? exTargetId : null,
      machine_group_id: exTargetType === 'group' ? exTargetId : null,
      exception_date: exDate,
      start_time: exStart,
      end_time: exEnd,
      exception_type: exType,
      reason: exReason.trim(),
    };
    try {
      if (editingEx) {
        await apiFetch(`/api/masters/calendar-exceptions/${editingEx.id}`, {
          method: 'PATCH',
          body: JSON.stringify(payload),
        });
      } else {
        await apiFetch('/api/masters/calendar-exceptions', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
      }
      setExDrawerOpen(false);
      showToast(editingEx ? 'Calendar exception updated.' : 'Calendar exception created.');
      load();
    } catch (err) {
      setExError(err instanceof Error ? err.message : 'Failed to save calendar exception.');
    }
  };

  const toggleExceptionActive = async () => {
    if (!editingEx) return;
    setExError('');
    try {
      await apiFetch(`/api/masters/calendar-exceptions/${editingEx.id}/toggle-active`, {
        method: 'POST',
        body: JSON.stringify({ is_active: !editingEx.is_active }),
      });
      setExDrawerOpen(false);
      showToast(editingEx.is_active ? 'Exception deactivated.' : 'Exception reactivated.');
      load();
    } catch (err) {
      setExError(err instanceof Error ? err.message : 'Failed to update exception status.');
    }
  };

  const columns: ColumnDef<CalendarItem>[] = [
    { key: 'code', label: 'Code', render: (r) => <span className="font-num font-medium">{r.code}</span> },
    { key: 'name', label: 'Name' },
    {
      key: 'hours',
      label: 'Working hours per week',
      align: 'right',
      sortValue: (r) => totalWeeklyHours(r.shifts),
      render: (r) => totalWeeklyHours(r.shifts).toFixed(1),
    },
    { key: 'holidays', label: 'Holidays', align: 'right', render: (r) => r.holidays.length },
    {
      key: 'is_active',
      label: 'Status',
      render: (r) => (
        <span className={r.is_active ? 'text-[var(--ok)] font-medium' : 'text-[var(--mu)]'}>
          {r.is_active ? 'Active' : 'Inactive'}
        </span>
      ),
      csvValue: (r) => (r.is_active ? 'Active' : 'Inactive'),
    },
  ];

  const exColumns: ColumnDef<CalendarExceptionItem>[] = [
    { key: 'exception_date', label: 'Date', render: (r) => String(r.exception_date).slice(0, 10) },
    {
      key: 'target',
      label: 'Target',
      render: (r) =>
        r.machine_id
          ? `Machine: ${r.machine_code} — ${r.machine_name}`
          : `Group: ${r.machine_group_code} — ${r.machine_group_name}`,
      csvValue: (r) =>
        r.machine_id ? `Machine: ${r.machine_code}` : `Group: ${r.machine_group_code}`,
    },
    {
      key: 'window',
      label: 'Window',
      render: (r) => `${r.start_time.slice(0, 5)} – ${r.end_time.slice(0, 5)}`,
    },
    { key: 'exception_type', label: 'Type' },
    { key: 'reason', label: 'Reason' },
    {
      key: 'is_active',
      label: 'Status',
      render: (r) => (
        <span className={r.is_active ? 'text-[var(--ok)] font-medium' : 'text-[var(--mu)]'}>
          {r.is_active ? 'Active' : 'Inactive'}
        </span>
      ),
      csvValue: (r) => (r.is_active ? 'Active' : 'Inactive'),
    },
  ];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-base font-bold m-0">Shift Calendars</h1>
        <div className="flex items-center gap-3">
          <label className="inline-flex items-center gap-1.5 text-xs text-[var(--mu)] cursor-pointer">
            <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
            Show inactive
          </label>
          {canEdit('masters_plant') && (
            <button
              type="button"
              onClick={tab === 'calendars' ? openNew : openNewException}
              className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer whitespace-nowrap"
            >
              {tab === 'calendars' ? 'New calendar' : 'Add exception'}
            </button>
          )}
        </div>
      </div>

      <div className="flex border-b border-[var(--ln)] gap-1">
        <button type="button" onClick={() => setTab('calendars')} className={tabCls('calendars')}>
          Shift calendars ({items.length})
        </button>
        <button type="button" onClick={() => setTab('exceptions')} className={tabCls('exceptions')}>
          Calendar exceptions ({exceptions.length})
        </button>
      </div>

      {tab === 'calendars' ? (
        <DataTable
          rows={items}
          columns={columns}
          loading={loading}
          emptyText="No shift calendars defined yet. Create a calendar before adding machines or employees."
          emptyActionLabel={canEdit('masters_plant') ? 'New calendar' : undefined}
          onEmptyAction={openNew}
          onRowClick={openEdit}
          exportFilename="calendars.csv"
        />
      ) : (
        <DataTable
          rows={exceptions}
          columns={exColumns}
          loading={loading}
          emptyText="No calendar exceptions recorded. Use exceptions for extra overtime shifts or one-off closures."
          emptyActionLabel={canEdit('masters_plant') ? 'Add exception' : undefined}
          onEmptyAction={openNewException}
          onRowClick={openEditException}
          exportFilename="calendar_exceptions.csv"
        />
      )}

      {/* Calendar Drawer */}
      <Drawer
        open={drawerOpen}
        title={editingId ? `Edit calendar · ${code}` : 'New shift calendar'}
        widthClass="max-w-3xl"
        onClose={() => setDrawerOpen(false)}
        footer={
          <>
            {editingId && canEdit('masters_plant') && (
              <button
                type="button"
                onClick={toggleActive}
                className="px-3 py-1.5 border border-[var(--bad)] text-[var(--bad)] rounded text-xs cursor-pointer mr-auto"
              >
                {editingActive ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setDrawerOpen(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded text-xs cursor-pointer">
              Cancel
            </button>
            {canEdit('masters_plant') && (
              <button type="button" onClick={save} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer">
                Save
              </button>
            )}
          </>
        }
      >
        <div className="space-y-4 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Code</span>
              <input
                type="text"
                disabled={Boolean(editingId)}
                value={code}
                onChange={(e) => setCode(e.target.value.toUpperCase())}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] disabled:opacity-60 font-num"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span>Name</span>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              />
            </label>
          </div>

          <div className="px-3 py-2 rounded border border-[var(--ln)] bg-[var(--sf-2)] font-semibold tabular-nums">
            Working hours per week: {totalWeeklyHours(shifts).toFixed(1)}
          </div>

          {error && (
            <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]">
              {error}
            </div>
          )}

          <div className="space-y-2">
            <div className="font-semibold">Weekly shifts (up to 3 shifts per day, 3 breaks per shift)</div>
            {WEEKDAYS.map((dayName, wd) => {
              const dayShifts = shifts.map((s, idx) => ({ s, idx })).filter((x) => x.s.weekday === wd);
              return (
                <div key={dayName} className="border border-[var(--ln)] rounded p-2 space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="font-semibold">{dayName}</span>
                    {dayShifts.length < 3 && canEdit('masters_plant') && (
                      <button
                        type="button"
                        onClick={() => addShift(wd)}
                        className="inline-flex items-center gap-1 px-2 py-0.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                      >
                        <Plus className="w-3 h-3" /> Add shift
                      </button>
                    )}
                  </div>
                  {dayShifts.length === 0 ? (
                    <div className="text-[var(--mu)]">Non-working day</div>
                  ) : (
                    dayShifts.map(({ s, idx }) => (
                      <div key={idx} className="pl-2 border-t border-[var(--ln)] pt-2 space-y-1.5">
                        <div className="flex flex-wrap items-center gap-2">
                          <input
                            type="text"
                            value={s.shift_code}
                            onChange={(e) => updateShift(idx, { shift_code: e.target.value.toUpperCase().slice(0, 5) })}
                            className="w-14 h-7 px-1.5 border border-[var(--ln)] rounded font-num bg-[var(--sf)]"
                            aria-label="Shift code"
                          />
                          <input
                            type="time"
                            value={s.start_time}
                            onChange={(e) => updateShift(idx, { start_time: e.target.value })}
                            className="h-7 px-1.5 border border-[var(--ln)] rounded bg-[var(--sf)]"
                            aria-label="Start time"
                          />
                          <span>to</span>
                          <input
                            type="time"
                            value={s.end_time}
                            onChange={(e) => updateShift(idx, { end_time: e.target.value })}
                            className="h-7 px-1.5 border border-[var(--ln)] rounded bg-[var(--sf)]"
                            aria-label="End time"
                          />
                          {s.breaks.length < 3 && (
                            <button
                              type="button"
                              onClick={() => addBreak(idx)}
                              className="px-2 py-0.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                            >
                              + Break
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setShifts((prev) => prev.filter((_, i) => i !== idx))}
                            aria-label="Remove shift"
                            className="p-1 text-[var(--bad)] hover:bg-[var(--bad-bg)] rounded cursor-pointer ml-auto"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                          </button>
                        </div>
                        {s.breaks.map((b, bi) => (
                          <div key={bi} className="flex items-center gap-2 pl-6 text-[var(--mu)]">
                            <span>Break {bi + 1}</span>
                            <input
                              type="time"
                              value={b.break_start}
                              onChange={(e) =>
                                updateShift(idx, {
                                  breaks: s.breaks.map((x, xi) => (xi === bi ? { ...x, break_start: e.target.value } : x)),
                                })
                              }
                              className="h-6 px-1 border border-[var(--ln)] rounded bg-[var(--sf)] text-[var(--ink)]"
                            />
                            <span>to</span>
                            <input
                              type="time"
                              value={b.break_end}
                              onChange={(e) =>
                                updateShift(idx, {
                                  breaks: s.breaks.map((x, xi) => (xi === bi ? { ...x, break_end: e.target.value } : x)),
                                })
                              }
                              className="h-6 px-1 border border-[var(--ln)] rounded bg-[var(--sf)] text-[var(--ink)]"
                            />
                            <label className="inline-flex items-center gap-1 cursor-pointer text-[var(--ink)]">
                              <input
                                type="checkbox"
                                checked={Boolean(b.paid)}
                                onChange={(e) =>
                                  updateShift(idx, {
                                    breaks: s.breaks.map((x, xi) => (xi === bi ? { ...x, paid: e.target.checked } : x)),
                                  })
                                }
                              />
                              <span>Paid</span>
                            </label>
                            <button
                              type="button"
                              onClick={() => updateShift(idx, { breaks: s.breaks.filter((_, xi) => xi !== bi) })}
                              aria-label="Remove break"
                              className="p-0.5 text-[var(--bad)] cursor-pointer"
                            >
                              <Trash2 className="w-3 h-3" />
                            </button>
                          </div>
                        ))}
                      </div>
                    ))
                  )}
                </div>
              );
            })}
          </div>

          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <span className="font-semibold">Holidays</span>
              <button
                type="button"
                onClick={() => setHolidays((prev) => [...prev, { holiday_date: '', name: '' }])}
                className="inline-flex items-center gap-1 px-2 py-0.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                <Plus className="w-3 h-3" /> Add holiday
              </button>
            </div>
            {holidays.map((h, i) => (
              <div key={i} className="flex items-center gap-2">
                <input
                  type="date"
                  value={h.holiday_date}
                  onChange={(e) => setHolidays((prev) => prev.map((x, xi) => (xi === i ? { ...x, holiday_date: e.target.value } : x)))}
                  className="h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                />
                <input
                  type="text"
                  value={h.name}
                  placeholder="Holiday name"
                  onChange={(e) => setHolidays((prev) => prev.map((x, xi) => (xi === i ? { ...x, name: e.target.value } : x)))}
                  className="flex-1 h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                />
                <button
                  type="button"
                  onClick={() => setHolidays((prev) => prev.filter((_, xi) => xi !== i))}
                  aria-label="Remove holiday"
                  className="p-1 text-[var(--bad)] cursor-pointer"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                </button>
              </div>
            ))}
          </div>
        </div>
      </Drawer>

      {/* Calendar Exception Drawer */}
      <Drawer
        open={exDrawerOpen}
        title={editingEx ? 'Edit calendar exception' : 'New calendar exception'}
        widthClass="max-w-md"
        onClose={() => setExDrawerOpen(false)}
        footer={
          <>
            {editingEx && canEdit('masters_plant') && (
              <button
                type="button"
                onClick={toggleExceptionActive}
                className="px-3 py-1.5 border border-[var(--bad)] text-[var(--bad)] rounded text-xs cursor-pointer mr-auto"
              >
                {editingEx.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setExDrawerOpen(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded text-xs cursor-pointer">
              Cancel
            </button>
            {canEdit('masters_plant') && (
              <button type="button" onClick={saveException} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer">
                Save
              </button>
            )}
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Applies to</span>
              <select
                value={exTargetType}
                onChange={(e) => {
                  const next = e.target.value as 'machine' | 'group';
                  setExTargetType(next);
                  setExTargetId(next === 'machine' ? machines[0]?.id || '' : groups[0]?.id || '');
                }}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="machine">Machine</option>
                <option value="group">Machine group</option>
              </select>
            </label>
            <label className="flex flex-col gap-1">
              <span>Type</span>
              <select
                value={exType}
                onChange={(e) => setExType(e.target.value as 'Extra time' | 'Closed')}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="Extra time">Extra time</option>
                <option value="Closed">Closed</option>
              </select>
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span>{exTargetType === 'machine' ? 'Machine' : 'Machine group'}</span>
            <select
              value={exTargetId}
              onChange={(e) => setExTargetId(e.target.value)}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            >
              <option value="">Select</option>
              {(exTargetType === 'machine' ? machines : groups).map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.code} — {opt.name}
                </option>
              ))}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span>Date</span>
            <input
              type="date"
              value={exDate}
              onChange={(e) => setExDate(e.target.value)}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1">
              <span>Start time</span>
              <input
                type="time"
                value={exStart}
                onChange={(e) => setExStart(e.target.value)}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span>End time</span>
              <input
                type="time"
                value={exEnd}
                onChange={(e) => setExEnd(e.target.value)}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              />
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span>Reason (max 100 chars)</span>
            <input
              type="text"
              maxLength={100}
              value={exReason}
              onChange={(e) => setExReason(e.target.value)}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              placeholder="e.g. Sunday overtime, power shutdown"
            />
          </label>
          {exError && (
            <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]">
              {exError}
            </div>
          )}
        </div>
      </Drawer>
    </div>
  );
}
