import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  AlertTriangle,
  Clock,
  Download,
  Gauge,
  Pin,
  PinOff,
  Play,
  RefreshCw,
} from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Drawer } from '../components/Drawer';
import { toIstDateOnly } from '../shared/orders';
import { formatIstDateTimeShort } from '../shared/planning';
import type { ConstraintOverviewResponse } from '../shared/apiTypes';

type TabKey = 'load' | 'drum' | 'buffers' | 'release';

interface MachineRef {
  id: string;
  code: string;
  name: string;
  machine_group_id: string;
}

interface GroupRef {
  id: string;
  code: string;
  name: string;
}

export function ConstraintPage() {
  const { showToast, canEdit } = useAuth();
  const canEditConstraint = canEdit('constraint_edit');

  const [tab, setTab] = useState<TabKey>('load');
  const [data, setData] = useState<ConstraintOverviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [zoneFilter, setZoneFilter] = useState<'All' | 'Green' | 'Yellow' | 'Red'>('All');

  // Pin modal
  const [showPin, setShowPin] = useState(false);
  const [pinKey, setPinKey] = useState('');

  // Release all confirm modal
  const [showReleaseAll, setShowReleaseAll] = useState(false);

  // Add extra time modal (Section 26.7)
  const [machines, setMachines] = useState<MachineRef[]>([]);
  const [groups, setGroups] = useState<GroupRef[]>([]);
  const [showExtraTime, setShowExtraTime] = useState(false);
  const [extraForm, setExtraForm] = useState({
    target_type: 'group' as 'group' | 'machine',
    machine_group_id: '',
    machine_id: '',
    exception_date: toIstDateOnly(new Date()),
    start_time: '18:00',
    end_time: '21:00',
    reason: '',
  });

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<ConstraintOverviewResponse>('/api/constraint/overview');
      setData(res);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load constraint data.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
    apiFetch<{ items: MachineRef[] }>('/api/masters/machines')
      .then((r) => setMachines(r.items || []))
      .catch(() => {});
    apiFetch<{ items: GroupRef[] }>('/api/masters/machine-groups')
      .then((r) => setGroups(r.items || []))
      .catch(() => {});
  }, []);

  const handleRecheck = async () => {
    try {
      const res = await apiFetch<ConstraintOverviewResponse>('/api/constraint/recheck', { method: 'POST' });
      setData(res);
      showToast('Constraint re-checked.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to re-check constraint.', 'error');
    }
  };

  const handlePin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!pinKey) return;
    try {
      const res = await apiFetch<ConstraintOverviewResponse>('/api/constraint/pin', {
        method: 'POST',
        body: JSON.stringify({ resource_key: pinKey }),
      });
      setData(res);
      setShowPin(false);
      showToast('Constraint pinned.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to pin constraint.', 'error');
    }
  };

  const handleUnpin = async () => {
    try {
      const res = await apiFetch<ConstraintOverviewResponse>('/api/constraint/unpin', { method: 'POST' });
      setData(res);
      showToast('Constraint returned to Auto mode.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to unpin constraint.', 'error');
    }
  };

  const handleReplan = async () => {
    try {
      const res = await apiFetch<{ job_id?: string; id?: string }>('/api/constraint/replan', { method: 'POST' });
      showToast(`Constraint re-plan job queued (${String(res.job_id || res.id || '').slice(0, 8)}).`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to queue re-plan.', 'error');
    }
  };

  const openExtraTimeForGroup = (groupId?: string) => {
    const fallbackGroup = groupId || groups[0]?.id || '';
    const fallbackMachine = machines[0]?.id || '';
    setExtraForm({
      target_type: fallbackGroup ? 'group' : 'machine',
      machine_group_id: fallbackGroup,
      machine_id: fallbackMachine,
      exception_date: toIstDateOnly(new Date()),
      start_time: '18:00',
      end_time: '21:00',
      reason: '',
    });
    setShowExtraTime(true);
  };

  const handleSaveExtraTime = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      const payload = extraForm.target_type === 'group'
        ? {
            machine_group_id: extraForm.machine_group_id,
            exception_date: extraForm.exception_date,
            start_time: extraForm.start_time,
            end_time: extraForm.end_time,
            reason: extraForm.reason.trim(),
          }
        : {
            machine_id: extraForm.machine_id,
            exception_date: extraForm.exception_date,
            start_time: extraForm.start_time,
            end_time: extraForm.end_time,
            reason: extraForm.reason.trim(),
          };
      const res = await apiFetch<{ toast: string }>('/api/constraint/extra-time', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      setShowExtraTime(false);
      showToast(res.toast || 'Extra time added.');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to add extra time.', 'error');
    }
  };

  const handleReleaseBatch = async (batchId: string) => {
    try {
      const res = await apiFetch<{ batch_code: string }>(`/api/constraint/batches/${batchId}/release`, { method: 'POST' });
      showToast(`Released batch ${res.batch_code}.`);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to release batch.', 'error');
    }
  };

  const handleReleaseAllDue = async () => {
    try {
      const res = await apiFetch<{ count: number }>('/api/constraint/batches/release-due', { method: 'POST' });
      setShowReleaseAll(false);
      showToast(`Released ${res.count} due batch(es).`);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to release due batches.', 'error');
    }
  };

  const dueBatchCount = useMemo(
    () => (data?.release_queue || []).filter((r) => r.due_for_release).length,
    [data],
  );

  const filteredBuffers = useMemo(
    () => (data?.buffers || []).filter((b) => zoneFilter === 'All' || b.zone === zoneFilter),
    [data, zoneFilter],
  );

  const zoneClass = (zone: 'Green' | 'Yellow' | 'Red') =>
    zone === 'Red'
      ? 'text-[var(--bad)] bg-[var(--bad-bg)]'
      : zone === 'Yellow'
        ? 'text-[var(--warn)] bg-[var(--warn-bg)]'
        : 'text-[var(--ok)]';

  return (
    <div className="flex flex-col gap-3">
      {/* Top Banner */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md px-4 py-3 flex flex-wrap items-center gap-3">
        <div>
          <h1 className="text-base font-bold m-0 inline-flex items-center gap-2">
            <Gauge className="w-4 h-4" /> Constraint & Buffers
          </h1>
          <div className="text-xs text-[var(--mu)] mt-0.5 font-medium">
            {data?.banner || 'Loading plant load...'}
          </div>
        </div>
        <div className="ml-auto flex flex-wrap items-center gap-2 text-xs">
          {canEditConstraint && (
            <>
              <button
                type="button"
                onClick={handleRecheck}
                className="h-8 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Re-check constraint
              </button>
              <button
                type="button"
                onClick={() => {
                  setPinKey(data?.constraint_resource_key || data?.load?.[0]?.resource_key || '');
                  setShowPin(true);
                }}
                className="h-8 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
              >
                <Pin className="w-3.5 h-3.5" /> Pin as constraint
              </button>
              {data?.mode === 'Pinned' && (
                <button
                  type="button"
                  onClick={handleUnpin}
                  className="h-8 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
                >
                  <PinOff className="w-3.5 h-3.5" /> Unpin
                </button>
              )}
              <button
                type="button"
                onClick={handleReplan}
                className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" /> Re-plan constraint
              </button>
            </>
          )}
        </div>
      </div>

      {/* Red overload banner when load >= 100% */}
      {data && data.constraint_load_pct >= 100 && (
        <div className="bg-[var(--bad-bg)] border border-[var(--bad)] text-[var(--bad)] rounded-md px-4 py-2.5 flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="inline-flex items-center gap-2 font-semibold">
            <AlertTriangle className="w-4 h-4 shrink-0" />
            <span>
              Constraint overloaded ({data.constraint_load_pct}% — {data.overload_hours} h over capacity in the next {data.horizon_days} days).
            </span>
          </div>
          {canEditConstraint && (
            <button
              type="button"
              onClick={() => {
                const cRow = data.load.find((r) => r.resource_key === data.constraint_resource_key);
                openExtraTimeForGroup(cRow?.group_id);
              }}
              className="h-7 px-3 rounded bg-[var(--bad)] text-white font-semibold inline-flex items-center gap-1 cursor-pointer"
            >
              <Clock className="w-3.5 h-3.5" /> Add extra time
            </button>
          )}
        </div>
      )}

      {/* Tabs */}
      <div className="flex flex-wrap gap-1 border-b border-[var(--ln)] text-xs">
        {([
          { key: 'load', label: 'Load' },
          { key: 'drum', label: 'Drum' },
          { key: 'buffers', label: 'Buffers' },
          { key: 'release', label: `Release queue (${data?.release_queue?.length || 0})` },
        ] as Array<{ key: TabKey; label: string }>).map((t) => (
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

      {/* LOAD TAB */}
      {tab === 'load' && (
        <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2.5 py-2">Resource</th>
                <th className="px-2.5 py-2">Type</th>
                <th className="px-2.5 py-2 text-right">Units</th>
                <th className="px-2.5 py-2 text-right">Available h</th>
                <th className="px-2.5 py-2 text-right">Effective h</th>
                <th className="px-2.5 py-2 text-right">Downtime h</th>
                <th className="px-2.5 py-2 text-right">Required h</th>
                <th className="px-2.5 py-2 w-40">Load %</th>
                <th className="px-2.5 py-2">Status</th>
                <th className="px-2.5 py-2 text-right">Actions</th>
              </tr>
            </thead>
            <tbody>
              {loading && !data ? (
                <tr><td colSpan={10} className="px-3 py-6 text-center text-[var(--mu)]">Loading load profile...</td></tr>
              ) : !data?.load?.length ? (
                <tr><td colSpan={10} className="px-3 py-6 text-center text-[var(--mu)]">No machine groups or skill pools configured.</td></tr>
              ) : (
                data.load.map((r) => (
                  <tr key={r.resource_key} className="border-b border-[var(--ln)]/70">
                    <td className="px-2.5 py-2 font-medium">{r.resource_name}</td>
                    <td className="px-2.5 py-2 text-[var(--mu)]">{r.resource_type}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{r.machine_count}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{r.available_hours}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{r.effective_hours}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{r.downtime_hours}</td>
                    <td className="px-2.5 py-2 text-right tabular-nums">{r.required_hours}</td>
                    <td className="px-2.5 py-2">
                      <div className="flex items-center gap-2">
                        <div className="flex-1 h-2 bg-[var(--muted-bg)] rounded overflow-hidden">
                          <div
                            className={`h-full ${
                              r.load_pct >= 100
                                ? 'bg-[var(--bad)]'
                                : r.status === 'Constraint'
                                  ? 'bg-[var(--warn)]'
                                  : 'bg-[var(--ac)]'
                            }`}
                            style={{ width: `${Math.min(100, r.load_pct)}%` }}
                          />
                        </div>
                        <span className="tabular-nums font-semibold w-10 text-right">{r.load_pct}%</span>
                      </div>
                    </td>
                    <td className={`px-2.5 py-2 font-semibold ${
                      r.status === 'Constraint' ? 'text-[var(--bad)]' : r.status === 'Near-constraint' ? 'text-[var(--warn)]' : 'text-[var(--ok)]'
                    }`}>
                      {r.status}
                    </td>
                    <td className="px-2.5 py-2 text-right whitespace-nowrap">
                      <div className="inline-flex items-center gap-2">
                        {canEditConstraint && r.group_id && (
                          <button
                            type="button"
                            onClick={() => openExtraTimeForGroup(r.group_id)}
                            className="text-[var(--ac)] underline cursor-pointer"
                          >
                            Add extra time
                          </button>
                        )}
                        <Link to="/schedule" className="underline">Open schedule</Link>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* DRUM TAB */}
      {tab === 'drum' && (
        <div className="flex flex-col gap-3 text-xs">
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md px-3 py-2.5 flex flex-wrap items-center justify-between gap-2">
            <div>
              <div className="font-semibold">
                Constraint idle in the next 3 days: <span className="tabular-nums">{data?.idle_next_3_days_hours ?? 0} h</span>
              </div>
              {data && Object.keys(data.idle_reasons_summary).length > 0 && (
                <div className="text-[var(--mu)] mt-0.5">
                  Reasons:{' '}
                  {Object.entries(data.idle_reasons_summary)
                    .map(([reason, count]) => `${reason} (${count})`)
                    .join(' · ')}
                </div>
              )}
            </div>
            <a
              href="/api/constraint/drum/export.csv"
              className="h-8 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1"
            >
              <Download className="w-3.5 h-3.5" /> Export CSV
            </a>
          </div>

          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2.5 py-2">#</th>
                  <th className="px-2.5 py-2">Machine</th>
                  <th className="px-2.5 py-2">Start</th>
                  <th className="px-2.5 py-2">End</th>
                  <th className="px-2.5 py-2">Order / Batch</th>
                  <th className="px-2.5 py-2">Item</th>
                  <th className="px-2.5 py-2 text-right">Qty</th>
                  <th className="px-2.5 py-2 text-right">Setup m</th>
                  <th className="px-2.5 py-2 text-right">Buffer %</th>
                  <th className="px-2.5 py-2">Upstream</th>
                  <th className="px-2.5 py-2">Material</th>
                  <th className="px-2.5 py-2">Reason</th>
                </tr>
              </thead>
              <tbody>
                {!data?.drum?.length ? (
                  <tr><td colSpan={12} className="px-3 py-6 text-center text-[var(--mu)]">No operations queued on the constraint.</td></tr>
                ) : (
                  data.drum.map((d) => (
                    <tr key={d.operation_id} className="border-b border-[var(--ln)]/70">
                      <td className="px-2.5 py-2 tabular-nums">{d.seq}</td>
                      <td className="px-2.5 py-2">{d.machine_name}</td>
                      <td className="px-2.5 py-2 tabular-nums">{d.planned_start ? formatIstDateTimeShort(d.planned_start) : '—'}</td>
                      <td className="px-2.5 py-2 tabular-nums">{d.planned_end ? formatIstDateTimeShort(d.planned_end) : '—'}</td>
                      <td className="px-2.5 py-2">
                        <Link to={`/orders/${encodeURIComponent(d.order_no)}`} className="font-num underline">{d.order_no}</Link>
                        <div className="text-[var(--mu)] font-num">{d.batch_code}</div>
                      </td>
                      <td className="px-2.5 py-2">{d.item_name}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{d.qty}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{d.setup_applied_min}</td>
                      <td className="px-2.5 py-2 text-right">
                        <span className={`px-1.5 py-0.5 rounded font-semibold tabular-nums ${zoneClass(d.zone)}`}>
                          {d.buffer_pct}%
                        </span>
                      </td>
                      <td className="px-2.5 py-2">{d.upstream_status}</td>
                      <td className={`px-2.5 py-2 font-medium ${d.material_status === 'Short' ? 'text-[var(--bad)]' : 'text-[var(--ok)]'}`}>
                        {d.material_status}
                      </td>
                      <td className="px-2.5 py-2 text-[var(--mu)]">{d.idle_reason}</td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* BUFFERS TAB */}
      {tab === 'buffers' && (
        <div className="flex flex-col gap-3 text-xs">
          <div className="flex flex-wrap items-center gap-2">
            {(['All', 'Red', 'Yellow', 'Green'] as const).map((z) => {
              const count = z === 'All'
                ? data?.buffers?.length || 0
                : data?.zone_counts?.[z] || 0;
              return (
                <button
                  key={z}
                  type="button"
                  onClick={() => setZoneFilter(z)}
                  className={`h-8 px-3 rounded border cursor-pointer tabular-nums ${
                    zoneFilter === z ? 'border-[var(--ac)] bg-[var(--muted-bg)] font-semibold' : 'border-[var(--ln)] bg-[var(--sf)]'
                  } ${z === 'Red' ? 'text-[var(--bad)]' : z === 'Yellow' ? 'text-[var(--warn)]' : z === 'Green' ? 'text-[var(--ok)]' : ''}`}
                >
                  {z}: {count}
                </button>
              );
            })}
          </div>

          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2.5 py-2">Order / Batch</th>
                  <th className="px-2.5 py-2">Customer</th>
                  <th className="px-2.5 py-2">Due</th>
                  <th className="px-2.5 py-2 text-right">Constraint %</th>
                  <th className="px-2.5 py-2 text-right">Shipping %</th>
                  <th className="px-2.5 py-2 text-right">Max % / Zone</th>
                  <th className="px-2.5 py-2">Where now</th>
                  <th className="px-2.5 py-2">Reason</th>
                  <th className="px-2.5 py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {filteredBuffers.length === 0 ? (
                  <tr><td colSpan={9} className="px-3 py-6 text-center text-[var(--mu)]">No batches in this buffer zone.</td></tr>
                ) : (
                  filteredBuffers.map((b) => (
                    <tr key={b.batch_id} className="border-b border-[var(--ln)]/70">
                      <td className="px-2.5 py-2 font-num">
                        <div className="font-semibold">{b.order_no}</div>
                        <div className="text-[var(--mu)]">{b.batch_code}</div>
                      </td>
                      <td className="px-2.5 py-2">{b.customer_name}</td>
                      <td className="px-2.5 py-2 tabular-nums">{b.due_date}</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{b.constraint_penetration_pct}%</td>
                      <td className="px-2.5 py-2 text-right tabular-nums">{b.shipping_penetration_pct}%</td>
                      <td className="px-2.5 py-2 text-right">
                        <span className={`px-1.5 py-0.5 rounded font-semibold tabular-nums ${zoneClass(b.zone)}`}>
                          {b.penetration_pct}% {b.zone}
                        </span>
                      </td>
                      <td className="px-2.5 py-2">{b.where_now}</td>
                      <td className="px-2.5 py-2">{b.reason}</td>
                      <td className="px-2.5 py-2 text-right">
                        <Link to={`/orders/${encodeURIComponent(b.order_no)}`} className="underline">Open order</Link>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* RELEASE QUEUE TAB (Rope) */}
      {tab === 'release' && (
        <div className="flex flex-col gap-3 text-xs">
          <div className="flex items-center justify-between">
            <p className="m-0 text-[var(--mu)]">Planned batches ordered by planned release date (Rope).</p>
            {canEditConstraint && dueBatchCount > 0 && (
              <button
                type="button"
                onClick={() => setShowReleaseAll(true)}
                className="h-8 px-3 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer"
              >
                Release all due ({dueBatchCount})
              </button>
            )}
          </div>
          <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                  <th className="px-2.5 py-2">Order / Batch</th>
                  <th className="px-2.5 py-2">Due date</th>
                  <th className="px-2.5 py-2">Planned release</th>
                  <th className="px-2.5 py-2">Material</th>
                  <th className="px-2.5 py-2 text-right">Std mat cost</th>
                  <th className="px-2.5 py-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {!data?.release_queue?.length ? (
                  <tr><td colSpan={6} className="px-3 py-6 text-center text-[var(--mu)]">No Planned batches waiting for release.</td></tr>
                ) : (
                  data.release_queue.map((r) => (
                    <tr key={r.batch_id} className="border-b border-[var(--ln)]/70">
                      <td className="px-2.5 py-2 font-num">
                        <Link to={`/orders/${encodeURIComponent(r.order_no)}`} className="font-semibold underline">{r.order_no}</Link>
                        <div className="text-[var(--mu)]">{r.batch_code}</div>
                      </td>
                      <td className="px-2.5 py-2 tabular-nums">{r.due_date}</td>
                      <td className={`px-2.5 py-2 tabular-nums ${r.due_for_release ? 'text-[var(--warn)] font-semibold' : ''}`}>
                        {r.planned_release_date ? formatIstDateTimeShort(r.planned_release_date) : '—'}
                      </td>
                      <td className={`px-2.5 py-2 font-medium ${r.material_status === 'Short' ? 'text-[var(--bad)]' : 'text-[var(--ok)]'}`}>
                        {r.material_status}
                      </td>
                      <td className="px-2.5 py-2 text-right tabular-nums">₹{r.std_material_cost.toLocaleString('en-IN')}</td>
                      <td className="px-2.5 py-2 text-right">
                        {canEditConstraint && (
                          <button
                            type="button"
                            onClick={() => handleReleaseBatch(r.batch_id)}
                            className="h-7 px-2.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] font-medium cursor-pointer"
                          >
                            Release batch
                          </button>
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

      {/* Pin Constraint Drawer */}
      <Drawer open={showPin} title="Pin constraint resource" widthClass="max-w-sm" onClose={() => setShowPin(false)}>
        <form onSubmit={handlePin} className="flex flex-col gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Resource</span>
            <select
              required
              value={pinKey}
              onChange={(e) => setPinKey(e.target.value)}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            >
              {(data?.load || []).map((r) => (
                <option key={r.resource_key} value={r.resource_key}>
                  {r.resource_name} ({r.load_pct}%)
                </option>
              ))}
            </select>
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowPin(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button type="submit" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
              Pin resource
            </button>
          </div>
        </form>
      </Drawer>

      {/* Release All Due Confirmation Drawer */}
      <Drawer open={showReleaseAll} title="Release all due batches" widthClass="max-w-xs" onClose={() => setShowReleaseAll(false)}>
        <div className="flex flex-col gap-3 text-xs">
          <p className="m-0">Release {dueBatchCount} batches?</p>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowReleaseAll(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button
              type="button"
              onClick={handleReleaseAllDue}
              className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer"
            >
              Confirm release
            </button>
          </div>
        </div>
      </Drawer>

      {/* Add Extra Time Drawer (Section 26.7) */}
      <Drawer open={showExtraTime} title="Add extra time" widthClass="max-w-sm" onClose={() => setShowExtraTime(false)}>
        <form onSubmit={handleSaveExtraTime} className="flex flex-col gap-3 text-xs">
          <div className="flex gap-3">
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                checked={extraForm.target_type === 'group'}
                onChange={() => setExtraForm((p) => ({ ...p, target_type: 'group' }))}
              />
              <span>Machine group</span>
            </label>
            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="radio"
                checked={extraForm.target_type === 'machine'}
                onChange={() => setExtraForm((p) => ({ ...p, target_type: 'machine' }))}
              />
              <span>Single machine</span>
            </label>
          </div>

          {extraForm.target_type === 'group' ? (
            <label className="flex flex-col gap-1">
              <span>Machine group</span>
              <select
                required
                value={extraForm.machine_group_id}
                onChange={(e) => setExtraForm((p) => ({ ...p, machine_group_id: e.target.value }))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                {groups.map((g) => <option key={g.id} value={g.id}>{g.code} — {g.name}</option>)}
              </select>
            </label>
          ) : (
            <label className="flex flex-col gap-1">
              <span>Machine</span>
              <select
                required
                value={extraForm.machine_id}
                onChange={(e) => setExtraForm((p) => ({ ...p, machine_id: e.target.value }))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                {machines.map((m) => <option key={m.id} value={m.id}>{m.code} — {m.name}</option>)}
              </select>
            </label>
          )}

          <label className="flex flex-col gap-1">
            <span>Date (today or later)</span>
            <input
              type="date"
              required
              min={toIstDateOnly(new Date())}
              value={extraForm.exception_date}
              onChange={(e) => setExtraForm((p) => ({ ...p, exception_date: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <div className="grid grid-cols-2 gap-2">
            <label className="flex flex-col gap-1">
              <span>Start time</span>
              <input
                type="time"
                required
                value={extraForm.start_time}
                onChange={(e) => setExtraForm((p) => ({ ...p, start_time: e.target.value }))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span>End time (max +12 h)</span>
              <input
                type="time"
                required
                value={extraForm.end_time}
                onChange={(e) => setExtraForm((p) => ({ ...p, end_time: e.target.value }))}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              />
            </label>
          </div>
          <label className="flex flex-col gap-1">
            <span>Reason (required)</span>
            <input
              type="text"
              required
              maxLength={100}
              value={extraForm.reason}
              onChange={(e) => setExtraForm((p) => ({ ...p, reason: e.target.value }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <div className="flex justify-end gap-2">
            <button type="button" onClick={() => setShowExtraTime(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
              Cancel
            </button>
            <button type="submit" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
              Save extra time
            </button>
          </div>
        </form>
      </Drawer>
    </div>
  );
}
