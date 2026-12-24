# Production Planner — Deployment & Operations Guide

This guide covers building, configuring, scheduling, backing up, and maintaining the Production Planner application in production.

## 1. Container Build & Run

The repository includes a multi-stage `Dockerfile` and `.dockerignore` that exclude `/docs`, `tests`, `.git`, and `.env` files from the runtime image.

```bash
docker build -t production-planner:latest .
docker run -d \
  --name production-planner \
  -p 3000:3000 \
  --env-file /etc/production-planner/env \
  production-planner:latest
```

On startup, the server:
1. Applies pending SQL migrations from `src/server/db/migrations/`.
2. Ensures the initial Admin account exists from `ADMIN_EMAIL` and `ADMIN_PASSWORD`.
3. Starts the background planning worker and health endpoints on port `3000`.
4. Serves the built frontend from `dist/` and blocks any path containing `/docs` with HTTP `404`.

## 2. Environment Variables

Configure these via your host secrets manager (never commit values to git):

| Variable | Required | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | Yes | PostgreSQL connection string for the live database (TLS required in production). |
| `ADMIN_EMAIL` | First boot | Email address for the initial Admin user. |
| `ADMIN_PASSWORD` | First boot | Password for the initial Admin user (min 10 characters; hashed with Argon2id). |
| `PORT` | No | HTTP listening port (defaults to `3000`). |
| `NODE_ENV` | Yes | Set to `production` to enable HSTS, production cookies, and static serving from `dist/`. |
| `GEMINI_API_KEY` | Optional | Server-side key enabling the Ask assistant panel (Section 15.5). When unset, Ask clearly reports that it is not configured. |
| `SCHEDULER_SECRET` | Yes (for cron) | High-entropy secret (32+ random bytes) authenticating external cron calls to `/api/internal/jobs/*`. Fails closed (`503`) if unset. |
| `TEST_DATABASE_URL` | CI only | Separate empty PostgreSQL database for automated tests. Never set this to the production database. |

## 3. Health Checks

Both endpoints check database connectivity and return `200` when healthy or `503` when the database cannot be reached:

- `GET /health`
- `GET /api/health`

Configure your load balancer / container orchestrator liveness and readiness probes against `GET /api/health`.

## 4. Scheduled Jobs (External Scheduler Triggers)

Every scheduled job is idempotent (safe to retry) and exposed as a secret-protected `POST` endpoint. Provide `SCHEDULER_SECRET` using either:

- `X-Scheduler-Secret: <SCHEDULER_SECRET>`
- `Authorization: Bearer <SCHEDULER_SECRET>`

| Job Endpoint | Recommended Schedule (IST) | Purpose |
| --- | --- | --- |
| `POST /api/internal/jobs/hold-expiry` | Every 15 minutes | Ends expired order holds, restores prior status, raises `A21`. |
| `POST /api/internal/jobs/hold-ending-soon` | Daily `08:00 IST` (`02:30 UTC`) | Raises `A22` once per order for holds ending tomorrow (IST). |
| `POST /api/internal/jobs/release-due-batches` | Every 15 minutes | Releases `Planned` batches whose planned release date has arrived. |
| `POST /api/internal/jobs/alert-evaluate` | Every 10 minutes | Evaluates and auto-resolves open alerts (`A01`–`A23`). |
| `POST /api/internal/jobs/alert-digest` | Daily `08:00 IST` (`02:30 UTC`) | Builds daily open-alert summary (SMTP delivery disabled in Stage 7). |
| `POST /api/internal/jobs/capital-snapshot` | Daily `00:30 IST` (`19:00 UTC` prev day) | Writes `capital_daily` snapshot rows in integer paise. |
| `POST /api/internal/jobs/duration-learning` | Daily `01:00 IST` (`19:30 UTC` prev day) | Updates `duration_suggestions` (last 90 days, >=5 completed ops; never auto-applies). |
| `POST /api/internal/jobs/recover-stuck-jobs` | Every 10 minutes | Marks planning jobs stuck past `job_stuck_timeout_minutes` as failed. |
| `POST /api/internal/jobs/retention-cleanup` | Daily `01:30 IST` (`20:00 UTC` prev day) | Deletes Ask messages older than 30 days and resolved alerts older than 1 year. |

Example cron entry:

```bash
30 19 * * * curl -sf -X POST -H "X-Scheduler-Secret: ${SCHEDULER_SECRET}" https://<host>/api/internal/jobs/duration-learning
```

The server also runs an in-process fallback loop for single-container deployments. In multi-instance deployments, trigger jobs from one external scheduler so executions are centralized and monitored.

## 5. Backups, Point-in-Time Recovery & Restore Drill

- **Daily automated backups**: Retain daily PostgreSQL full snapshots for **30 days**.
- **Point-in-Time Recovery (PITR)**: Enable WAL archiving / managed PITR with at least **7 days** of recovery window.
- **Quarterly restore test**:
  1. Provision a throwaway empty PostgreSQL database.
  2. Restore the latest backup snapshot (and test PITR replay to a recent timestamp).
  3. Point `TEST_DATABASE_URL` at the restored copy, verify row counts and `audit_logs` integrity, and confirm `GET /api/health` returns `ok: true`.
  4. Record date, recovery duration, and verifier sign-off; drop the temporary database.

## 6. Secret Rotation Guide

Rotate secrets quarterly and immediately after any suspected exposure:

1. **`SCHEDULER_SECRET`**:
   - Generate a new 32-byte secret (`openssl rand -hex 32`).
   - Update `SCHEDULER_SECRET` on the application container and redeploy.
   - Update the external scheduler secret header immediately after rollout.
2. **`GEMINI_API_KEY`**:
   - Issue a replacement key in your API console.
   - Update `GEMINI_API_KEY` in Secrets and restart the server.
   - Revoke the old key.
3. **`DATABASE_URL`**:
   - Create or rotate the database user password (preferring dual-password transition if supported).
   - Update `DATABASE_URL` in Secrets, restart containers, confirm `/api/health`, then revoke old credentials.
4. **`ADMIN_EMAIL` / `ADMIN_PASSWORD`**:
   - Change the password inside the application (`Change password`) or reset via Admin account controls.
   - Update `ADMIN_PASSWORD` in Secrets only if bootstrap automation relies on it.
5. **`TEST_DATABASE_URL`**:
   - Rotate CI test database credentials independently from production; never share credentials between environments.

## 7. Security Notes

- Keep `/docs` out of production containers and reverse proxies (also blocked in Express with HTTP `404`).
- Terminate TLS at the reverse proxy/load balancer so `Strict-Transport-Security` and `Secure` session cookies operate over HTTPS.
- ERP sync (`src/server/stage7/erpAdapter.ts`) is currently a disabled stub and performs no outbound calls.
- Real SMTP email delivery is not enabled in Stage 7; `alert-digest` returns a structured summary only.
