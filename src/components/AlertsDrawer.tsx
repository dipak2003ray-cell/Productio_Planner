import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertTriangle, Check, Clock, Info, RefreshCw, XCircle } from 'lucide-react';
import { Drawer } from './Drawer';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import type { AlertItem, AlertsListResponse } from '../shared/apiTypes';
import { formatIstDateTimeShort } from '../shared/planning';

type AlertTab = 'open' | 'critical' | 'acknowledged';

export function AlertsDrawer({
  open,
  onClose,
  onCountsChange,
}: {
  open: boolean;
  onClose: () => void;
  onCountsChange?: (counts: { critical: number; warning: number }) => void;
}) {
  const { canEdit, showToast } = useAuth();
  const navigate = useNavigate();
  const [tab, setTab] = useState<AlertTab>('open');
  const [groupByOrder, setGroupByOrder] = useState(false);
  const [typeFilter, setTypeFilter] = useState('');
  const [sevFilter, setSevFilter] = useState('');
  const [items, setItems] = useState<AlertItem[]>([]);
  const [counts, setCounts] = useState({ open: 0, critical: 0, acknowledged: 0, warning: 0, info: 0 });
  const [loading, setLoading] = useState(false);
  const [confirmAckAll, setConfirmAckAll] = useState(false);

  const load = async () => {
    if (!open) return;
    setLoading(true);
    try {
      const qs = new URLSearchParams({ tab });
      if (typeFilter) qs.set('type', typeFilter);
      if (sevFilter) qs.set('severity', sevFilter);
      const res = await apiFetch<AlertsListResponse>(`/api/alerts?${qs.toString()}`);
      setItems(res.items || []);
      setCounts(res.counts);
      onCountsChange?.({ critical: res.counts.critical, warning: res.counts.warning });
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load alerts.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    load();
  }, [open, tab, typeFilter, sevFilter]);

  const handleAck = async (id: string) => {
    try {
      await apiFetch(`/api/alerts/${id}/acknowledge`, { method: 'POST' });
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to acknowledge alert.', 'error');
    }
  };

  const handleSnooze = async (id: string) => {
    try {
      await apiFetch(`/api/alerts/${id}/snooze`, { method: 'POST' });
      showToast('Alert snoozed for 4 hours.');
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to snooze alert.', 'error');
    }
  };

  const handleAckAll = async () => {
    try {
      const res = await apiFetch<{ acknowledged: number }>('/api/alerts/acknowledge-all', { method: 'POST' });
      setConfirmAckAll(false);
      showToast(`Acknowledged ${res.acknowledged} alert(s).`);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to acknowledge alerts.', 'error');
    }
  };

  const handleEvaluate = async () => {
    try {
      const res = await apiFetch<{ raised: number; resolved: number }>('/api/alerts/evaluate', { method: 'POST' });
      showToast(`Alerts refreshed: ${res.raised} raised, ${res.resolved} resolved.`);
      await load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Alert check failed.', 'error');
    }
  };

  const iconFor = (sev: AlertItem['severity']) => {
    if (sev === 'Critical') return <XCircle className="w-4 h-4 text-[var(--bad)] shrink-0 mt-0.5" />;
    if (sev === 'Warning') return <AlertTriangle className="w-4 h-4 text-[var(--warn)] shrink-0 mt-0.5" />;
    return <Info className="w-4 h-4 text-[var(--ac)] shrink-0 mt-0.5" />;
  };

  const grouped = groupByOrder
    ? Object.entries(
        items.reduce<Record<string, AlertItem[]>>((acc, a) => {
          const key = a.order_no || 'Plant & other';
          if (!acc[key]) acc[key] = [];
          acc[key].push(a);
          return acc;
        }, {}),
      )
    : [['', items] as const];

  const editable = canEdit('alerts');

  return (
    <Drawer open={open} title="Alerts" widthClass="max-w-[480px]" onClose={onClose}>
      <div className="flex flex-col gap-3 text-xs">
        <div className="flex flex-wrap items-center gap-1 border-b border-[var(--ln)] pb-2">
          {([
            ['open', `Open (${counts.open})`],
            ['critical', `Critical (${counts.critical})`],
            ['acknowledged', `Acknowledged (${counts.acknowledged})`],
          ] as const).map(([k, label]) => (
            <button
              key={k}
              type="button"
              onClick={() => setTab(k)}
              className={`px-2.5 py-1 rounded cursor-pointer ${
                tab === k ? 'bg-[var(--ac)] text-[var(--ac-ink)] font-semibold' : 'hover:bg-[var(--muted-bg)]'
              }`}
            >
              {label}
            </button>
          ))}
          <div className="ml-auto flex items-center gap-1">
            {editable && (
              <button
                type="button"
                onClick={handleEvaluate}
                title="Re-evaluate alerts"
                className="p-1.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
              </button>
            )}
            {editable && tab !== 'acknowledged' && counts.open > 0 && (
              <button
                type="button"
                onClick={() => setConfirmAckAll(true)}
                className="px-2 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
              >
                Acknowledge all
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <input
            placeholder="Type (e.g. A03)"
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value.toUpperCase())}
            className="h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] w-28"
          />
          <select
            value={sevFilter}
            onChange={(e) => setSevFilter(e.target.value)}
            className="h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
          >
            <option value="">All severities</option>
            <option value="Critical">Critical</option>
            <option value="Warning">Warning</option>
            <option value="Info">Info</option>
          </select>
          <label className="inline-flex items-center gap-1 cursor-pointer ml-auto">
            <input type="checkbox" checked={groupByOrder} onChange={(e) => setGroupByOrder(e.target.checked)} />
            Group by order
          </label>
        </div>

        {confirmAckAll && (
          <div className="p-2.5 border border-[var(--warn)] bg-[var(--warn-bg)] rounded flex items-center justify-between gap-2">
            <span>Acknowledge all {counts.open} alerts?</span>
            <div className="flex gap-1.5">
              <button type="button" onClick={() => setConfirmAckAll(false)} className="px-2 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] cursor-pointer">
                Cancel
              </button>
              <button type="button" onClick={handleAckAll} className="px-2 py-1 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
                Confirm
              </button>
            </div>
          </div>
        )}

        {loading ? (
          <p className="text-[var(--mu)] m-0 py-4 text-center">Loading alerts...</p>
        ) : items.length === 0 ? (
          <p className="text-[var(--mu)] m-0 py-6 text-center">No alerts in this view.</p>
        ) : (
          <div className="flex flex-col gap-2">
            {grouped.map(([grp, list]) => (
              <div key={grp || 'all'} className="flex flex-col gap-1.5">
                {groupByOrder && <div className="font-semibold text-[var(--mu)] pt-1">{grp}</div>}
                {list.map((a) => (
                  <div key={a.id} className="p-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] flex flex-col gap-1.5">
                    <div className="flex items-start gap-2">
                      {iconFor(a.severity)}
                      <div className="min-w-0 flex-1">
                        <div className="font-medium leading-snug">{a.message}</div>
                        <div className="text-[11px] text-[var(--mu)] mt-0.5 tabular-nums">
                          {a.alert_type} · {a.severity} · {formatIstDateTimeShort(a.raised_at)}
                        </div>
                      </div>
                    </div>
                    <div className="flex items-center gap-1.5 pl-6">
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          navigate(a.link_path || '/');
                        }}
                        className="px-2 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                      >
                        Open
                      </button>
                      {editable && !a.acknowledged_at && (
                        <>
                          <button
                            type="button"
                            onClick={() => handleAck(a.id)}
                            className="px-2 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Check className="w-3 h-3" /> Acknowledge
                          </button>
                          <button
                            type="button"
                            onClick={() => handleSnooze(a.id)}
                            className="px-2 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer"
                          >
                            <Clock className="w-3 h-3" /> Snooze 4 h
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </Drawer>
  );
}
