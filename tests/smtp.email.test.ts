import test, { after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import {
  DEFAULT_GMAIL_HOST,
  DEFAULT_GMAIL_PORT,
  explainSmtpError,
  readSmtpConfig,
  redactSmtpSecrets,
  sendSmtpMessage,
} from '../src/server/email/smtp.js';
import { sendCriticalAlertEmailsForNewAlerts, sendEmailSafe } from '../src/server/email/service.js';
import { createApiApp } from '../src/server/app.js';
import { query } from '../src/server/db/pool.js';
import { hashPassword } from '../src/server/auth/password.js';
import { executeScheduledJob } from '../src/server/stage7/schedulerJobs.js';
import { redactSecrets } from '../src/server/stage7/askService.js';
import { closeTestDatabasePool, withTestDatabase } from './helpers/cleanTestDb.js';

interface CapturedMail {
  from: string;
  to: string[];
  raw: string;
  subject: string;
  body: string;
  authenticated: boolean;
}

function parseHeader(raw: string, name: string): string {
  const headerBlock = raw.split(/\r\n\r\n/)[0] || '';
  const re = new RegExp(`^${name}:\\s*(.+)$`, 'im');
  const m = re.exec(headerBlock);
  return m ? m[1].trim() : '';
}

function startFakeSmtpServer(opts?: {
  expectedUser?: string;
  expectedPassword?: string;
  authErrorReply?: string;
}) {
  const messages: CapturedMail[] = [];
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    let buffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let currentFrom = '';
    let currentTo: string[] = [];
    let authenticated = false;

    const reply = (line: string) => {
      if (!socket.destroyed) socket.write(`${line}\r\n`);
    };
    reply('220 fake-smtp.local ESMTP ready');

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);

        if (inData) {
          if (line === '.') {
            inData = false;
            const unstuffed = dataLines.map((l) => (l.startsWith('..') ? l.slice(1) : l)).join('\r\n');
            const bodyIdx = unstuffed.indexOf('\r\n\r\n');
            messages.push({
              from: currentFrom,
              to: [...currentTo],
              raw: unstuffed,
              subject: parseHeader(unstuffed, 'Subject'),
              body: bodyIdx >= 0 ? unstuffed.slice(bodyIdx + 4) : '',
              authenticated,
            });
            dataLines = [];
            currentFrom = '';
            currentTo = [];
            reply('250 2.0.0 Message accepted');
          } else {
            dataLines.push(line);
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO')) {
          reply('250-fake-smtp.local');
          reply('250-AUTH PLAIN LOGIN');
          reply('250 8BITMIME');
        } else if (upper.startsWith('HELO')) {
          reply('250 fake-smtp.local');
        } else if (upper.startsWith('AUTH PLAIN ')) {
          if (opts?.authErrorReply) {
            reply(opts.authErrorReply);
            continue;
          }
          const b64 = line.slice('AUTH PLAIN '.length).trim();
          const decoded = Buffer.from(b64, 'base64').toString('utf8');
          const parts = decoded.split('\0');
          const user = parts[1] || '';
          const pass = parts[2] || '';
          if (
            (!opts?.expectedUser || user === opts.expectedUser) &&
            (!opts?.expectedPassword || pass === opts.expectedPassword)
          ) {
            authenticated = true;
            reply('235 2.7.0 Accepted');
          } else {
            reply('535-5.7.8 Username and Password not accepted.');
            reply('535 5.7.8 BadCredentials');
          }
        } else if (upper.startsWith('MAIL FROM:')) {
          currentFrom = line.slice('MAIL FROM:'.length).trim();
          reply('250 OK');
        } else if (upper.startsWith('RCPT TO:')) {
          currentTo.push(line.slice('RCPT TO:'.length).trim());
          reply('250 OK');
        } else if (upper === 'DATA') {
          inData = true;
          dataLines = [];
          reply('354 Start mail input; end with <CRLF>.<CRLF>');
        } else if (upper === 'QUIT') {
          reply('221 Bye');
          socket.end();
        } else {
          reply('250 OK');
        }
      }
    });
  });

  return new Promise<{
    port: number;
    messages: CapturedMail[];
    clear: () => void;
    close: () => Promise<void>;
  }>((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      resolve({
        port,
        messages,
        clear: () => { messages.length = 0; },
        close: () => new Promise<void>((res) => server.close(() => res())),
      });
    });
  });
}

