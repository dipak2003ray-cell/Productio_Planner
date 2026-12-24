import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';

export function SetPasswordPage() {
  const [params] = useSearchParams();
  const token = (params.get('token') || '').trim();
  const [checking, setChecking] = useState(true);
  const [valid, setValid] = useState(false);
  const [kind, setKind] = useState<'invite' | 'reset'>('invite');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [confirm, setConfirm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);

  useEffect(() => {
    let active = true;
    if (!token) {
      setChecking(false);
      setValid(false);
      return;
    }
    fetch(`/api/auth/invite-status?token=${encodeURIComponent(token)}`, { credentials: 'include' })
      .then((r) => r.json())
      .then((data: { valid?: boolean; kind?: 'invite' | 'reset'; email?: string }) => {
        if (!active) return;
        setValid(Boolean(data.valid));
        if (data.kind) setKind(data.kind);
        if (data.email) setEmail(data.email);
      })
      .catch(() => {
        if (active) setValid(false);
      })
      .finally(() => {
        if (active) setChecking(false);
      });
    return () => { active = false; };
  }, [token]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    if (password.length < 10) {
      setError('Password must be at least 10 characters long.');
      return;
    }
    if (password !== confirm) {
      setError('Passwords do not match.');
      return;
    }
    setSubmitting(true);
    try {
      const res = await fetch('/api/auth/set-password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ token, password }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data?.error?.message || 'Could not set password.');
        return;
      }
      setDone(true);
    } catch {
      setError('Network error while setting password.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] flex items-center justify-center p-6">
      <div className="w-full max-w-md bg-[var(--sf)] border border-[var(--ln)] rounded-md p-6 text-xs space-y-4">
        <div>
          <h1 className="text-lg font-bold tracking-tight m-0 text-[var(--ink)]">Production Planner</h1>
          <p className="text-xs text-[var(--mu)] mt-1 mb-0">
            {kind === 'invite' ? 'Accept invitation and set password' : 'Reset your password'}
          </p>
        </div>

        {checking ? (
          <p className="text-[var(--mu)] m-0">Checking link...</p>
        ) : done ? (
          <div className="space-y-3">
            <div className="p-3 rounded border border-[var(--ok)] bg-[var(--ok-bg)] text-[var(--ok)]">
              Your password has been saved. You can now sign in.
            </div>
            <Link
              to="/"
              className="inline-flex items-center justify-center w-full h-9 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold no-underline"
            >
              Go to sign in
            </Link>
          </div>
        ) : !valid ? (
          <div className="space-y-3">
            <div className="p-3 rounded border border-[var(--bad)] bg-[var(--bad-bg)] text-[var(--bad)]">
              This link is invalid or has expired. Ask your Admin to send a new invitation or reset link.
            </div>
            <Link
              to="/"
              className="inline-flex items-center justify-center w-full h-9 rounded border border-[var(--ln)] text-[var(--ink)] font-medium no-underline"
            >
              Back to sign in
            </Link>
          </div>
        ) : (
          <form onSubmit={handleSubmit} className="space-y-3">
            {email && <p className="text-[var(--mu)] m-0">Account: <strong className="text-[var(--ink)]">{email}</strong></p>}
            <label className="flex flex-col gap-1">
              <span>New password (min 10 characters)</span>
              <input
                type="password"
                required
                minLength={10}
                autoComplete="new-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="h-9 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] text-[var(--ink)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span>Confirm password</span>
              <input
                type="password"
                required
                minLength={10}
                autoComplete="new-password"
                value={confirm}
                onChange={(e) => setConfirm(e.target.value)}
                className="h-9 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] text-[var(--ink)]"
              />
            </label>
            {error && <p className="text-[var(--bad)] m-0">{error}</p>}
            <button
              type="submit"
              disabled={submitting}
              className="w-full h-9 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer disabled:opacity-60"
            >
              {submitting ? 'Saving...' : 'Save password'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
