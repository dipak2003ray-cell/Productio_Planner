import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer as createViteServer } from 'vite';
import { createApiApp } from './src/server/app.js';
import { isDatabaseConfigured, query } from './src/server/db/pool.js';
import { runMigrations } from './src/server/db/migrate.js';
import { ensureEnvAdminUser } from './src/server/auth/routes.js';
import { runHoldAutoExpiryJob, runHoldEndingSoonAlertJob } from './src/server/orders/service.js';
import { startPlanningJobWorker } from './src/server/planning/queue.js';
import { runAlertEvaluator } from './src/server/stage5/service.js';
import { runDailyCapitalSnapshotJob } from './src/server/stage6/service.js';
import { runDurationLearningJob } from './src/server/stage7/durationLearning.js';
import { runAlertDigestJob, runRetentionCleanupJob } from './src/server/stage7/schedulerJobs.js';
import { redactSecrets } from './src/server/stage7/askService.js';
import { toIstDateOnly } from './src/shared/orders.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

async function startServer() {
  const app = createApiApp();
  const PORT = Number(process.env.PORT) || 3000;
  const isProd = process.env.NODE_ENV === 'production';

  // Attempt migrations & env Admin bootstrap cleanly if DATABASE_URL is configured
  if (isDatabaseConfigured()) {
    try {
      const applied = await runMigrations();
      if (applied.length > 0) {
        console.log(JSON.stringify({ level: 'info', msg: `Applied migrations: ${applied.join(', ')}` }));
      }
      await ensureEnvAdminUser();
      const runHoldChecks = async () => {
        try {
          await runHoldAutoExpiryJob();
          await runHoldEndingSoonAlertJob();
        } catch (err) {
          console.error(JSON.stringify({ level: 'error', msg: 'Hold background job failed', detail: redactSecrets(err instanceof Error ? err.message : String(err)) }));
        }
      };
      setTimeout(runHoldChecks, 15_000).unref();
      setInterval(runHoldChecks, 15 * 60_000).unref();

      let lastCapitalSnapIstDate = '';
      let lastDurationLearningIstDate = '';
      let lastDigestIstDate = '';
      let lastRetentionIstDate = '';
      const runPeriodicStage6Jobs = async () => {
        try {
          await runAlertEvaluator({ query });
          const nowIst = new Date(Date.now() + 330 * 60_000);
          const istDate = toIstDateOnly(new Date());
          const istMinOfDay = nowIst.getUTCHours() * 60 + nowIst.getUTCMinutes();
          if (istMinOfDay >= 30 && lastCapitalSnapIstDate !== istDate) {
            lastCapitalSnapIstDate = istDate;
            await runDailyCapitalSnapshotJob();
          }
          if (istMinOfDay >= 60 && lastDurationLearningIstDate !== istDate) {
            lastDurationLearningIstDate = istDate;
            await runDurationLearningJob();
          }
          if (istMinOfDay >= 480 && lastDigestIstDate !== istDate) {
            lastDigestIstDate = istDate;
            await runAlertDigestJob();
          }
          if (istMinOfDay >= 90 && lastRetentionIstDate !== istDate) {
            lastRetentionIstDate = istDate;
            await runRetentionCleanupJob();
          }
        } catch (err) {
          console.error(JSON.stringify({ level: 'error', msg: 'Periodic scheduled job failed', detail: redactSecrets(err instanceof Error ? err.message : String(err)) }));
        }
      };
      setTimeout(runPeriodicStage6Jobs, 20_000).unref();
      setInterval(runPeriodicStage6Jobs, 10 * 60_000).unref();

      const stopPlanningWorker = startPlanningJobWorker(2_000);
      const shutdownWorker = () => {
        void stopPlanningWorker().catch(() => {});
      };
      process.once('SIGTERM', shutdownWorker);
      process.once('SIGINT', shutdownWorker);
    } catch (err) {
      console.error(
        JSON.stringify({
          level: 'error',
          msg: 'Startup DB migration/bootstrap failed',
          detail: redactSecrets(err instanceof Error ? err.message : String(err)),
        }),
      );
    }
  } else {
    console.log(JSON.stringify({ level: 'warn', msg: 'DATABASE_URL not set — server running in awaiting-database state.' }));
  }

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true, allowedHosts: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.join(__dirname, 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(JSON.stringify({ level: 'info', msg: `Production Planner listening on http://0.0.0.0:${PORT}` }));
  });
}

startServer();
