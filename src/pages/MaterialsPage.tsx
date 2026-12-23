import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Download, Plus, Upload } from 'lucide-react';
import { apiFetch } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { Drawer } from '../components/Drawer';
import type {
  IssueQueueRow,
  MaterialDemandRow,
  MaterialOverviewRow,
  MaterialProjectionDay,
  MaterialShortageRow,
  MaterialSupplyReceipt,
  PurchaseRequestItem,
} from '../shared/apiTypes';
import { formatIstDateTimeShort } from '../shared/planning';
import { toIstDateOnly } from '../shared/orders';

type Tab = 'overview' | 'shortages' | 'issue_queue' | 'purchase_requests';

export function MaterialsPage() {
  const { canEdit, showToast } = useAuth();
  const [searchParams] = useSearchParams();
  const [tab, setTab] = useState<Tab>(() => {
    const q = searchParams.get('tab');
    return q === 'shortages' || q === 'issue_queue' || q === 'purchase_requests' || q === 'overview' ? q : 'overview';
  });
  const [statusFilter, setStatusFilter] = useState('');
  const [search, setSearch] = useState('');
  const [overview, setOverview] = useState<MaterialOverviewRow[]>([]);
  const [shortages, setShortages] = useState<MaterialShortageRow[]>([]);
  const [queue, setQueue] = useState<IssueQueueRow[]>([]);
  const [prs, setPrs] = useState<PurchaseRequestItem[]>([]);
  const [loading, setLoading] = useState(false);

  // Item drawer
  const [drawerItem, setDrawerItem] = useState<{
    item: { id: string; code: string; name: string; uom: string };
    summary: { on_hand: number; reserved: number; available: number; projection_days: MaterialProjectionDay[] };
    demand: MaterialDemandRow[];
    stores: Array<{ id: string; store: string; on_hand_qty: number; avg_cost_paise: number }>;
    receipts: MaterialSupplyReceipt[];
  } | null>(null);
  const [drawerTab, setDrawerTab] = useState<'projection' | 'demand' | 'supply'>('projection');

  // Dialog states
  const [issueTarget, setIssueTarget] = useState<{ row: IssueQueueRow; isReturn: boolean } | null>(null);
  const [issueForm, setIssueForm] = useState({ store: '', qty: '', reason: '', note: '' });

  const [showAdj, setShowAdj] = useState(false);
  const [adjForm, setAdjForm] = useState({ item_id: '', store: '', type: 'Count correction' as 'Count correction' | 'Receipt', qty: '', unit_cost: '', reason: '' });

  const [prModal, setPrModal] = useState<{ item_id: string; item_name: string; qty: number; need_by: string; reason: string } | null>(null);
  const [markOrderedPr, setMarkOrderedPr] = useState<PurchaseRequestItem | null>(null);
  const [poForm, setPoForm] = useState({ po_no: '', supplier: '', ordered_qty: '', expected_date: '' });
  const [editingReceipt, setEditingReceipt] = useState<MaterialSupplyReceipt | null>(null);
  const [receiptForm, setReceiptForm] = useState({ po_no: '', supplier: '', qty: '', expected_date: '', status: 'Open' });

  const [showImport, setShowImport] = useState(false);
  const [importFile, setImportFile] = useState<File | null>(null);
  const [importPreview, setImportPreview] = useState<{ stock_rows: Array<{ row: number; item_code: string; store: string; on_hand_qty: number; error?: string }>; receipt_rows: Array<{ row: number; item_code: string; po_no: string; qty: number; error?: string }> } | null>(null);

  const loadAll = async () => {
    setLoading(true);
    try {
      const qs = new URLSearchParams();
      if (statusFilter) qs.set('status', statusFilter);
      if (search.trim()) qs.set('search', search.trim());
      if (tab === 'overview') {
        const res = await apiFetch<{ items: MaterialOverviewRow[] }>(`/api/materials/overview?${qs.toString()}`);
        setOverview(res.items || []);
      } else if (tab === 'shortages') {
        const res = await apiFetch<{ items: MaterialShortageRow[] }>('/api/materials/shortages');
        setShortages(res.items || []);
      } else if (tab === 'issue_queue') {
        const res = await apiFetch<{ items: IssueQueueRow[] }>('/api/materials/issue-queue');
        setQueue(res.items || []);
      } else {
        const res = await apiFetch<{ items: PurchaseRequestItem[] }>('/api/materials/purchase-requests');
        setPrs(res.items || []);
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load materials.', 'error');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadAll();
  }, [tab, statusFilter, search]);

  const openItemDrawer = async (itemId: string) => {
    try {
      const res = await apiFetch<NonNullable<typeof drawerItem>>(`/api/materials/items/${itemId}`);
      setDrawerItem(res);
      setDrawerTab('projection');
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to load item details.', 'error');
    }
  };

  const handleIssueSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!issueTarget) return;
    try {
      const path = issueTarget.isReturn ? '/api/materials/return' : '/api/materials/issue';
      const res = await apiFetch<{ toast: string }>(path, {
        method: 'POST',
        body: JSON.stringify({
          requirement_id: issueTarget.row.requirement_id,
          store: issueForm.store,
          qty: Number(issueForm.qty),
          reason: issueForm.reason.trim() || undefined,
          note: issueForm.note.trim() || undefined,
        }),
      });
      showToast(res.toast);
      setIssueTarget(null);
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Issue/Return failed.', 'error');
    }
  };

  const handleAdjSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      await apiFetch('/api/materials/adjustments', {
        method: 'POST',
        body: JSON.stringify({
          item_id: adjForm.item_id,
          store: adjForm.store,
          type: adjForm.type,
          qty: Number(adjForm.qty),
          unit_cost: adjForm.type === 'Receipt' ? Number(adjForm.unit_cost) : undefined,
          reason: adjForm.reason.trim(),
        }),
      });
      showToast('Stock adjustment saved.');
      setShowAdj(false);
      setAdjForm({ item_id: '', store: '', type: 'Count correction', qty: '', unit_cost: '', reason: '' });
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Adjustment failed.', 'error');
    }
  };

  const handleCreatePr = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!prModal) return;
    try {
      const res = await apiFetch<{ request_no: string }>('/api/materials/purchase-requests', {
        method: 'POST',
        body: JSON.stringify({ item_id: prModal.item_id, qty: prModal.qty, need_by: prModal.need_by, reason: prModal.reason }),
      });
      showToast(`Purchase request ${res.request_no} created.`);
      setPrModal(null);
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to create PR.', 'error');
    }
  };

  const handleBulkPr = async () => {
    try {
      const res = await apiFetch<{ count: number }>('/api/materials/purchase-requests/bulk-shortages', { method: 'POST' });
      showToast(`Created ${res.count} purchase request(s).`);
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Bulk PR failed.', 'error');
    }
  };

  const handleMarkOrdered = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!markOrderedPr) return;
    try {
      const res = await apiFetch<{ note: string | null }>(`/api/materials/purchase-requests/${markOrderedPr.id}/mark-ordered`, {
        method: 'POST',
        body: JSON.stringify({
          po_no: poForm.po_no.trim(),
          supplier: poForm.supplier.trim(),
          ordered_qty: Number(poForm.ordered_qty),
          expected_date: poForm.expected_date,
        }),
      });
      showToast(res.note || `Marked ${markOrderedPr.request_no} as ordered.`);
      setMarkOrderedPr(null);
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to mark ordered.', 'error');
    }
  };

  const handleCancelPr = async (id: string) => {
    try {
      await apiFetch(`/api/materials/purchase-requests/${id}/cancel`, { method: 'POST' });
      showToast('Purchase request cancelled.');
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to cancel PR.', 'error');
    }
  };

  const handleSaveReceipt = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingReceipt) return;
    try {
      await apiFetch(`/api/materials/receipts/${encodeURIComponent(editingReceipt.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          po_no: receiptForm.po_no.trim(),
          supplier: receiptForm.supplier.trim(),
          qty: Number(receiptForm.qty),
          expected_date: receiptForm.expected_date,
          status: receiptForm.status,
        }),
      });
      showToast('Expected receipt updated.');
      const curItemId = drawerItem?.item.id;
      setEditingReceipt(null);
      if (curItemId) await openItemDrawer(curItemId);
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Unable to update expected receipt.', 'error');
    }
  };

  const handleCheckImport = async () => {
    if (!importFile) return;
    const fd = new FormData();
    fd.append('file', importFile);
    try {
      const res = await apiFetch<NonNullable<typeof importPreview>>('/api/materials/import/check', { method: 'POST', body: fd });
      setImportPreview(res);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Check failed.', 'error');
    }
  };

  const handleCommitImport = async () => {
    if (!importFile) return;
    const fd = new FormData();
    fd.append('file', importFile);
    try {
      const res = await apiFetch<{ stock_imported: number; receipts_imported: number }>('/api/materials/import/commit', { method: 'POST', body: fd });
      showToast(`Imported ${res.stock_imported} stock row(s) and ${res.receipts_imported} receipt(s).`);
      setShowImport(false);
      setImportFile(null);
      setImportPreview(null);
      await loadAll();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Import failed.', 'error');
    }
  };

  const statusBadge = (s: string) =>
    s === 'Short'
      ? 'bg-[var(--bad-bg)] text-[var(--bad)]'
      : s === 'At risk' || s === 'Covered by incoming'
        ? 'bg-[var(--warn-bg)] text-[var(--warn)]'
        : 'bg-[var(--ok-bg)] text-[var(--ok)]';

  const canAdjust = canEdit('stock_adjust');
  const canRequestPr = canEdit('purchase_request');
  const canProcessPr = canEdit('purchase_process');

  return (
    <div className="flex flex-col gap-3 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h1 className="text-lg font-bold m-0">Materials</h1>
        <div className="flex flex-wrap items-center gap-2">
          {canAdjust && (
            <>
              <button type="button" onClick={() => setShowImport(true)} className="h-8 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer">
                <Upload className="w-3.5 h-3.5" /> Import stock
              </button>
              <button type="button" onClick={() => setShowAdj(true)} className="h-8 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1 cursor-pointer">
                <Plus className="w-3.5 h-3.5" /> Add stock adjustment
              </button>
            </>
          )}
          <a href="/api/materials/export.csv" className="h-8 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] hover:bg-[var(--muted-bg)] inline-flex items-center gap-1">
            <Download className="w-3.5 h-3.5" /> Export CSV
          </a>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap items-center gap-1 border-b border-[var(--ln)] pb-2">
        {([
          ['overview', 'Overview'],
          ['shortages', 'Shortages'],
          ['issue_queue', 'Issue queue'],
          ['purchase_requests', 'Purchase requests'],
        ] as const).map(([k, label]) => (
          <button
            key={k}
            type="button"
            onClick={() => setTab(k)}
            className={`px-3 py-1.5 rounded cursor-pointer ${tab === k ? 'bg-[var(--ac)] text-[var(--ac-ink)] font-semibold' : 'hover:bg-[var(--muted-bg)]'}`}
          >
            {label}
          </button>
        ))}

        {tab === 'overview' && (
          <div className="ml-auto flex items-center gap-2">
            <select value={statusFilter} onChange={(e) => setStatusFilter(e.target.value)} className="h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
              <option value="">All statuses</option>
              <option value="Short">Short</option>
              <option value="At risk">At risk</option>
              <option value="OK">OK</option>
            </select>
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Search code or name" className="h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] w-44" />
          </div>
        )}
        {tab === 'shortages' && canRequestPr && shortages.length > 0 && (
          <button type="button" onClick={handleBulkPr} className="ml-auto h-7 px-2.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">
            Request purchase for all
          </button>
        )}
      </div>

      {/* Tab Content */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-x-auto">
        {loading ? (
          <div className="p-6 text-center text-[var(--mu)]">Loading...</div>
        ) : tab === 'overview' ? (
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2 py-1.5">Code</th>
                <th className="px-2 py-1.5">Name</th>
                <th className="px-2 py-1.5">Unit</th>
                <th className="px-2 py-1.5 text-right">On hand</th>
                <th className="px-2 py-1.5 text-right">Reserved</th>
                <th className="px-2 py-1.5 text-right">Available</th>
                <th className="px-2 py-1.5 text-right">Incoming</th>
                <th className="px-2 py-1.5 text-right">Req 7d</th>
                <th className="px-2 py-1.5 text-right">Req 28d</th>
                <th className="px-2 py-1.5 text-right">Proj 28d</th>
                <th className="px-2 py-1.5">1st short</th>
                <th className="px-2 py-1.5 text-right">Cover (d)</th>
                <th className="px-2 py-1.5">Status</th>
              </tr>
            </thead>
            <tbody>
              {overview.length === 0 ? (
                <tr><td colSpan={13} className="p-6 text-center text-[var(--mu)]">No material items found.</td></tr>
              ) : overview.map((r) => (
                <tr key={r.item_id} onClick={() => openItemDrawer(r.item_id)} className="border-b border-[var(--ln)]/60 hover:bg-[var(--muted-bg)] cursor-pointer">
                  <td className="px-2 py-1.5 font-num font-semibold">{r.code}</td>
                  <td className="px-2 py-1.5">{r.name}</td>
                  <td className="px-2 py-1.5">{r.uom}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{r.on_hand}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{r.reserved}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{r.available}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{r.incoming}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{r.required_next_7}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{r.required_next_28}</td>
                  <td className={`px-2 py-1.5 text-right tabular-nums ${r.projected_28d < 0 ? 'text-[var(--bad)] font-semibold' : ''}`}>{r.projected_28d}</td>
                  <td className="px-2 py-1.5 tabular-nums">{r.first_shortage_date || '—'}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{r.days_of_cover ?? '—'}</td>
                  <td className="px-2 py-1.5"><span className={`px-1.5 py-0.5 rounded font-medium ${statusBadge(r.status)}`}>{r.status}</span></td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : tab === 'shortages' ? (
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2 py-1.5">Needed by</th>
                <th className="px-2 py-1.5">Item</th>
                <th className="px-2 py-1.5 text-right">Short qty</th>
                <th className="px-2 py-1.5">Order / Batch / Step</th>
                <th className="px-2 py-1.5">Customer</th>
                <th className="px-2 py-1.5">Due</th>
                <th className="px-2 py-1.5">Expected receipt</th>
                <th className="px-2 py-1.5">Action</th>
              </tr>
            </thead>
            <tbody>
              {shortages.length === 0 ? (
                <tr><td colSpan={8} className="p-6 text-center text-[var(--mu)]">No material shortages.</td></tr>
              ) : shortages.map((s) => (
                <tr key={s.requirement_id} className="border-b border-[var(--ln)]/60">
                  <td className="px-2 py-1.5 tabular-nums">{s.needed_by ? formatIstDateTimeShort(s.needed_by) : '—'}</td>
                  <td className="px-2 py-1.5 font-medium">{s.item_code} · {s.item_name}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums text-[var(--bad)] font-semibold">{s.short_qty} {s.uom}</td>
                  <td className="px-2 py-1.5 font-num"><Link to={`/orders/${encodeURIComponent(s.order_no)}`} className="hover:underline">{s.order_no}</Link> · B{s.batch_no} · {s.step_name}</td>
                  <td className="px-2 py-1.5">{s.customer_name}</td>
                  <td className="px-2 py-1.5 tabular-nums">{s.due_date}</td>
                  <td className="px-2 py-1.5">{s.expected_receipt ? `${s.expected_receipt.po_no} (${s.expected_receipt.qty} on ${s.expected_receipt.expected_date})` : '—'}</td>
                  <td className="px-2 py-1.5">
                    {canRequestPr && (
                      <button
                        type="button"
                        disabled={Boolean(s.covered_by_open_pr)}
                        title={s.covered_by_open_pr ? `Covered by ${s.covered_by_open_pr}` : 'Request purchase'}
                        onClick={() => setPrModal({
                          item_id: s.item_id,
                          item_name: s.item_name,
                          qty: Math.max(1, s.short_qty),
                          need_by: s.needed_by ? toIstDateOnly(new Date(Date.parse(s.needed_by) - 86_400_000)) : toIstDateOnly(new Date()),
                          reason: s.message,
                        })}
                        className="px-2 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer disabled:opacity-50"
                      >
                        Request purchase
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : tab === 'issue_queue' ? (
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2 py-1.5">Order / Job</th>
                <th className="px-2 py-1.5">Batch</th>
                <th className="px-2 py-1.5">Step</th>
                <th className="px-2 py-1.5">Item</th>
                <th className="px-2 py-1.5 text-right">Required</th>
                <th className="px-2 py-1.5 text-right">Issued</th>
                <th className="px-2 py-1.5 text-right">To issue</th>
                <th className="px-2 py-1.5">Needed by</th>
                <th className="px-2 py-1.5 text-right">On hand</th>
                <th className="px-2 py-1.5">Actions</th>
              </tr>
            </thead>
            <tbody>
              {queue.length === 0 ? (
                <tr><td colSpan={10} className="p-6 text-center text-[var(--mu)]">No released requirements due in lookahead window.</td></tr>
              ) : queue.map((q) => (
                <tr key={q.requirement_id} className="border-b border-[var(--ln)]/60">
                  <td className="px-2 py-1.5 font-num">{q.order_no} / {q.job_no}</td>
                  <td className="px-2 py-1.5 font-num">{q.batch_code}</td>
                  <td className="px-2 py-1.5">{q.step_code} {q.step_name}</td>
                  <td className="px-2 py-1.5">{q.item_name}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{q.required_qty}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{q.issued_qty}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums font-semibold">{q.to_issue}</td>
                  <td className="px-2 py-1.5 tabular-nums">{q.needed_by ? formatIstDateTimeShort(q.needed_by) : '—'}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{q.on_hand} {q.uom}</td>
                  <td className="px-2 py-1.5 flex gap-1">
                    {canAdjust && (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setIssueTarget({ row: q, isReturn: false });
                            setIssueForm({ store: q.stores[0]?.store || '', qty: String(q.to_issue), reason: '', note: '' });
                          }}
                          className="px-2 py-1 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer"
                        >
                          Issue
                        </button>
                        {q.issued_qty > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setIssueTarget({ row: q, isReturn: true });
                              setIssueForm({ store: q.stores[0]?.store || '', qty: String(q.issued_qty), reason: '', note: '' });
                            }}
                            className="px-2 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                          >
                            Return
                          </button>
                        )}
                      </>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <table className="w-full border-collapse text-xs">
            <thead>
              <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                <th className="px-2 py-1.5">PR no</th>
                <th className="px-2 py-1.5">Item</th>
                <th className="px-2 py-1.5 text-right">Qty</th>
                <th className="px-2 py-1.5">Need by</th>
                <th className="px-2 py-1.5">Status</th>
                <th className="px-2 py-1.5">PO / Supplier</th>
                <th className="px-2 py-1.5">Actions</th>
              </tr>
            </thead>
            <tbody>
              {prs.length === 0 ? (
                <tr><td colSpan={7} className="p-6 text-center text-[var(--mu)]">No purchase requests yet.</td></tr>
              ) : prs.map((p) => (
                <tr key={p.id} className="border-b border-[var(--ln)]/60">
                  <td className="px-2 py-1.5 font-num font-semibold">{p.request_no}</td>
                  <td className="px-2 py-1.5">{p.item_code} · {p.item_name}</td>
                  <td className="px-2 py-1.5 text-right tabular-nums">{p.qty} {p.uom}</td>
                  <td className="px-2 py-1.5 tabular-nums">{p.need_by}</td>
                  <td className="px-2 py-1.5">{p.status}</td>
                  <td className="px-2 py-1.5">{p.po_no ? `${p.po_no} · ${p.supplier} (${p.expected_date})` : '—'}</td>
                  <td className="px-2 py-1.5 flex gap-1">
                    {p.status === 'Open' && canProcessPr && (
                      <button
                        type="button"
                        onClick={() => {
                          setMarkOrderedPr(p);
                          setPoForm({ po_no: '', supplier: '', ordered_qty: String(p.qty), expected_date: p.need_by });
                        }}
                        className="px-2 py-1 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer"
                      >
                        Mark ordered
                      </button>
                    )}
                    {p.status === 'Open' && canRequestPr && (
                      <button type="button" onClick={() => handleCancelPr(p.id)} className="px-2 py-1 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer">
                        Cancel request
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* Item Drawer (520px, Section 11.2) */}
      <Drawer open={Boolean(drawerItem)} title={drawerItem ? `${drawerItem.item.code} · ${drawerItem.item.name}` : 'Item'} widthClass="max-w-[520px]" onClose={() => setDrawerItem(null)}>
        {drawerItem && (
          <div className="flex flex-col gap-3 text-xs">
            <div className="flex gap-2">
              {canRequestPr && (
                <button
                  type="button"
                  onClick={() => setPrModal({ item_id: drawerItem.item.id, item_name: drawerItem.item.name, qty: 1, need_by: toIstDateOnly(new Date()), reason: '' })}
                  className="px-2.5 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer"
                >
                  Request purchase
                </button>
              )}
              {canAdjust && (
                <button
                  type="button"
                  onClick={() => {
                    setAdjForm((f) => ({ ...f, item_id: drawerItem.item.id }));
                    setShowAdj(true);
                  }}
                  className="px-2.5 py-1.5 border border-[var(--ln)] rounded cursor-pointer"
                >
                  Add stock adjustment
                </button>
              )}
            </div>
            <div className="flex gap-1 border-b border-[var(--ln)] pb-2">
              {(['projection', 'demand', 'supply'] as const).map((t) => (
                <button key={t} type="button" onClick={() => setDrawerTab(t)} className={`px-2.5 py-1 rounded capitalize cursor-pointer ${drawerTab === t ? 'bg-[var(--muted-bg)] font-semibold' : ''}`}>{t}</button>
              ))}
            </div>
            {drawerTab === 'projection' && (
              <div className="max-h-96 overflow-y-auto">
                <table className="w-full border-collapse text-xs">
                  <thead>
                    <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                      <th className="px-2 py-1">Date</th><th className="px-2 py-1 text-right">Opening</th>
                      <th className="px-2 py-1 text-right">Receipts</th><th className="px-2 py-1 text-right">Req</th>
                      <th className="px-2 py-1 text-right">Closing</th>
                    </tr>
                  </thead>
                  <tbody>
                    {drawerItem.summary.projection_days.map((d) => (
                      <tr key={d.date} className={`border-b border-[var(--ln)]/50 ${d.closing < 0 ? 'bg-[var(--bad-bg)] text-[var(--bad)] font-semibold' : ''}`}>
                        <td className="px-2 py-1 tabular-nums">{d.date}</td>
                        <td className="px-2 py-1 text-right tabular-nums">{d.opening}</td>
                        <td className="px-2 py-1 text-right tabular-nums">{d.receipts}</td>
                        <td className="px-2 py-1 text-right tabular-nums">{d.requirements}</td>
                        <td className="px-2 py-1 text-right tabular-nums">{d.closing}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
            {drawerTab === 'demand' && (
              <table className="w-full border-collapse text-xs">
                <thead>
                  <tr className="bg-[var(--sf-2)] border-b border-[var(--ln)] text-left text-[var(--mu)]">
                    <th className="px-2 py-1">Order</th><th className="px-2 py-1">Batch</th><th className="px-2 py-1">Step</th>
                    <th className="px-2 py-1">Needed by</th><th className="px-2 py-1 text-right">Qty</th><th className="px-2 py-1">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {drawerItem.demand.map((d) => (
                    <tr key={d.id} className="border-b border-[var(--ln)]/50">
                      <td className="px-2 py-1 font-num"><Link to={`/orders/${encodeURIComponent(d.order_no)}`} className="hover:underline">{d.order_no}</Link></td>
                      <td className="px-2 py-1 font-num">{d.batch_code}</td>
                      <td className="px-2 py-1">{d.step_code}</td>
                      <td className="px-2 py-1 tabular-nums">{d.needed_by ? formatIstDateTimeShort(d.needed_by) : '—'}</td>
                      <td className="px-2 py-1 text-right tabular-nums">{d.required_qty}</td>
                      <td className="px-2 py-1">{d.status}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
            {drawerTab === 'supply' && (
              <div className="flex flex-col gap-3">
                <div>
                  <div className="font-semibold mb-1">On hand by store</div>
                  {drawerItem.stores.length === 0 ? <div className="text-[var(--mu)]">No stock balances.</div> : drawerItem.stores.map((s) => (
                    <div key={s.id} className="flex justify-between py-1 border-b border-[var(--ln)]/50">
                      <span>{s.store}</span>
                      <span className="tabular-nums">{s.on_hand_qty} {drawerItem.item.uom} · ₹{(s.avg_cost_paise / 100).toFixed(2)} avg</span>
                    </div>
                  ))}
                </div>
                <div>
                  <div className="font-semibold mb-1">Open expected receipts</div>
                  {drawerItem.receipts.length === 0 ? <div className="text-[var(--mu)]">No open receipts.</div> : drawerItem.receipts.map((r) => (
                    <div key={r.id} className="flex items-center justify-between gap-2 py-1 border-b border-[var(--ln)]/50">
                      <span>{r.po_no} · {r.supplier}</span>
                      <div className="flex items-center gap-2">
                        <span className="tabular-nums">{r.qty} on {r.expected_date}</span>
                        {canProcessPr && (
                          <button
                            type="button"
                            onClick={() => {
                              setEditingReceipt(r);
                              setReceiptForm({
                                po_no: r.po_no,
                                supplier: r.supplier,
                                qty: String(r.qty),
                                expected_date: r.expected_date.slice(0, 10),
                                status: r.status || 'Open',
                              });
                            }}
                            className="px-2 py-0.5 border border-[var(--ln)] rounded hover:bg-[var(--muted-bg)] cursor-pointer"
                          >
                            Edit
                          </button>
                        )}
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Drawer>

      {/* Issue / Return Drawer */}
      <Drawer open={Boolean(issueTarget)} title={issueTarget?.isReturn ? 'Return material' : 'Issue material'} widthClass="max-w-sm" onClose={() => setIssueTarget(null)}>
        {issueTarget && (
          <form onSubmit={handleIssueSubmit} className="flex flex-col gap-2.5 text-xs">
            <div><strong>Job:</strong> {issueTarget.row.job_no}</div>
            <div><strong>Batch / Step:</strong> {issueTarget.row.batch_code} / {issueTarget.row.step_code}</div>
            <div><strong>Item:</strong> {issueTarget.row.item_name}</div>
            <label className="flex flex-col gap-1">Store
              {issueTarget.row.stores.length > 0 ? (
                <select required value={issueForm.store} onChange={(e) => setIssueForm((f) => ({ ...f, store: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
                  {issueTarget.row.stores.map((s) => (
                    <option key={s.store} value={s.store}>{s.store} ({s.on_hand_qty} {issueTarget.row.uom})</option>
                  ))}
                </select>
              ) : (
                <input required placeholder="Enter store name" value={issueForm.store} onChange={(e) => setIssueForm((f) => ({ ...f, store: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
              )}
            </label>
            <label className="flex flex-col gap-1">Quantity
              <input type="number" step="0.001" required value={issueForm.qty} onChange={(e) => setIssueForm((f) => ({ ...f, qty: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Reason {issueTarget.isReturn ? '(mandatory)' : '(mandatory if exceeding To issue)'}
              <input value={issueForm.reason} required={issueTarget.isReturn} onChange={(e) => setIssueForm((f) => ({ ...f, reason: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Note
              <input value={issueForm.note} onChange={(e) => setIssueForm((f) => ({ ...f, note: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setIssueTarget(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
              <button type="submit" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">{issueTarget.isReturn ? 'Return' : 'Issue'}</button>
            </div>
          </form>
        )}
      </Drawer>

      {/* Stock Adjustment Drawer */}
      <Drawer open={showAdj} title="Add stock adjustment" widthClass="max-w-sm" onClose={() => setShowAdj(false)}>
        <form onSubmit={handleAdjSubmit} className="flex flex-col gap-2.5 text-xs">
          <label className="flex flex-col gap-1">Item
            <select required value={adjForm.item_id} onChange={(e) => setAdjForm((f) => ({ ...f, item_id: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
              <option value="">Select item...</option>
              {overview.map((it) => <option key={it.item_id} value={it.item_id}>{it.code} · {it.name}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">Store
            <input required placeholder="Enter store name" value={adjForm.store} onChange={(e) => setAdjForm((f) => ({ ...f, store: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          <label className="flex flex-col gap-1">Type
            <select value={adjForm.type} onChange={(e) => setAdjForm((f) => ({ ...f, type: e.target.value as 'Count correction' | 'Receipt' }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
              <option value="Count correction">Count correction</option>
              <option value="Receipt">Receipt</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">Quantity
            <input type="number" step="0.001" required value={adjForm.qty} onChange={(e) => setAdjForm((f) => ({ ...f, qty: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          {adjForm.type === 'Receipt' && (
            <label className="flex flex-col gap-1">Unit cost (₹)
              <input type="number" step="0.01" required value={adjForm.unit_cost} onChange={(e) => setAdjForm((f) => ({ ...f, unit_cost: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
          )}
          <label className="flex flex-col gap-1">Reason
            <input required minLength={3} value={adjForm.reason} onChange={(e) => setAdjForm((f) => ({ ...f, reason: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <button type="button" onClick={() => setShowAdj(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
            <button type="submit" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Save</button>
          </div>
        </form>
      </Drawer>

      {/* Request Purchase Drawer */}
      <Drawer open={Boolean(prModal)} title="Request purchase" widthClass="max-w-sm" onClose={() => setPrModal(null)}>
        {prModal && (
          <form onSubmit={handleCreatePr} className="flex flex-col gap-2.5 text-xs">
            <div><strong>Item:</strong> {prModal.item_name}</div>
            <label className="flex flex-col gap-1">Quantity
              <input type="number" step="0.001" required value={prModal.qty} onChange={(e) => setPrModal((p) => p ? { ...p, qty: Number(e.target.value) } : p)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Need by
              <input type="date" required value={prModal.need_by} onChange={(e) => setPrModal((p) => p ? { ...p, need_by: e.target.value } : p)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Reason
              <input value={prModal.reason} onChange={(e) => setPrModal((p) => p ? { ...p, reason: e.target.value } : p)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setPrModal(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
              <button type="submit" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Send request</button>
            </div>
          </form>
        )}
      </Drawer>

      {/* Mark Ordered Drawer */}
      <Drawer open={Boolean(markOrderedPr)} title="Mark purchase request ordered" widthClass="max-w-sm" onClose={() => setMarkOrderedPr(null)}>
        {markOrderedPr && (
          <form onSubmit={handleMarkOrdered} className="flex flex-col gap-2.5 text-xs">
            <div><strong>{markOrderedPr.request_no}</strong> · {markOrderedPr.item_name}</div>
            <label className="flex flex-col gap-1">PO number
              <input required value={poForm.po_no} onChange={(e) => setPoForm((f) => ({ ...f, po_no: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Supplier
              <input required value={poForm.supplier} onChange={(e) => setPoForm((f) => ({ ...f, supplier: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Quantity ordered
              <input type="number" step="0.001" required value={poForm.ordered_qty} onChange={(e) => setPoForm((f) => ({ ...f, ordered_qty: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Expected date
              <input type="date" required value={poForm.expected_date} onChange={(e) => setPoForm((f) => ({ ...f, expected_date: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setMarkOrderedPr(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
              <button type="submit" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Save PO</button>
            </div>
          </form>
        )}
      </Drawer>

      {/* Import Stock Drawer */}
      <Drawer open={showImport} title="Import stock & receipts" widthClass="max-w-md" onClose={() => setShowImport(false)}>
        <div className="flex flex-col gap-3 text-xs">
          <a href="/api/materials/import/template.xlsx" className="px-2.5 py-1.5 border border-[var(--ln)] rounded inline-flex items-center gap-1 w-fit">
            <Download className="w-3.5 h-3.5" /> Download template
          </a>
          <input type="file" accept=".xlsx" onChange={(e) => { setImportFile(e.target.files?.[0] || null); setImportPreview(null); }} />
          <div className="flex gap-2">
            <button type="button" disabled={!importFile} onClick={handleCheckImport} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer disabled:opacity-50">Check file</button>
            <button type="button" disabled={!importPreview} onClick={handleCommitImport} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer disabled:opacity-50">Import valid rows</button>
          </div>
          {importPreview && (
            <div className="border border-[var(--ln)] rounded p-2 max-h-64 overflow-y-auto">
              <div>Stock rows: {importPreview.stock_rows.length}, Receipt rows: {importPreview.receipt_rows.length}</div>
              {importPreview.stock_rows.filter((r) => r.error).map((r) => (
                <div key={`s-${r.row}`} className="text-[var(--bad)]">Stock row {r.row}: {r.error}</div>
              ))}
              {importPreview.receipt_rows.filter((r) => r.error).map((r) => (
                <div key={`r-${r.row}`} className="text-[var(--bad)]">Receipt row {r.row}: {r.error}</div>
              ))}
            </div>
          )}
        </div>
      </Drawer>
      {/* Edit Expected Receipt Drawer */}
      <Drawer open={Boolean(editingReceipt)} title="Edit expected receipt" widthClass="max-w-sm" onClose={() => setEditingReceipt(null)}>
        {editingReceipt && (
          <form onSubmit={handleSaveReceipt} className="flex flex-col gap-2.5 text-xs">
            <label className="flex flex-col gap-1">PO number
              <input required value={receiptForm.po_no} onChange={(e) => setReceiptForm((f) => ({ ...f, po_no: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Supplier
              <input required value={receiptForm.supplier} onChange={(e) => setReceiptForm((f) => ({ ...f, supplier: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Quantity
              <input type="number" step="0.001" required value={receiptForm.qty} onChange={(e) => setReceiptForm((f) => ({ ...f, qty: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Expected date
              <input type="date" required value={receiptForm.expected_date} onChange={(e) => setReceiptForm((f) => ({ ...f, expected_date: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
            </label>
            <label className="flex flex-col gap-1">Status
              <select value={receiptForm.status} onChange={(e) => setReceiptForm((f) => ({ ...f, status: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
                <option value="Open">Open</option>
                <option value="Received">Received</option>
                <option value="Cancelled">Cancelled</option>
              </select>
            </label>
            <div className="flex justify-end gap-2 pt-2">
              <button type="button" onClick={() => setEditingReceipt(null)} className="px-3 py-1.5 border border-[var(--ln)] rounded cursor-pointer">Cancel</button>
              <button type="submit" className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer">Save</button>
            </div>
          </form>
        )}
      </Drawer>
    </div>
  );
}