const MAIL_ENV_KEYS = [
  'MAIL_ADDRESS',
  'MAIL_APP_PASSWORD',
  'SMTP_HOST',
  'SMTP_PORT',
  'SMTP_USER',
  'SMTP_PASSWORD',
  'SMTP_FROM',
  'APP_URL',
] as const;

function saveEnv() {
  const snap: Record<string, string | undefined> = {};
  for (const k of MAIL_ENV_KEYS) snap[k] = process.env[k];
  return () => {
    for (const k of MAIL_ENV_KEYS) {
      if (snap[k] === undefined) delete process.env[k];
      else process.env[k] = snap[k];
    }
  };
}

function clearMailEnv() {
  for (const k of MAIL_ENV_KEYS) delete process.env[k];
}

// ============================================================
// Pure Unit Tests (run locally AND in CI without Postgres)
// ============================================================
test('Email config: unconfigured MAIL_ADDRESS & MAIL_APP_PASSWORD shows email off and in-app-only alerts', async () => {
  const restore = saveEnv();
  try {
    clearMailEnv();
    const { config, status } = readSmtpConfig();
    assert.equal(config, null);
    assert.equal(status.configured, false);
    assert.equal(status.mode, 'unconfigured');
    assert.ok(status.missing.includes('MAIL_ADDRESS'));
    assert.ok(status.missing.includes('MAIL_APP_PASSWORD'));
    assert.match(status.message, /Email is off/);
    assert.match(status.in_app_only_summary, /Alerts still appear in the Alerts bell/);
    assert.ok(status.in_app_only_alerts.length >= 3);

    const sendRes = await sendEmailSafe({
      to: 'planner@example.com',
      subject: 'Test',
      text: 'Hello',
    });
    assert.equal(sendRes.sent, false);
    assert.ok(sendRes.skipped);
  } finally {
    restore();
  }
});

test('Email config: MAIL_ADDRESS + MAIL_APP_PASSWORD uses Gmail STARTTLS defaults and normalizes 4x4 App Password', () => {
  const restore = saveEnv();
  try {
    clearMailEnv();
    process.env.MAIL_ADDRESS = 'plant@gmail.com';
    process.env.MAIL_APP_PASSWORD = 'abcd efgh ijkl mnop';

    const { config, status } = readSmtpConfig();
    assert.ok(config);
    assert.equal(config.host, DEFAULT_GMAIL_HOST);
    assert.equal(config.port, DEFAULT_GMAIL_PORT);
    assert.equal(config.requireStartTls, true);
    assert.equal(config.user, 'plant@gmail.com');
    assert.equal(config.password, 'abcdefghijklmnop');
    assert.equal(config.from, 'Production Planner <plant@gmail.com>');
    assert.equal(status.configured, true);
    assert.equal(status.mode, 'gmail');
    assert.equal(status.starttls, true);
    assert.equal(redactSmtpSecrets('leaked abcd efgh ijkl mnop and abcdefghijklmnop'), 'leaked [redacted] and [redacted]');
    assert.equal(redactSecrets('leaked abcd efgh ijkl mnop and abcdefghijklmnop'), 'leaked [redacted] and [redacted]');
  } finally {
    restore();
  }
});

test('SMTP client: MAIL_ADDRESS + MAIL_APP_PASSWORD with host/port override works against local fake SMTP server', async () => {
  const fake = await startFakeSmtpServer({ expectedUser: 'plant@gmail.com', expectedPassword: 'FakeAppPassword2026' });
  const restore = saveEnv();
  try {
    clearMailEnv();
    process.env.MAIL_ADDRESS = 'plant@gmail.com';
    process.env.MAIL_APP_PASSWORD = 'FakeAppPassword2026';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(fake.port);

    const { config, status } = readSmtpConfig();
    assert.ok(config);
    assert.equal(status.from, 'Production Planner <plant@gmail.com>');
    const res = await sendSmtpMessage(config, {
      to: 'ops@example.com',
      subject: '[Planner] Critical: Machine M-01 is down',
      text: 'Line 1\n.Leading dot line\nLine 3',
    });
    assert.equal(res.accepted, true);
    assert.equal(fake.messages.length, 1);
    assert.equal(fake.messages[0].authenticated, true);
    assert.equal(fake.messages[0].from, '<plant@gmail.com>');
    assert.match(fake.messages[0].raw, /^From: Production Planner <plant@gmail\.com>/m);
    assert.equal(fake.messages[0].subject, '[Planner] Critical: Machine M-01 is down');
    assert.match(fake.messages[0].body, /\.Leading dot line/);
    assert.ok(!fake.messages[0].raw.includes('FakeAppPassword2026'));
  } finally {
    restore();
    await fake.close();
  }
});

