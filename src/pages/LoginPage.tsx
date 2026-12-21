import { useState } from 'react';
import { useAuth } from '../context/AuthContext';

export function LoginPage() {
  const { setupStatus, login, refreshSetupStatus } = useAuth();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      await login(email, password);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Sign-in failed.');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="min-h-screen bg-[var(--bg)] flex items-center justify-center p-6">
      <div className="w-full max-w-md bg-[var(--sf)] border border-[var(--ln)] rounded-md p-6">
        <div className="mb-5">
          <h1 className="text-lg font-bold tracking-tight m-0 text-[var(--ink)]">Production Planner</h1>
          <p className="text-xs text-[var(--mu)] mt-1 mb-0">
            CCS Spacemaker SI Private Limited
          </p>
        </div>

        {!setupStatus?.databaseConfigured || !setupStatus?.databaseConnected ? (
          <div className="space-y-3 text-xs">
            <div className="p-3 rounded border border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)]">
              <div className="font-semibold mb-1">Database connection required</div>
              <p className="m-0">
                {setupStatus?.databaseConfigured
                  ? 'Could not connect to PostgreSQL using DATABASE_URL.'
                  : 'DATABASE_URL is not configured in Secrets.'}
              </p>
            </div>
            <p className="text-[var(--mu)] m-0">
              Add these environment secrets in Settings → Secrets, then restart the server:
            </p>
            <ul className="pl-4 m-0 space-y-1 text-[var(--ink)] font-num">
              <li>DATABASE_URL</li>
              <li>TEST_DATABASE_URL</li>
              <li>ADMIN_EMAIL</li>
              <li>ADMIN_PASSWORD (min 10 chars)</li>
            </ul>
            <button
              type="button"
              onClick={() => { void refreshSetupStatus(); }}
              className="mt-2 px-3 py-1.5 rounded bg-[var(--ac)] text-[var(--ac-ink)] text-xs font-semibold cursor-pointer"
            >
              Retry connection
            </button>
          </div>
        ) : !setupStatus.hasActiveUsers ? (
          <div className="space-y-3 text-xs">
            <div className="p-3 rounded border border-[var(--warn)] bg-[var(--warn-bg)] text-[var(--warn)]">
              <div className="font-semibold mb-1">Initial Admin not configured</div>
              <p className="m-0">
                {setupStatus.envAdminError ||
                  'Set ADMIN_EMAIL and ADMIN_PASSWORD (minimum 10 characters) in Settings → Secrets, then restart the server to create the first Admin account.'}
              </p>
            </div>
            <p className="text-[var(--mu)] m-0">
              Public Admin account creation is disabled. Once configured via Secrets, restart the server and sign in here.
            </p>
            <button
              type="button"
              onClick={() => { void refreshSetupStatus(); }}
              className="px-3 py-1.5 rounded border border-[var(--ln)] bg-[var(--sf)] text-xs font-medium cursor-pointer"
            >
              Check again
            </button>
          </div>
        ) : (
          <form onSubmit={handleLogin} className="space-y-3 text-xs">
            <label className="flex flex-col gap-1">
              <span>Email</span>
              <input
                type="email"
                required
                autoComplete="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="h-9 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] text-[var(--ink)]"
              />
            </label>
            <label className="flex flex-col gap-1">
              <span>Password</span>
              <input
                type="password"
                required
                autoComplete="current-password"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="h-9 px-2.5 border border-[var(--ln)] rounded bg-[var(--sf)] text-[var(--ink)]"
              />
            </label>
            {error && <p className="text-[var(--bad)] m-0">{error}</p>}
            <button
              type="submit"
              disabled={submitting}
              className="w-full h-9 rounded bg-[var(--ac)] text-[var(--ac-ink)] font-semibold cursor-pointer disabled:opacity-60"
            >
              {submitting ? 'Signing in...' : 'Sign in'}
            </button>
          </form>
        )}
      </div>
    </div>
  );
}
