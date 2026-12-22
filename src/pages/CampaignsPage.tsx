import { useEffect, useState } from 'react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import type { CampaignGroupView } from '../shared/apiTypes';
import { formatIstDateTimeShort } from '../shared/planning';

export function CampaignsPage() {
  const { canEdit, showToast } = useAuth();
  const [groups, setGroups] = useState<CampaignGroupView[]>([]);
  const [campaignWindowDays, setCampaignWindowDays] = useState(3);
  const [wSetup, setWSetup] = useState(10);
  const [loading, setLoading] = useState(false);

  const load = async () => {
    setLoading(true);
    try {
      const res = await apiFetch<{ campaign_window_days: number; w_setup: number; groups: CampaignGroupView[] }>('/api/campaigns');
      setCampaignWindowDays(res.campaign_window_days);
      setWSetup(res.w_setup);
      setGroups(res.groups || []);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load campaign setup.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, []);

  const editable = canEdit('constraint_edit');

  const saveGlobal = async () => {
    try {
      await apiFetch('/api/campaigns/settings', {
        method: 'PUT',
        body: JSON.stringify({ campaign_window_days: campaignWindowDays, w_setup: wSetup }),
      });
      showToast('Campaign settings saved.');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to save settings.', 'error');
    }
  };

  const toggleFamily = async (groupId: string, nextVal: boolean) => {
    try {
      await apiFetch('/api/campaigns/settings', {
        method: 'PUT',
        body: JSON.stringify({ machine_group_id: groupId, setup_by_family: nextVal }),
      });
      showToast('Group campaign mode updated.');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to update group.', 'error');
    }
  };

  return (
    <div className="flex flex-col gap-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-bold m-0">Campaign Setup (R22)</h1>
        <div className="flex flex-wrap items-center gap-2 bg-[var(--sf)] border border-[var(--ln)] rounded px-3 py-1.5">
          <label className="inline-flex items-center gap-1.5">
            <span>Campaign window (days)</span>
            <input
              type="number"
              min={0}
              max={30}
              disabled={!editable}
              value={campaignWindowDays}
              onChange={(e) => setCampaignWindowDays(Number(e.target.value))}
              className="w-16 h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          <label className="inline-flex items-center gap-1.5">
            <span>w_setup (per hr)</span>
            <input
              type="number"
              min={0}
              max={1000}
              disabled={!editable}
              value={wSetup}
              onChange={(e) => setWSetup(Number(e.target.value))}
              className="w-16 h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            />
          </label>
          {editable && (
            <button type="button" onClick={saveGlobal} className="h-7 px-2.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
              Save
            </button>
          )}
        </div>
      </div>

      {loading ? (
        <div className="p-6 text-center text-[var(--mu)]">Loading campaigns...</div>
      ) : groups.length === 0 ? (
        <div className="p-6 bg-[var(--sf)] border border-[var(--ln)] rounded text-center text-[var(--mu)]">No machine groups configured.</div>
      ) : (
        <div className="flex flex-col gap-3">
          {groups.map((g) => (
            <div key={g.machine_group_id} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 mb-2">
                <div>
                  <span className="font-bold text-sm">{g.name}</span>
                  <span className="text-[var(--mu)] ml-2">({g.code})</span>
                </div>
                <div className="flex items-center gap-4">
                  <span className="tabular-nums">Total setup: <strong>{g.total_setup_min} min</strong> · Saved: <strong className="text-[var(--ok)]">{g.saved_setup_min} min</strong></span>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer">
                    <input
                      type="checkbox"
                      disabled={!editable}
                      checked={g.setup_by_family}
                      onChange={(e) => toggleFamily(g.machine_group_id, e.target.checked)}
                    />
                    Setup by family (D32)
                  </label>
                </div>
              </div>
              {g.operations.length === 0 ? (
                <div className="text-[var(--mu)]">No active operations queued in this group.</div>
              ) : (
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                      <th className="px-2 py-1">Order / Batch</th>
                      <th className="px-2 py-1">Item / Step</th>
                      <th className="px-2 py-1">Family</th>
                      <th className="px-2 py-1">Machine</th>
                      <th className="px-2 py-1">Start</th>
                      <th className="px-2 py-1 text-right">Base setup</th>
                      <th className="px-2 py-1 text-right">Repeat</th>
                      <th className="px-2 py-1 text-right">Applied</th>
                    </tr>
                  </thead>
                  <tbody>
                    {g.operations.map((op) => (
                      <tr key={op.operation_id} className="border-b border-[var(--ln)]/50">
                        <td className="px-2 py-1 font-num">{op.order_no} / {op.batch_code}</td>
                        <td className="px-2 py-1">{op.item_code} · {op.step_code}</td>
                        <td className="px-2 py-1">{op.setup_family || '—'}</td>
                        <td className="px-2 py-1 font-num">{op.machine_code || 'Unsched'}</td>
                        <td className="px-2 py-1 tabular-nums">{op.planned_start ? formatIstDateTimeShort(op.planned_start) : '—'}</td>
                        <td className="px-2 py-1 text-right tabular-nums">{op.setup_min}</td>
                        <td className="px-2 py-1 text-right tabular-nums">{op.repeat_setup_min}</td>
                        <td className={`px-2 py-1 text-right tabular-nums font-semibold ${op.setup_applied_min < op.setup_min ? 'text-[var(--ok)]' : ''}`}>{op.setup_applied_min}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
