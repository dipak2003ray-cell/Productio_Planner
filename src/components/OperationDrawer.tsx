import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Lock, Unlock, Trash2, UserPlus, ExternalLink } from 'lucide-react';
import { Drawer } from './Drawer';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { formatIstDateTimeShort } from '../shared/planning';

interface OpDetailPayload {
  operation: {
    id: string;
    order_no: string;
    customer_name: string;
    item_code: string;
    item_name: string;
    job_no: string;
    batch_code: string;
    step_code: string;
    name: string;
    status: string;
    machine_group_name: string;
    machine_code: string | null;
    machine_name: string | null;
    planned_start: string | null;
    planned_end: string | null;
    planned_minutes: number;
    setup_applied_min: number;
    input_qty: string | number;
    output_qty: string | number;
    qty_done: string | number;
    uom: string;
    operators_needed: number;
    locked: boolean | null;
    due_date: string;
  };
  materials: Array<{
    id: string;
    item_code: string;
    item_name: string;
    required_qty: string | number;
    issued_qty: string | number;
    uom: string;
    status: string;
  }>;
  assigned: Array<{
    id: string;
    employee_id: string | null;
    employee_name: string | null;
    skill_id: string;
    skill_name: string;
    role: string;
  }>;
  eligible_employees: Array<{
    id: string;
    code: string;
    name: string;
    skill_id: string | null;
    skill_name: string | null;
    level: number | null;
  }>;
  history: Array<{
    id: string;
    action: string;
    created_at: string;
    user_name: string | null;
    after_json: unknown;
  }>;
}

interface OperationDrawerProps {
  operationId: string | null;
  scenarioId?: string;
  onClose: () => void;
  onChanged?: () => void;
}