test('SMTP errors: translates wrong password and missing 2-Step Verification into plain language and redacts secrets', async () => {
  const fake2sv = await startFakeSmtpServer({
    authErrorReply: '534 5.7.9 Application-specific password required.',
  });
  const restore = saveEnv();
  try {
    clearMailEnv();
    process.env.MAIL_ADDRESS = 'plant@gmail.com';
    process.env.MAIL_APP_PASSWORD = 'SecretAppPass#99';
    process.env.SMTP_HOST = '127.0.0.1';
    process.env.SMTP_PORT = String(fake2sv.port);

    const { config } = readSmtpConfig();
    assert.ok(config);

    await assert.rejects(
      () => sendSmtpMessage(config, { to: 'a@example.com', subject: 'Hi\r\nBcc: evil@example.com', text: 'x' }),
      /Invalid SMTP header value/,
    );

    try {
      await sendSmtpMessage(config, { to: 'a@example.com', subject: '2SV test', text: 'x' });
      assert.fail('Expected auth failure');
    } catch (err) {
      const explained = explainSmtpError(err, config);
      assert.match(explained, /2-Step Verification/i);
      assert.ok(!explained.includes('SecretAppPass#99'));
    }

    const wrongGmailMsg = explainSmtpError(
      new Error('535-5.7.8 Username and Password not accepted SecretAppPass#99'),
      { host: DEFAULT_GMAIL_HOST, port: DEFAULT_GMAIL_PORT, mode: 'gmail' },
    );
    assert.match(wrongGmailMsg, /Wrong Gmail address or App Password/i);
    assert.ok(!wrongGmailMsg.includes('SecretAppPass#99'));

    const wrongCustomMsg = explainSmtpError(
      new Error('535-5.7.8 Username and Password not accepted SecretAppPass#99'),
      config,
    );
    assert.match(wrongCustomMsg, /Wrong SMTP username or password/i);
    assert.ok(!wrongCustomMsg.includes('SecretAppPass#99'));
  } finally {
    restore();
    await fake2sv.close();
  }
});

// ============================================================
// Database Integration Tests (executed in CI with REQUIRE_DB_TESTS=1)
// ============================================================
const hasTestDb = Boolean((process.env.TEST_DATABASE_URL || '').trim());
const requireDbTests = process.env.REQUIRE_DB_TESTS === '1';
const dbTest = !hasTestDb && !requireDbTests ? test.skip : test;

async function startTestApp() {
  const app = createApiApp();
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((res) => server.close(() => res())),
  };
}

function extractCookies(res: Response): Record<string, string> {
  const out: Record<string, string> = {};
  const list = res.headers.getSetCookie ? res.headers.getSetCookie() : [];
  for (const c of list) {
    const [pair] = c.split(';');
    const eq = pair.indexOf('=');
    if (eq > 0) out[pair.slice(0, eq).trim()] = pair.slice(eq + 1).trim();
  }
  return out;
}

function cookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies).map(([k, v]) => `${k}=${v}`).join('; ');
}

async function loginAs(baseUrl: string, email: string, password: string) {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: baseUrl },
    body: JSON.stringify({ email, password }),
  });
  assert.equal(res.status, 200, `Login failed for ${email}: ${res.status}`);
  const cookies = extractCookies(res);
  const csrf = cookies['pp_csrf'] || '';
  return { cookies, csrf };
}

beforeEach(() => {
  clearMailEnv();
});

