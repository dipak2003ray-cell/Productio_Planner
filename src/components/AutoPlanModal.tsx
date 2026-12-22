import { useEffect, useRef, useState } from 'react';
import { Loader2, Play, Check, X } from 'lucide-react';
import { Drawer } from './Drawer';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';

interface AutoPlanJobStatus {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  progress_label?: string;
  elapsed_seconds?: number;
  error_message?: string | null;
  result?: {
    method?: string;
    note?: string;
    toast?: string;
    placements?: Array<{ operation_id: string; machine_id: string; planned_start: string; planned_end: string }>;
    before?: { late_orders?: number; on_time_pct?: number; setup_minutes?: number; unscheduled?: number };
    after?: { late_orders?: number; on_time_pct?: number; setup_minutes?: number; unscheduled?: number };
  } | null;
}

interface AutoPlanModalProps {
  open: boolean;
  scenarioId?: string;
  defaultScope?: 'all' | 'late_only' | 'group' | 'machine' | 'order';
  defaultMachineId?: string;
  defaultGroupId?: string;
  defaultOrderNo?: string;
  onClose: () => void;
  onApplied?: (targetScenarioId: string) => void;
}

export function AutoPlanModal({
  open,
  scenarioId,
  defaultScope = 'all',
  defaultMachineId,
  defaultGroupId,
  defaultOrderNo,
  onClose,
  onApplied,
}: AutoPlanModalProps) {
  const { showToast } = useAuth();
  const [scope, setScope] = useState<'all' | 'late_only' | 'group' | 'machine' | 'order'>(defaultScope);
  const [allowMoveGroup, setAllowMoveGroup] = useState(false);
  const [timeLimitSec, setTimeLimitSec] = useState(30);
  const [jobId, setJobId] = useState<string | null>(null);
  const [job, setJob] = useState<AutoPlanJobStatus | null>(null);
  const [scenarioName, setScenarioName] = useState('');
  const [applying, setApplying] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    if (open) {
      setScope(defaultScope);
      setJobId(null);
      setJob(null);
      setScenarioName('');
    } else if (timerRef.current) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, [open, defaultScope]);

  useEffect(() => {
    if (!jobId) return;
    const poll = async () => {
      try {
        const res = await apiFetch<AutoPlanJobStatus>(`/api/jobs/${jobId}`);
        setJob(res);
        if (['succeeded', 'failed', 'cancelled'].includes(res.status)) {
          if (timerRef.current) {
            window.clearInterval(timerRef.current);
            timerRef.current = null;
          }
        }
      } catch (err) {
        if (timerRef.current) {
          window.clearInterval(timerRef.current);
          timerRef.current = null;
        }
        const message = err instanceof Error ? err.message : 'Unable to check job status.';
        setJob((prev) => ({
          id: prev?.id || jobId,
          status: 'failed',
          error_message: message,
        }));
        showToast(message, 'error');
      }
    };
    poll();
    timerRef.current = window.setInterval(poll, 2000);
    return () => {
      if (timerRef.current) {
        window.clearInterval(timerRef.current);
        timerRef.current = null;
      }
    };
  }, [jobId]);

  const handleStart = async () => {
    try {
      const res = await apiFetch<{ id?: string; job_id?: string; status?: string }>('/api/auto-plan', {
        method: 'POST',
        body: JSON.stringify({
          scenario_id: scenarioId,
          scope,
          machine_id: scope === 'machine' ? defaultMachineId : undefined,
          group_id: scope === 'group' ? defaultGroupId : undefined,
          order_no: scope === 'order' ? defaultOrderNo : undefined,
          allow_move_group: allowMoveGroup,
          time_limit_sec: timeLimitSec,
        }),
      });
      const jid = res.id || res.job_id || '';
      if (!jid) throw new Error('Auto-plan job ID missing in response.');
      setJobId(jid);
      setJob({ id: jid, status: 'queued', elapsed_seconds: 0, progress_label: 'Planning... 0 seconds' });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to start auto-plan.', 'error');
    }
  };

  const handleCancel = async () => {
    if (!jobId) return;
    try {
      await apiFetch(`/api/jobs/${jobId}/cancel`, { method: 'POST' });
      showToast('Auto-plan cancelled.');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to cancel job.', 'error');
    }
  };

  const handleApply = async (asScenario: boolean) => {
    if (!jobId) return;
    if (asScenario && scenarioName.trim().length < 2) {
      showToast('Enter a scenario name (2–40 characters).', 'error');
      return;
    }
    setApplying(true);
    try {
      const res = await apiFetch<{ scenario_id: string; applied?: number }>(`/api/jobs/${jobId}/apply`, {
        method: 'POST',
        body: JSON.stringify({
          scenario_id: scenarioId,
          as_new_scenario_name: asScenario ? scenarioName.trim() : undefined,
        }),
      });
      showToast(asScenario ? `Applied to new scenario "${scenarioName.trim()}".` : `Applied ${res.applied ?? 0} planned operations.`);
      onApplied?.(res.scenario_id);
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to apply auto-plan.', 'error');
    } finally {
      setApplying(false);
    }
  };

  const isRunning = job && ['queued', 'running'].includes(job.status);

  return (
    <Drawer open={open} title="Auto-plan" widthClass="max-w-lg" onClose={onClose}>
      <div className="flex flex-col gap-4 text-xs">
        {!job && (
          <>
            <p className="text-[var(--mu)] m-0">
              Runs the scheduler engine through the background job queue using your plant calendars, shifts, holidays, and setup families. Locked and frozen operations stay untouched.
            </p>
            <label className="flex flex-col gap-1">
              <span className="font-semibold">Scope</span>
              <select
                value={scope}
                onChange={(e) => setScope(e.target.value as typeof scope)}
                className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
              >
                <option value="all">All unlocked future operations</option>
                <option value="late_only">Late orders only</option>
                {defaultGroupId && <option value="group">Selected machine group</option>}
                {defaultMachineId && <option value="machine">Selected machine</option>}
                {defaultOrderNo && <option value="order">Order {defaultOrderNo}</option>}
              </select>
            </label>
            <label className="flex items-center gap-2 cursor-pointer">
              <input
                type="checkbox"
                checked={allowMoveGroup}
                onChange={(e) => setAllowMoveGroup(e.target.checked)}
              />
              <span>Allow moving operations to sibling machines in the same group</span>
            </label>
            <label className="flex flex-col gap-1">
              <span className="font-semibold">Time limit (seconds)</span>
              <input
                type="number"
                min={5}
                max={300}
                value={timeLimitSec}
                onChange={(e) => setTimeLimitSec(Number(e.target.value) || 30)}
                className="h-8 px-2 w-28 border border-[var(--ln)] rounded bg-[var(--sf)] tabular-nums"
              />
            </label>
            <div className="flex justify-end gap-2 pt-2 border-t border-[var(--ln)]">
              <button type="button" onClick={onClose} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
                Cancel
              </button>
              <button
                type="button"
                onClick={handleStart}
                className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1.5 cursor-pointer"
              >
                <Play className="w-3.5 h-3.5" /> Start auto-plan
              </button>
            </div>
          </>
        )}

        {isRunning && (
          <div className="py-6 flex flex-col items-center gap-3">
            <Loader2 className="w-7 h-7 animate-spin text-[var(--ac)]" />
            <div className="font-semibold text-sm tabular-nums">
              {job.progress_label || `Planning... ${job.elapsed_seconds ?? 0} seconds`}
            </div>
            <button
              type="button"
              onClick={handleCancel}
              className="mt-2 px-3 py-1.5 border border-[var(--ln)] text-[var(--bad)] rounded hover:bg-[var(--bad-bg)] inline-flex items-center gap-1.5 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" /> Cancel
            </button>
          </div>
        )}

        {job && job.status === 'failed' && (
          <div className="p-3 bg-[var(--bad-bg)] text-[var(--bad)] border border-[var(--bad)] rounded">
            <div className="font-semibold">Auto-plan failed</div>
            <p className="m-0 mt-1">{job.error_message || 'Unexpected engine error.'}</p>
            <div className="mt-3 flex justify-end">
              <button type="button" onClick={onClose} className="px-3 py-1.5 border border-[var(--ln)] bg-[var(--sf)] text-[var(--ink)] rounded cursor-pointer">
                Close
              </button>
            </div>
          </div>
        )}

        {job && job.status === 'cancelled' && (
          <div className="p-3 bg-[var(--sf-2)] border border-[var(--ln)] rounded">
            <div className="font-semibold">Auto-plan cancelled</div>
            <div className="mt-3 flex justify-end">
              <button type="button" onClick={onClose} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">
                Close
              </button>
            </div>
          </div>
        )}

        {job && job.status === 'succeeded' && (
          <div className="flex flex-col gap-3">
            <div className="p-3 bg-[var(--ok-bg)] border border-[var(--ok)]/40 rounded">
              <div className="font-semibold text-[var(--ok)]">
                Plan ready ({job.result?.placements?.length ?? 0} operations placed)
              </div>
              {(job.result?.note || job.result?.toast) && (
                <div className="text-[var(--ink)] mt-1">{job.result.note || job.result.toast}</div>
              )}
            </div>

            {job.result?.before && job.result?.after && (
              <table className="w-full border-collapse text-xs border border-[var(--ln)]">
                <thead>
                  <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left">
                    <th className="px-2.5 py-1.5">Metric</th>
                    <th className="px-2.5 py-1.5 text-right">Before</th>
                    <th className="px-2.5 py-1.5 text-right">After</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className="border-b border-[var(--ln)]">
                    <td className="px-2.5 py-1.5">Late orders</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums">{job.result.before.late_orders ?? '—'}</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{job.result.after.late_orders ?? '—'}</td>
                  </tr>
                  <tr className="border-b border-[var(--ln)]">
                    <td className="px-2.5 py-1.5">On-time %</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums">{job.result.before.on_time_pct ?? '—'}%</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{job.result.after.on_time_pct ?? '—'}%</td>
                  </tr>
                  <tr className="border-b border-[var(--ln)]">
                    <td className="px-2.5 py-1.5">Setup minutes</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums">{job.result.before.setup_minutes ?? '—'}</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{job.result.after.setup_minutes ?? '—'}</td>
                  </tr>
                  <tr>
                    <td className="px-2.5 py-1.5">Unscheduled</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums">{job.result.before.unscheduled ?? '—'}</td>
                    <td className="px-2.5 py-1.5 text-right tabular-nums font-semibold">{job.result.after.unscheduled ?? '—'}</td>
                  </tr>
                </tbody>
              </table>
            )}

            <div className="pt-2 border-t border-[var(--ln)] flex flex-col gap-2">
              <div className="flex gap-2">
                <input
                  type="text"
                  placeholder="Optional: Try this in a new scenario..."
                  value={scenarioName}
                  onChange={(e) => setScenarioName(e.target.value)}
                  maxLength={40}
                  className="flex-1 h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                />
                <button
                  type="button"
                  disabled={applying || scenarioName.trim().length < 2}
                  onClick={() => handleApply(true)}
                  className="px-3 py-1.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] font-medium cursor-pointer disabled:opacity-50"
                >
                  Try in scenario
                </button>
              </div>
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer"
                >
                  Discard
                </button>
                <button
                  type="button"
                  disabled={applying}
                  onClick={() => handleApply(false)}
                  className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <Check className="w-3.5 h-3.5" /> Apply
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </Drawer>
  );
}
