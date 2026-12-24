import { useCallback, useEffect, useState } from 'react';
import { apiFetch, downloadWithAuth, formatIstDateTime } from '../lib/api';
import { useAuth } from '../context/AuthContext';
import { DataTable, type ColumnDef } from '../components/DataTable';
import { Drawer } from '../components/Drawer';
import { ROLES, type Role } from '../shared/constants';

// ============================================================
// Users and Roles (14.4, Admin only)
// ============================================================
interface UserRow {
  id: string;
  name: string;
  email: string;
  role: Role;
  division_scope: string[];
  employee_id: string | null;
  employee_name: string | null;
  operator_language: 'en' | 'hi' | 'bn';
  status: string;
  last_login_at: string | null;
  is_active: boolean;
}

interface SmtpStatusInfo {
  configured: boolean;
  mode: 'gmail' | 'custom' | 'unconfigured';
  missing: string[];
  host: string | null;
  port: number | null;
  from: string | null;
  has_auth: boolean;
  starttls: boolean;
  message: string;
  in_app_only_summary: string;
  in_app_only_alerts: string[];
}

export function UsersPage() {
  const { showToast } = useAuth();
  const [items, setItems] = useState<UserRow[]>([]);
  const [divisions, setDivisions] = useState<{ id: string; name: string }[]>([]);
  const [employees, setEmployees] = useState<{ id: string; name: string; code: string }[]>([]);
  const [smtpStatus, setSmtpStatus] = useState<SmtpStatusInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [showInactive, setShowInactive] = useState(false);
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState<UserRow | null>(null);
  const [error, setError] = useState('');
  const [form, setForm] = useState({
    name: '',
    email: '',
    role: 'Planner' as Role,
    division_scope: [] as string[],
    employee_id: '',
    operator_language: 'en' as 'en' | 'hi' | 'bn',
    password: '',
  });

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [uRes, dRes, eRes, sRes] = await Promise.all([
        apiFetch<{ items: UserRow[] }>(`/api/users?show_inactive=${showInactive}`),
        apiFetch<{ items: { id: string; name: string }[] }>('/api/masters/divisions').catch(() => ({ items: [] })),
        apiFetch<{ items: { id: string; name: string; code: string }[] }>('/api/masters/employees').catch(() => ({ items: [] })),
        apiFetch<SmtpStatusInfo>('/api/admin/smtp-status').catch(() => null),
      ]);
      setItems(uRes.items);
      setDivisions(dRes.items);
      setEmployees(eRes.items);
      setSmtpStatus(sRes);
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to load users.', 'error');
    } finally {
      setLoading(false);
    }
  }, [showInactive, showToast]);

  useEffect(() => { load(); }, [load]);

  const openNew = () => {
    setEditing(null);
    setError('');
    setForm({ name: '', email: '', role: 'Planner', division_scope: [], employee_id: '', operator_language: 'en', password: '' });
    setOpen(true);
  };

  const openEdit = (u: UserRow) => {
    setEditing(u);
    setError('');
    setForm({
      name: u.name,
      email: u.email,
      role: u.role,
      division_scope: u.division_scope || [],
      employee_id: u.employee_id || '',
      operator_language: u.operator_language,
      password: '',
    });
    setOpen(true);
  };

  const save = async () => {
    setError('');
    try {
      if (editing) {
        await apiFetch(`/api/users/${editing.id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: form.name,
            role: form.role,
            division_scope: form.division_scope,
            employee_id: form.employee_id || null,
            operator_language: form.operator_language,
            password: form.password || undefined,
          }),
        });
        showToast('User saved.');
      } else {
        const res = await apiFetch<{ email_sent?: boolean; email_notice?: string }>('/api/users', {
          method: 'POST',
          body: JSON.stringify({
            ...form,
            employee_id: form.employee_id || null,
            password: form.password || undefined,
          }),
        });
        showToast(res.email_notice || 'User saved.');
      }
      setOpen(false);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save user.');
    }
  };

  const sendUserMail = async (u: UserRow, action: 'resend-invite' | 'reset-password') => {
    setError('');
    try {
      const res =
        action === 'resend-invite'
          ? await apiFetch<{ email_sent: boolean; email_notice: string }>(`/api/users/${u.id}/resend-invite`, { method: 'POST' })
          : await apiFetch<{ email_sent: boolean; email_notice: string }>(`/api/users/${u.id}/reset-password`, { method: 'POST' });
      showToast(res.email_notice, res.email_sent ? 'info' : 'error');
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    }
  };

  const toggleActive = async (u: UserRow) => {
    try {
      await apiFetch(`/api/users/${u.id}/${u.is_active ? 'deactivate' : 'reactivate'}`, { method: 'POST' });
      setOpen(false);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Action failed.');
    }
  };

  const columns: ColumnDef<UserRow>[] = [
    { key: 'name', label: 'Name' },
    { key: 'email', label: 'Email' },
    { key: 'role', label: 'Role' },
    {
      key: 'division_scope',
      label: 'Division scope',
      render: (r) =>
        !r.division_scope || r.division_scope.length === 0
          ? 'All'
          : r.division_scope.map((id) => divisions.find((d) => d.id === id)?.name || id.slice(0, 6)).join(', '),
    },
    { key: 'employee_name', label: 'Employee', render: (r) => r.employee_name || '—' },
    { key: 'status', label: 'Status' },
    { key: 'last_login_at', label: 'Last login', render: (r) => formatIstDateTime(r.last_login_at) },
  ];

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-base font-bold m-0">Users and Roles</h1>
        <div className="flex items-center gap-3">
          <label className="inline-flex items-center gap-1.5 text-xs text-[var(--mu)] cursor-pointer">
            <input type="checkbox" checked={showInactive} onChange={(e) => setShowInactive(e.target.checked)} />
            Show inactive
          </label>
          <button
            type="button"
            onClick={openNew}
            className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer"
          >
            New user
          </button>
        </div>
      </div>
      {smtpStatus && !smtpStatus.configured && (
        <div className="p-2.5 rounded border border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] text-xs">
          {smtpStatus.message} You can still create users by setting an initial password directly.
        </div>
      )}
      <DataTable
        rows={items}
        columns={columns}
        loading={loading}
        emptyText="No users found."
        onRowClick={openEdit}
        exportFilename="users.csv"
      />
      <Drawer
        open={open}
        title={editing ? `Edit user · ${editing.email}` : 'New user'}
        onClose={() => setOpen(false)}
        footer={
          <>
            {editing && (
              <button
                type="button"
                onClick={() => toggleActive(editing)}
                className="px-3 py-1.5 border border-[var(--bad)] text-[var(--bad)] rounded text-xs cursor-pointer mr-auto"
              >
                {editing.is_active ? 'Deactivate' : 'Reactivate'}
              </button>
            )}
            <button type="button" onClick={() => setOpen(false)} className="px-3 py-1.5 border border-[var(--ln)] rounded text-xs cursor-pointer">
              Cancel
            </button>
            <button type="button" onClick={save} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer">
              Save
            </button>
          </>
        }
      >
        <div className="space-y-3 text-xs">
          <label className="flex flex-col gap-1">
            <span>Name</span>
            <input type="text" value={form.name} onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          <label className="flex flex-col gap-1">
            <span>Email</span>
            <input type="email" disabled={Boolean(editing)} value={form.email} onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] disabled:opacity-60" />
          </label>
          <label className="flex flex-col gap-1">
            <span>Role</span>
            <select value={form.role} onChange={(e) => setForm((f) => ({ ...f, role: e.target.value as Role }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
              {ROLES.map((r) => <option key={r} value={r}>{r}</option>)}
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span>Employee {form.role === 'Operator' || form.role === 'Supervisor' ? '(required)' : '(optional)'}</span>
            <select value={form.employee_id} onChange={(e) => setForm((f) => ({ ...f, employee_id: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
              <option value="">None</option>
              {employees.map((e) => <option key={e.id} value={e.id}>{e.code} — {e.name}</option>)}
            </select>
          </label>
          <div className="flex flex-col gap-1">
            <span>Division scope (leave empty for All divisions)</span>
            <div className="border border-[var(--ln)] rounded p-2 max-h-32 overflow-y-auto space-y-1">
              {divisions.length === 0 ? (
                <div className="text-[var(--mu)]">No divisions created yet (defaults to All).</div>
              ) : (
                divisions.map((d) => (
                  <label key={d.id} className="flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.division_scope.includes(d.id)}
                      onChange={(e) =>
                        setForm((f) => ({
                          ...f,
                          division_scope: e.target.checked
                            ? [...f.division_scope, d.id]
                            : f.division_scope.filter((x) => x !== d.id),
                        }))
                      }
                    />
                    <span>{d.name}</span>
                  </label>
                ))
              )}
            </div>
          </div>
          <label className="flex flex-col gap-1">
            <span>Operator screen language</span>
            <select
              value={form.operator_language}
              onChange={(e) => setForm((f) => ({ ...f, operator_language: e.target.value as 'en' | 'hi' | 'bn' }))}
              className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
            >
              <option value="en">English (en)</option>
              <option value="hi">Hindi (hi)</option>
              <option value="bn">Bengali (bn)</option>
            </select>
          </label>
          <label className="flex flex-col gap-1">
            <span>
              {editing
                ? 'Set new password (optional, min 10 chars)'
                : smtpStatus?.configured
                  ? 'Initial password (optional — leave blank to email a 3-day invite link, min 10 chars)'
                  : 'Initial password (enter now so user can sign in while email is off, min 10 chars)'}
            </span>
            <input type="password" minLength={form.password ? 10 : undefined} value={form.password} onChange={(e) => setForm((f) => ({ ...f, password: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          {editing && editing.is_active && (
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                onClick={() => sendUserMail(editing, 'resend-invite')}
                className="px-2.5 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] text-xs cursor-pointer"
              >
                Send invitation again
              </button>
              <button
                type="button"
                onClick={() => sendUserMail(editing, 'reset-password')}
                className="px-2.5 py-1 border border-[var(--ln)] rounded bg-[var(--sf)] text-xs cursor-pointer"
              >
                Send reset link
              </button>
            </div>
          )}
          <p className="text-[var(--mu)] m-0">
            {smtpStatus?.configured
              ? 'Invitation and password reset links are sent by email and remain valid for 3 days.'
              : 'Email is off, so 3-day invitation and reset links cannot be emailed. Set MAIL_ADDRESS and MAIL_APP_PASSWORD in Secrets, or enter a password above so the user can sign in immediately.'}
          </p>
          {error && <p className="text-[var(--bad)] m-0">{error}</p>}
        </div>
      </Drawer>
    </div>
  );
}

// ============================================================
// Settings (14.5, Admin only)
// ============================================================
interface SettingRow {
  key: string;
  label: string;
  type: 'number' | 'boolean' | 'string' | 'select' | 'json';
  value: unknown;
  help: string;
  options?: string[];
  min?: number;
  max?: number;
  group: string;
}

interface ScheduledJobRunRow {
  job_name: string;
  last_run_at: string | null;
  last_status: 'ok' | 'error' | 'skipped' | 'never';
  last_summary: Record<string, unknown> | null;
  last_error: string | null;
  duration_ms: number | null;
}

export function SettingsPage() {
  const { user, showToast } = useAuth();
  const [items, setItems] = useState<SettingRow[]>([]);
  const [draft, setDraft] = useState<Record<string, unknown>>({});
  const [smtpStatus, setSmtpStatus] = useState<SmtpStatusInfo | null>(null);
  const [scheduledJobs, setScheduledJobs] = useState<ScheduledJobRunRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [recomputeFrom, setRecomputeFrom] = useState('');
  const [recomputeTo, setRecomputeTo] = useState('');
  const [recomputeBusy, setRecomputeBusy] = useState(false);
  const [recomputeMsg, setRecomputeMsg] = useState('');
  const [testEmailBusy, setTestEmailBusy] = useState(false);
  const [testEmailResult, setTestEmailResult] = useState<{ ok: boolean; message: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const [r, smtp, jobs] = await Promise.all([
        apiFetch<{ items: SettingRow[] }>('/api/settings'),
        apiFetch<SmtpStatusInfo>('/api/admin/smtp-status').catch(() => null),
        apiFetch<{ items: ScheduledJobRunRow[] }>('/api/admin/scheduled-jobs').catch(() => ({ items: [] })),
      ]);
      setItems(r.items);
      setSmtpStatus(smtp);
      setScheduledJobs(jobs.items || []);
      const map: Record<string, unknown> = {};
      for (const s of r.items) {
        map[s.key] = s.type === 'json' ? JSON.stringify(s.value ?? {}) : s.value;
      }
      setDraft(map);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load settings.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);

  const save = async () => {
    setError('');
    try {
      await apiFetch('/api/settings', { method: 'PUT', body: JSON.stringify({ values: draft }) });
      showToast('Settings saved.');
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save settings.');
    }
  };

  const handleRecomputeHistory = async () => {
    setRecomputeBusy(true);
    setRecomputeMsg('Starting recompute job...');
    try {
      const res = await apiFetch<{ job_id: string }>('/api/settings/recompute-history', {
        method: 'POST',
        body: JSON.stringify({
          ...(recomputeFrom ? { from: recomputeFrom } : {}),
          ...(recomputeTo ? { to: recomputeTo } : {}),
        }),
      });
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 400));
        const job = await apiFetch<{ status: string; progress_text?: string | null; error_message?: string | null }>(
          `/api/jobs/${encodeURIComponent(res.job_id)}`,
        );
        if (job.status === 'succeeded') {
          setRecomputeMsg(job.progress_text || 'Capital history recomputed.');
          showToast('Capital history recomputed.');
          return;
        }
        if (job.status === 'failed' || job.status === 'cancelled') {
          setRecomputeMsg(job.error_message || 'Recompute failed.');
          showToast(job.error_message || 'Recompute failed.', 'error');
          return;
        }
        if (job.progress_text) setRecomputeMsg(job.progress_text);
      }
      setRecomputeMsg('Job still running in background.');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Recompute failed.';
      setRecomputeMsg(msg);
      showToast(msg, 'error');
    } finally {
      setRecomputeBusy(false);
    }
  };

  const handleSendTestEmail = async () => {
    setTestEmailBusy(true);
    setTestEmailResult(null);
    try {
      const res = await apiFetch<{ ok: boolean; to: string; message: string }>('/api/admin/smtp-test', {
        method: 'POST',
      });
      setTestEmailResult({ ok: true, message: res.message });
      showToast(res.message);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Test email failed.';
      setTestEmailResult({ ok: false, message: msg });
      showToast(msg, 'error');
    } finally {
      setTestEmailBusy(false);
    }
  };

  const groups = Array.from(new Set(items.map((i) => i.group)));

  return (
    <div className="max-w-4xl space-y-4">
      <div className="flex items-center justify-between gap-4">
        <h1 className="text-base font-bold m-0">Settings</h1>
        <div className="flex items-center gap-2">
          <button type="button" onClick={load} className="px-3 py-1.5 border border-[var(--ln)] rounded text-xs cursor-pointer">
            Cancel
          </button>
          <button type="button" onClick={save} className="px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer">
            Save settings
          </button>
        </div>
      </div>
      {error && <div className="p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)] text-xs">{error}</div>}
      {loading ? (
        <div className="p-4 text-xs text-[var(--mu)]">Loading settings...</div>
      ) : (
        groups.map((g) => (
          <div key={g} className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
            <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] text-xs font-semibold">{g}</div>
            <div className="divide-y divide-[var(--ln)]">
              {items.filter((i) => i.group === g).map((s) => (
                <div key={s.key} className="grid grid-cols-1 md:grid-cols-[240px_180px_1fr] gap-3 items-center px-3 py-2 text-xs">
                  <div className="font-medium">{s.label}</div>
                  <div>
                    {s.type === 'boolean' ? (
                      <label className="inline-flex items-center gap-2 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={Boolean(draft[s.key])}
                          onChange={(e) => setDraft((d) => ({ ...d, [s.key]: e.target.checked }))}
                        />
                        <span>{draft[s.key] ? 'Enabled' : 'Disabled'}</span>
                      </label>
                    ) : s.type === 'select' ? (
                      <select
                        value={String(draft[s.key] ?? '')}
                        onChange={(e) => setDraft((d) => ({ ...d, [s.key]: e.target.value }))}
                        className="w-full h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
                      >
                        {s.options?.map((o) => <option key={o} value={o}>{o}</option>)}
                      </select>
                    ) : (
                      <input
                        type={s.type === 'number' ? 'number' : 'text'}
                        min={s.min}
                        max={s.max}
                        value={String(draft[s.key] ?? '')}
                        onChange={(e) => setDraft((d) => ({ ...d, [s.key]: e.target.value }))}
                        className="w-full h-7 px-2 border border-[var(--ln)] rounded bg-[var(--sf)] font-num"
                      />
                    )}
                  </div>
                  <div className="text-[var(--mu)]">{s.help}</div>
                </div>
              ))}
            </div>
          </div>
        ))
      )}

      {/* Capital history recompute (13.3 / F.14) */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
        <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] text-xs font-semibold">
          Capital history
        </div>
        <div className="p-3 flex flex-wrap items-end gap-3 text-xs">
          <label className="flex flex-col gap-1">
            <span className="text-[var(--mu)]">From date (optional)</span>
            <input type="date" value={recomputeFrom} onChange={(e) => setRecomputeFrom(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          <label className="flex flex-col gap-1">
            <span className="text-[var(--mu)]">To date (optional)</span>
            <input type="date" value={recomputeTo} onChange={(e) => setRecomputeTo(e.target.value)} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]" />
          </label>
          <button
            type="button"
            disabled={recomputeBusy}
            onClick={handleRecomputeHistory}
            className="h-8 px-3 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] font-semibold cursor-pointer disabled:opacity-50"
          >
            {recomputeBusy ? 'Recomputing...' : 'Recompute history'}
          </button>
          {recomputeMsg && <span className="text-[var(--mu)]">{recomputeMsg}</span>}
        </div>
      </div>

      {/* Email status */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
        <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] text-xs font-semibold">
          Email delivery
        </div>
        <div className="p-3 text-xs space-y-3">
          {!smtpStatus ? (
            <span className="text-[var(--mu)]">Status unavailable.</span>
          ) : smtpStatus.configured ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="text-[var(--ok)] font-medium">{smtpStatus.message}</div>
                <button
                  type="button"
                  disabled={testEmailBusy}
                  onClick={handleSendTestEmail}
                  className="h-8 px-3 rounded border border-[var(--ln)] bg-[var(--sf)] hover:bg-[var(--muted-bg)] font-semibold cursor-pointer disabled:opacity-50"
                >
                  {testEmailBusy ? 'Sending...' : 'Send test email'}
                </button>
              </div>
              {user?.email && (
                <div className="text-[var(--mu)]">
                  Test emails are sent to your Admin address: <span className="font-num text-[var(--ink)]">{user.email}</span>.
                </div>
              )}
              {testEmailResult && (
                <div
                  className={
                    testEmailResult.ok
                      ? 'p-2.5 rounded border border-[var(--ok)] bg-[var(--ok-bg)] text-[var(--ok)]'
                      : 'p-2.5 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]'
                  }
                >
                  {testEmailResult.message}
                </div>
              )}
            </>
          ) : (
            <div className="p-2.5 rounded border border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)] space-y-2">
              <div className="font-semibold">Email is off</div>
              <p className="m-0">{smtpStatus.message}</p>
              <p className="m-0">{smtpStatus.in_app_only_summary}</p>
              {smtpStatus.in_app_only_alerts?.length > 0 && (
                <ul className="pl-4 m-0 space-y-1">
                  {smtpStatus.in_app_only_alerts.map((line) => (
                    <li key={line}>{line}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Scheduled jobs run history (proposed addition to Section 14.5) */}
      <div className="bg-[var(--sf)] border border-[var(--ln)] rounded-md overflow-hidden">
        <div className="px-3 py-2 border-b border-[var(--ln)] bg-[var(--sf-2)] text-xs font-semibold">
          Scheduled jobs
        </div>
        <div className="overflow-x-auto">
          <table className="pp-table">
            <thead>
              <tr>
                <th>Job</th>
                <th>Last run (IST)</th>
                <th>Status</th>
                <th>Duration</th>
                <th>Result / Error</th>
              </tr>
            </thead>
            <tbody>
              {scheduledJobs.length === 0 ? (
                <tr><td colSpan={5} className="text-[var(--mu)]">No job runs recorded yet.</td></tr>
              ) : (
                scheduledJobs.map((job) => (
                  <tr key={job.job_name}>
                    <td className="font-num font-medium">{job.job_name}</td>
                    <td className="font-num">{job.last_run_at ? formatIstDateTime(job.last_run_at) : 'Never'}</td>
                    <td>
                      <span className={job.last_status === 'ok' ? 'text-[var(--ok)]' : job.last_status === 'error' ? 'text-[var(--bad)]' : 'text-[var(--mu)]'}>
                        {job.last_status}
                      </span>
                    </td>
                    <td className="font-num">{job.duration_ms !== null ? `${job.duration_ms} ms` : '—'}</td>
                    <td className="whitespace-normal text-[var(--mu)]">
                      {job.last_error || (job.last_summary ? JSON.stringify(job.last_summary) : '—')}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}

// ============================================================
// Audit Log (14.6, Admin & Finance only, read-only)
// ============================================================
interface AuditRow {
  id: string;
  at: string;
  user_name: string;
  entity: string;
  entity_id: string | null;
  action: string;
  before_json: Record<string, unknown> | null;
  after_json: Record<string, unknown> | null;
}

export function AuditPage() {
  const { showToast } = useAuth();
  const [items, setItems] = useState<AuditRow[]>([]);
  const [entities, setEntities] = useState<string[]>([]);
  const [users, setUsers] = useState<{ id: string; name: string }[]>([]);
  const [loading, setLoading] = useState(true);
  const [filters, setFilters] = useState({ entity: '', action: '', user_id: '', from: '', to: '' });
  const [selected, setSelected] = useState<AuditRow | null>(null);

  const buildParams = useCallback((includePageSize: boolean) => {
    const params = new URLSearchParams();
    if (filters.entity) params.set('entity', filters.entity);
    if (filters.action) params.set('action', filters.action);
    if (filters.user_id) params.set('user_id', filters.user_id);
    if (filters.from) params.set('from', `${filters.from}T00:00:00+05:30`);
    if (filters.to) params.set('to', `${filters.to}T23:59:59+05:30`);
    if (includePageSize) params.set('page_size', '100');
    return params;
  }, [filters]);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const r = await apiFetch<{ items: AuditRow[]; entities: string[]; users: { id: string; name: string }[] }>(`/api/audit?${buildParams(true)}`);
      setItems(r.items);
      setEntities(r.entities);
      setUsers(r.users || []);
    } finally {
      setLoading(false);
    }
  }, [buildParams]);

  useEffect(() => { load(); }, [load]);

  const handleServerExport = async () => {
    try {
      const qs = buildParams(false).toString();
      await downloadWithAuth(`/api/audit/export.csv${qs ? `?${qs}` : ''}`, 'audit-log.csv');
      showToast('Audit log exported.');
      load();
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Export failed.', 'error');
    }
  };

  const changedKeys = selected
    ? Array.from(new Set([...Object.keys(selected.before_json || {}), ...Object.keys(selected.after_json || {})]))
    : [];

  const columns: ColumnDef<AuditRow>[] = [
    { key: 'at', label: 'Time (IST)', render: (r) => formatIstDateTime(r.at) },
    { key: 'user_name', label: 'User' },
    { key: 'entity', label: 'Entity' },
    { key: 'entity_id', label: 'Entity ID', render: (r) => <span className="font-num">{r.entity_id || '—'}</span> },
    { key: 'action', label: 'Action' },
    {
      key: 'view',
      label: '',
      align: 'right',
      render: (r) => (
        <button type="button" onClick={() => setSelected(r)} className="text-[var(--ac)] hover:underline text-xs cursor-pointer">
          View change
        </button>
      ),
    },
  ];

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h1 className="text-base font-bold m-0">Audit Log</h1>
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <input
            type="date"
            aria-label="From date"
            value={filters.from}
            onChange={(e) => setFilters((f) => ({ ...f, from: e.target.value }))}
            className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
          />
          <input
            type="date"
            aria-label="To date"
            value={filters.to}
            onChange={(e) => setFilters((f) => ({ ...f, to: e.target.value }))}
            className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]"
          />
          <select aria-label="Filter by user" value={filters.user_id} onChange={(e) => setFilters((f) => ({ ...f, user_id: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All users</option>
            {users.map((u) => <option key={u.id} value={u.id}>{u.name}</option>)}
          </select>
          <select aria-label="Filter by entity" value={filters.entity} onChange={(e) => setFilters((f) => ({ ...f, entity: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All entities</option>
            {entities.map((e) => <option key={e} value={e}>{e}</option>)}
          </select>
          <select aria-label="Filter by action" value={filters.action} onChange={(e) => setFilters((f) => ({ ...f, action: e.target.value }))} className="h-8 px-2 border border-[var(--ln)] rounded bg-[var(--sf)]">
            <option value="">All actions</option>
            {['Create', 'Update', 'Delete', 'Schedule', 'Login', 'Export'].map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
          <button
            type="button"
            onClick={handleServerExport}
            className="px-3 py-1.5 border border-[var(--ln)] rounded bg-[var(--sf)] cursor-pointer"
          >
            Export CSV
          </button>
        </div>
      </div>

      <DataTable rows={items} columns={columns} loading={loading} emptyText="No audit log entries recorded yet." />

      <Drawer open={Boolean(selected)} title="Audit change detail" widthClass="max-w-2xl" onClose={() => setSelected(null)}>
        {selected && (
          <div className="space-y-3 text-xs">
            <div className="text-[var(--mu)]">
              {formatIstDateTime(selected.at)} · {selected.user_name} · {selected.entity} · {selected.action}
            </div>
            <table className="pp-table">
              <thead>
                <tr>
                  <th>Field</th>
                  <th>Before</th>
                  <th>After</th>
                </tr>
              </thead>
              <tbody>
                {changedKeys.length === 0 ? (
                  <tr><td colSpan={3} className="text-[var(--mu)]">No field payload recorded.</td></tr>
                ) : (
                  changedKeys.map((k) => {
                    const bv = JSON.stringify(selected.before_json?.[k]);
                    const av = JSON.stringify(selected.after_json?.[k]);
                    const changed = bv !== av;
                    return (
                      <tr key={k} className={changed ? 'bg-[var(--warn-bg)]' : ''}>
                        <td className="font-num font-semibold">{k}</td>
                        <td className="font-num whitespace-normal">{bv ?? '—'}</td>
                        <td className="font-num whitespace-normal">{av ?? '—'}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        )}
      </Drawer>
    </div>
  );
}