after(async () => {
  await closeTestDatabasePool();
});

dbTest('DB + SMTP: simple Gmail setup, Send test email (pass & wrong-password), invitations, critical alerts once, digest, and zero secret leaks', async () => {
  if (!hasTestDb) throw new Error('TEST_DATABASE_URL is required when REQUIRE_DB_TESTS=1.');
  const fake = await startFakeSmtpServer({ expectedUser: 'planner-bot@gmail.com', expectedPassword: 'CiFakeAppPassword#42' });
  const restore = saveEnv();

  try {
    await withTestDatabase(async () => {
      const srv = await startTestApp();
      try {
        const adminPw = 'AdminTestPass#2026';
        const plannerPw = 'PlannerTestPass#2026';
        const adminHash = await hashPassword(adminPw);
        const plannerHash = await hashPassword(plannerPw);

        const divA = (await query<{ id: string }>(
          `INSERT INTO divisions (code, name) VALUES ('DIVA', 'Division A') RETURNING id`,
        )).rows[0].id;
        const divB = (await query<{ id: string }>(
          `INSERT INTO divisions (code, name) VALUES ('DIVB', 'Division B') RETURNING id`,
        )).rows[0].id;
        const custId = (await query<{ id: string }>(
          `INSERT INTO customers (code, name, priority_class) VALUES ('C-SMTP1', 'SMTP Test Customer', 'A') RETURNING id`,
        )).rows[0].id;
        const ordA = (await query<{ id: string }>(
          `INSERT INTO orders (order_no, customer_id, order_date, division_id, priority, status)
           VALUES ('ORD-2026-9001', $1, '2026-06-15', $2, 'Normal', 'Confirmed') RETURNING id`,
          [custId, divA],
        )).rows[0].id;
        const ordB = (await query<{ id: string }>(
          `INSERT INTO orders (order_no, customer_id, order_date, division_id, priority, status)
           VALUES ('ORD-2026-9002', $1, '2026-06-15', $2, 'Normal', 'Confirmed') RETURNING id`,
          [custId, divB],
        )).rows[0].id;

        await query(
          `INSERT INTO users (name, email, password_hash, role, division_scope, status)
           VALUES
             ('Admin User', 'admin@smtp.test', $1, 'Admin', '{}', 'Active'),
             ('Planner DivA', 'planner-a@smtp.test', $2, 'Planner', $3::uuid[], 'Active'),
             ('Planner DivB', 'planner-b@smtp.test', $2, 'Planner', $4::uuid[], 'Active'),
             ('Sales DivA', 'sales-a@smtp.test', $2, 'Sales', $3::uuid[], 'Active'),
             ('Inactive Planner', 'inactive@smtp.test', $2, 'Planner', '{}', 'Inactive')`,
          [adminHash, plannerHash, [divA], [divB]],
        );

        const admin = await loginAs(srv.baseUrl, 'admin@smtp.test', adminPw);
        const planner = await loginAs(srv.baseUrl, 'planner-a@smtp.test', plannerPw);

        // 1. Without MAIL_ADDRESS / MAIL_APP_PASSWORD, email is off, alerts are listed as in-app only, and app works
        const smtpOffRes = await fetch(`${srv.baseUrl}/api/admin/smtp-status`, {
          headers: { Cookie: cookieHeader(admin.cookies) },
        });
        assert.equal(smtpOffRes.status, 200);
        const smtpOffBody = await smtpOffRes.json() as {
          configured: boolean;
          message: string;
          in_app_only_alerts: string[];
        };
        assert.equal(smtpOffBody.configured, false);
        assert.match(smtpOffBody.message, /MAIL_ADDRESS/);
        assert.match(smtpOffBody.message, /MAIL_APP_PASSWORD/);
        assert.ok(smtpOffBody.in_app_only_alerts.length >= 3);

        const noSmtpCreate = await fetch(`${srv.baseUrl}/api/users`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: srv.baseUrl,
            Cookie: cookieHeader(admin.cookies),
            'X-CSRF-Token': admin.csrf,
          },
          body: JSON.stringify({ name: 'No SMTP Invitee', email: 'nosmtp@smtp.test', role: 'Sales', division_scope: [divA] }),
        });
        assert.equal(noSmtpCreate.status, 201);
        const noSmtpData = await noSmtpCreate.json() as { email_sent: boolean; email_notice: string };
        assert.equal(noSmtpData.email_sent, false);
        assert.match(noSmtpData.email_notice, /MAIL_ADDRESS/);

        // 2. Configure MAIL_ADDRESS + MAIL_APP_PASSWORD (with host/port override pointing to fake SMTP)
        process.env.MAIL_ADDRESS = 'planner-bot@gmail.com';
        process.env.MAIL_APP_PASSWORD = 'CiFakeAppPassword#42';
        process.env.SMTP_HOST = '127.0.0.1';
        process.env.SMTP_PORT = String(fake.port);
        process.env.APP_URL = srv.baseUrl;

        const smtpOnRes = await fetch(`${srv.baseUrl}/api/admin/smtp-status`, {
          headers: { Cookie: cookieHeader(admin.cookies) },
        });
        const smtpOnBody = await smtpOnRes.text();
        assert.equal(smtpOnRes.status, 200);
        assert.ok(!smtpOnBody.includes('CiFakeAppPassword#42'));
        const smtpOnJson = JSON.parse(smtpOnBody) as { configured: boolean; from: string };
        assert.equal(smtpOnJson.configured, true);
        assert.equal(smtpOnJson.from, 'Production Planner <planner-bot@gmail.com>');

        // 2b. Send test email: non-Admin blocked (403); Admin succeeds to admin@smtp.test
        const testEmailForbidden = await fetch(`${srv.baseUrl}/api/admin/smtp-test`, {
          method: 'POST',
          headers: {
            Origin: srv.baseUrl,
            Cookie: cookieHeader(planner.cookies),
            'X-CSRF-Token': planner.csrf,
          },
        });
        assert.equal(testEmailForbidden.status, 403);

        fake.clear();
        const testEmailOk = await fetch(`${srv.baseUrl}/api/admin/smtp-test`, {
          method: 'POST',
          headers: {
            Origin: srv.baseUrl,
            Cookie: cookieHeader(admin.cookies),
            'X-CSRF-Token': admin.csrf,
          },
        });
        assert.equal(testEmailOk.status, 200);
        const testEmailJson = await testEmailOk.json() as { ok: boolean; to: string; message: string };
        assert.equal(testEmailJson.ok, true);
        assert.equal(testEmailJson.to, 'admin@smtp.test');
        assert.equal(fake.messages.length, 1);
        assert.ok(fake.messages[0].to.some((t) => t.includes('admin@smtp.test')));
        assert.equal(fake.messages[0].subject, '[Planner] Test email');
        assert.match(fake.messages[0].raw, /^From: Production Planner <planner-bot@gmail\.com>/m);

        // 2c. Wrong password shows plain-language error and never leaks MAIL_APP_PASSWORD
        process.env.MAIL_APP_PASSWORD = 'WrongAppPassword!77';
        const testEmailBad = await fetch(`${srv.baseUrl}/api/admin/smtp-test`, {
          method: 'POST',
          headers: {
            Origin: srv.baseUrl,
            Cookie: cookieHeader(admin.cookies),
            'X-CSRF-Token': admin.csrf,
          },
        });
        assert.equal(testEmailBad.status, 422);
        const testBadText = await testEmailBad.text();
        assert.ok(!testBadText.includes('WrongAppPassword!77'));
        const testBadJson = JSON.parse(testBadText) as { error: { code: string; message: string } };
        assert.equal(testBadJson.error.code, 'smtp_test_failed');
        assert.match(testBadJson.error.message, /Wrong/i);

        // Restore valid app password for remaining tests
        process.env.MAIL_APP_PASSWORD = 'CiFakeAppPassword#42';

        // 3. Invitation email + 3-day token consumption
        fake.clear();
        const inviteRes = await fetch(`${srv.baseUrl}/api/users`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: srv.baseUrl,
            Cookie: cookieHeader(admin.cookies),
            'X-CSRF-Token': admin.csrf,
          },
          body: JSON.stringify({ name: 'Invited User', email: 'invited@smtp.test', role: 'Purchase', division_scope: [divA] }),
        });
        assert.equal(inviteRes.status, 201);
        const inviteJson = await inviteRes.json() as { email_sent: boolean; invite_link_expires_days: number };
        assert.equal(inviteJson.email_sent, true);
        assert.equal(inviteJson.invite_link_expires_days, 3);
        assert.equal(fake.messages.length, 1);
        assert.ok(fake.messages[0].to.some((t) => t.includes('invited@smtp.test')));
        assert.match(fake.messages[0].body, /valid for 3 days/);

        const tokenMatch = /\/set-password\?token=([A-Za-z0-9_-]+)/.exec(fake.messages[0].body);
        assert.ok(tokenMatch);
        const inviteToken = tokenMatch[1];

        const setPwRes = await fetch(`${srv.baseUrl}/api/auth/set-password`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Origin: srv.baseUrl },
          body: JSON.stringify({ token: inviteToken, password: 'InvitedNewPass#2026' }),
        });
        assert.equal(setPwRes.status, 200);
        await loginAs(srv.baseUrl, 'invited@smtp.test', 'InvitedNewPass#2026');

        // 4. Critical alert emailed ONCE + 08:00 IST warnings digest
        await query(
          `INSERT INTO settings (key, value) VALUES ('alert_email_enabled', 'true'::jsonb)
           ON CONFLICT (key) DO UPDATE SET value = 'true'::jsonb`,
        );
        await query(
          `INSERT INTO alerts (alert_type, entity_key, severity, message, order_id, raised_at)
           VALUES
             ('A01', 'late_ord:diva', 'Critical', 'Order ORD-2026-9001 is predicted to finish 2 days after its due date.', $1, now()),
             ('A02', 'risk_ord:diva', 'Warning', 'Order ORD-2026-9001 is at risk: Short material.', $1, now()),
             ('A02', 'risk_ord:divb', 'Warning', 'Order ORD-2026-9002 is at risk: Short material.', $2, now())`,
          [ordA, ordB],
        );

        fake.clear();
        const critFirst = await sendCriticalAlertEmailsForNewAlerts();
        assert.equal(critFirst.alerts_processed, 1);
        const critRecipients = fake.messages.map((m) => m.to.join(',')).sort();
        assert.ok(critRecipients.some((r) => r.includes('planner-a@smtp.test')));
        assert.ok(critRecipients.some((r) => r.includes('sales-a@smtp.test')));
        assert.ok(critRecipients.some((r) => r.includes('admin@smtp.test')));
        assert.ok(!critRecipients.some((r) => r.includes('planner-b@smtp.test')));
        assert.ok(!critRecipients.some((r) => r.includes('inactive@smtp.test')));

        fake.clear();
        const critSecond = await sendCriticalAlertEmailsForNewAlerts();
        assert.equal(critSecond.sent, 0);

        fake.clear();
        const digestResult = await executeScheduledJob('alert-digest', new Date('2026-06-15T02:30:00Z'));
        assert.equal(digestResult.delivery, 'smtp');
        const plannerAMail = fake.messages.find((m) => m.to.some((t) => t.includes('planner-a@smtp.test')));
        const plannerBMail = fake.messages.find((m) => m.to.some((t) => t.includes('planner-b@smtp.test')));
        assert.ok(plannerAMail && plannerAMail.body.includes('ORD-2026-9001') && !plannerAMail.body.includes('ORD-2026-9002'));
        assert.ok(plannerBMail && plannerBMail.body.includes('ORD-2026-9002') && !plannerBMail.body.includes('ORD-2026-9001'));

        // 5. Audit logs never contain MAIL_APP_PASSWORD or raw invite token
        const auditCheck = await query<{ cnt: string }>(
          `SELECT COUNT(*)::text AS cnt FROM audit_logs
            WHERE after_json::text LIKE '%CiFakeAppPassword#42%'
               OR after_json::text LIKE '%WrongAppPassword!77%'
               OR after_json::text LIKE $1`,
          [`%${inviteToken}%`],
        );
        assert.equal(Number(auditCheck.rows[0].cnt), 0);
      } finally {
        await srv.close();
      }
    }, { cleanBefore: true });
  } finally {
    restore();
    await fake.close();
  }
});