export function OperationDrawer({ operationId, scenarioId, onClose, onChanged }: OperationDrawerProps) {
  const { showToast, canEdit } = useAuth();
  const [tab, setTab] = useState<'overview' | 'material' | 'people' | 'history'>('overview');
  const [data, setData] = useState<OpDetailPayload | null>(null);
  const [loading, setLoading] = useState(false);
  const [selectedEmpKey, setSelectedEmpKey] = useState('');
  const [assignRole, setAssignRole] = useState<'Operator' | 'Helper'>('Operator');
  const [busy, setBusy] = useState(false);

  const load = async () => {
    if (!operationId) return;
    setLoading(true);
    try {
      const qs = scenarioId ? `?scenario_id=${encodeURIComponent(scenarioId)}` : '';
      const res = await apiFetch<OpDetailPayload>(`/api/operations/${operationId}${qs}`);
      setData(res);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load operation.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (operationId) {
      setTab('overview');
      load();
    } else {
      setData(null);
    }
  }, [operationId, scenarioId]);

  const handleToggleLock = async () => {
    if (!data?.operation) return;
    setBusy(true);
    try {
      await apiFetch(`/api/operations/${data.operation.id}/lock`, {
        method: 'POST',
        body: JSON.stringify({ scenario_id: scenarioId, locked: !data.operation.locked }),
      });
      showToast(data.operation.locked ? 'Unlocked' : 'Locked');
      await load();
      onChanged?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to toggle lock.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleUnschedule = async () => {
    if (!data?.operation) return;
    setBusy(true);
    try {
      await apiFetch(`/api/operations/${data.operation.id}/unschedule`, {
        method: 'POST',
        body: JSON.stringify({ scenario_id: scenarioId }),
      });
      showToast('Operation unscheduled.');
      onChanged?.();
      onClose();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to unschedule.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleAssign = async () => {
    if (!data?.operation || !selectedEmpKey) return;
    const [employee_id, skill_id] = selectedEmpKey.split('|');
    if (!employee_id || !skill_id) {
      showToast('Select an employee with a valid skill.', 'error');
      return;
    }
    setBusy(true);
    try {
      await apiFetch(`/api/operations/${data.operation.id}/assignments`, {
        method: 'POST',
        body: JSON.stringify({ scenario_id: scenarioId, employee_id, skill_id, role: assignRole }),
      });
      setSelectedEmpKey('');
      showToast('Operator assigned.');
      await load();
      onChanged?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to assign operator.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const handleRemoveAssignment = async (assignmentId: string) => {
    if (!data?.operation) return;
    setBusy(true);
    try {
      await apiFetch(`/api/operations/${data.operation.id}/assignments/${assignmentId}`, { method: 'DELETE' });
      showToast('Assignment removed.');
      await load();
      onChanged?.();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to remove assignment.', 'error');
    } finally {
      setBusy(false);
    }
  };

  const op = data?.operation;
  const editable = canEdit('machine_view');

  return (
    <Drawer
      open={Boolean(operationId)}
      title={op ? `${op.order_no} · ${op.step_code} ${op.name}` : 'Operation details'}
      widthClass="max-w-[480px]"
      onClose={onClose}
    >
      {loading || !op ? (
        <div className="text-xs text-[var(--mu)] py-8 text-center">{loading ? 'Loading...' : 'Operation not found.'}</div>
      ) : (
        <div className="flex flex-col gap-3 text-xs">
          {/* Quick actions bar */}
          <div className="flex flex-wrap items-center gap-2 pb-2 border-b border-[var(--ln)]">
            {editable && op.planned_start && (
              <button
                type="button"
                disabled={busy}
                onClick={handleToggleLock}
                className="px-2.5 py-1.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1.5 cursor-pointer"
              >
                {op.locked ? <Unlock className="w-3.5 h-3.5" /> : <Lock className="w-3.5 h-3.5" />}
                {op.locked ? 'Unlock' : 'Lock'}
              </button>
            )}
            {editable && op.planned_start && !['Running', 'Paused', 'Completed'].includes(op.status) && (
              <button
                type="button"
                disabled={busy}
                onClick={handleUnschedule}
                className="px-2.5 py-1.5 border border-[var(--ln)] text-[var(--bad)] rounded hover:bg-[var(--bad-bg)] cursor-pointer"
              >
                Unschedule
              </button>
            )}
            <Link
              to={`/orders/${encodeURIComponent(op.order_no)}`}
              className="ml-auto px-2.5 py-1.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1"
            >
              Open order <ExternalLink className="w-3 h-3" />
            </Link>
          </div>

          {/* Tabs */}
          <div className="flex border-b border-[var(--ln)] gap-1">
            {(['overview', 'material', 'people', 'history'] as const).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setTab(t)}
                className={`px-3 py-1.5 capitalize border-b-2 -mb-px cursor-pointer ${
                  tab === t ? 'border-[var(--ac)] text-[var(--ink)] font-semibold' : 'border-transparent text-[var(--mu)]'
                }`}
              >
                {t}
              </button>
            ))}
          </div>

          {tab === 'overview' && (
            <dl className="grid grid-cols-[120px_1fr] gap-y-2 gap-x-3">
              <dt className="text-[var(--mu)]">Status</dt><dd className="font-semibold">{op.status}{op.locked ? ' (Locked)' : ''}</dd>
              <dt className="text-[var(--mu)]">Order / Batch</dt><dd className="font-num">{op.order_no} / {op.batch_code}</dd>
              <dt className="text-[var(--mu)]">Customer</dt><dd>{op.customer_name}</dd>
              <dt className="text-[var(--mu)]">Item</dt><dd>{op.item_code} — {op.item_name}</dd>
              <dt className="text-[var(--mu)]">Machine</dt><dd>{op.machine_code ? `${op.machine_code} (${op.machine_name})` : `Unassigned (${op.machine_group_name})`}</dd>
              <dt className="text-[var(--mu)]">Planned window</dt>
              <dd className="tabular-nums">
                {op.planned_start && op.planned_end
                  ? `${formatIstDateTimeShort(op.planned_start)} – ${formatIstDateTimeShort(op.planned_end)}`
                  : 'Not scheduled'}
              </dd>
              <dt className="text-[var(--mu)]">Run / Setup</dt><dd className="tabular-nums">{op.planned_minutes} min / {op.setup_applied_min || 0} min</dd>
              <dt className="text-[var(--mu)]">Quantity</dt><dd className="tabular-nums">{Number(op.qty_done || 0)} done / {Number(op.output_qty || 0)} {op.uom}</dd>
              <dt className="text-[var(--mu)]">Due date</dt><dd className="tabular-nums">{String(op.due_date).slice(0, 10)}</dd>
            </dl>
          )}

          {tab === 'material' && (
            <div className="flex flex-col gap-2">
              {data.materials.length === 0 ? (
                <p className="text-[var(--mu)]">No material requirements recorded for this step.</p>
              ) : (
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="border-b border-[var(--ln)] text-left text-[var(--mu)]">
                      <th className="py-1.5">Item</th>
                      <th className="py-1.5 text-right">Need</th>
                      <th className="py-1.5 text-right">Issued</th>
                      <th className="py-1.5">Status</th>
                    </tr>
                  </thead>
                  <tbody>
                    {data.materials.map((m) => (
                      <tr key={m.id} className="border-b border-[var(--ln)]/60">
                        <td className="py-1.5">{m.item_code} {m.item_name}</td>
                        <td className="py-1.5 text-right tabular-nums">{Number(m.required_qty)} {m.uom}</td>
                        <td className="py-1.5 text-right tabular-nums">{Number(m.issued_qty)}</td>
                        <td className={`py-1.5 font-medium ${m.status === 'Short' ? 'text-[var(--bad)]' : 'text-[var(--ok)]'}`}>{m.status}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          )}

          {tab === 'people' && (
            <div className="flex flex-col gap-3">
              <div className="text-[var(--mu)]">
                Assigned: <span className="font-semibold text-[var(--ink)]">{data.assigned.length} / {op.operators_needed}</span>
              </div>
              {data.assigned.length === 0 ? (
                <p className="text-[var(--mu)] m-0">No operators assigned yet.</p>
              ) : (
                <ul className="divide-y divide-[var(--ln)] border border-[var(--ln)] rounded">
                  {data.assigned.map((a) => (
                    <li key={a.id} className="px-2.5 py-2 flex items-center justify-between gap-2">
                      <div>
                        <div className="font-medium">{a.employee_name || 'Unassigned'}</div>
                        <div className="text-[11px] text-[var(--mu)]">{a.skill_name} · {a.role}</div>
                      </div>
                      {editable && (
                        <button
                          type="button"
                          onClick={() => handleRemoveAssignment(a.id)}
                          aria-label="Remove assignment"
                          className="p-1 text-[var(--bad)] hover:bg-[var(--bad-bg)] rounded cursor-pointer"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
              {editable && (
                <div className="pt-2 border-t border-[var(--ln)] flex flex-col gap-2">
                  <div className="font-semibold">Assign operator</div>
                  <div className="flex gap-2">
                    <select
                      value={selectedEmpKey}
                      onChange={(e) => setSelectedEmpKey(e.target.value)}
                      className="flex-1 h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                    >
                      <option value="">Select employee & skill...</option>
                      {data.eligible_employees
                        .filter((e) => e.skill_id)
                        .map((e) => (
                          <option key={`${e.id}|${e.skill_id}`} value={`${e.id}|${e.skill_id}`}>
                            {e.name} — {e.skill_name} (L{e.level || 1})
                          </option>
                        ))}
                    </select>
                    <select
                      value={assignRole}
                      onChange={(e) => setAssignRole(e.target.value as 'Operator' | 'Helper')}
                      className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                    >
                      <option value="Operator">Operator</option>
                      <option value="Helper">Helper</option>
                    </select>
                  </div>
                  <button
                    type="button"
                    disabled={busy || !selectedEmpKey}
                    onClick={handleAssign}
                    className="self-start px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                  >
                    <UserPlus className="w-3.5 h-3.5" /> Assign
                  </button>
                </div>
              )}
            </div>
          )}

          {tab === 'history' && (
            <div className="flex flex-col gap-2">
              {data.history.length === 0 ? (
                <p className="text-[var(--mu)]">No history recorded yet.</p>
              ) : (
                <ul className="divide-y divide-[var(--ln)]">
                  {data.history.map((h) => (
                    <li key={h.id} className="py-2">
                      <div className="flex justify-between">
                        <span className="font-semibold">{h.action}</span>
                        <span className="text-[11px] text-[var(--mu)] tabular-nums">{formatIstDateTimeShort(h.created_at)}</span>
                      </div>
                      <div className="text-[11px] text-[var(--mu)]">{h.user_name || 'System'}</div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </Drawer>
  );
}
