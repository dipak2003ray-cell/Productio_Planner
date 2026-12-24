import { query } from '../db/pool.js';
import { ALERT_NOTIFIED_ROLES } from '../../shared/stage5.js';
import { explainSmtpError, readSmtpConfig, redactSmtpSecrets, sendSmtpMessage, type SmtpStatus } from './smtp.js';

export function getSmtpStatus(): SmtpStatus {
  return readSmtpConfig().status;
}

export function isSmtpConfigured(): boolean {
  return readSmtpConfig().config !== null;
}

export function resolveAppBaseUrl(requestOrigin?: string | null): string {
  const configured = (process.env.APP_URL || '').trim().replace(/\/+$/, '');
  if (configured && /^https?:\/\/[^/\s]+/i.test(configured)) {
    return configured;
  }
  if (requestOrigin && /^https?:\/\/[^/\s]+/i.test(requestOrigin.trim())) {
    return requestOrigin.trim().replace(/\/+$/, '');
  }
  return `http://localhost:${Number(process.env.PORT) || 3000}`;
}

function buildAlertPath(alert: {
  alert_type: string;
  order_no?: string | null;
  machine_code?: string | null;
  item_id?: string | null;
}): string {
  if (alert.order_no) return `/orders/${encodeURIComponent(alert.order_no)}`;
  if (alert.machine_code) return `/machines/${encodeURIComponent(alert.machine_code)}`;
  if (alert.item_id) return '/materials';
  if (['A16', 'A17', 'A18', 'A19'].includes(alert.alert_type)) return '/constraint';
  return '/';
}

function isUserScopedForEntity(
  user: { role: string; division_scope: string[] | null; id: string },
  alert: { alert_type: string; division_id: string | null; created_by: string | null },
): boolean {
  if (user.role === 'Admin') {
    return alert.alert_type === 'A14' || ALERT_NOTIFIED_ROLES[alert.alert_type]?.length !== 0;
  }
  if (alert.alert_type === 'A13') {
    return Boolean(alert.created_by && alert.created_by === user.id);
  }
  const roles = ALERT_NOTIFIED_ROLES[alert.alert_type];
  if (!roles || !roles.includes(user.role)) return false;

  // Division scope filter (empty scope = all divisions)
  const scope = Array.isArray(user.division_scope) ? user.division_scope.filter(Boolean) : [];
  if (scope.length > 0 && alert.division_id && !scope.includes(alert.division_id)) {
    return false;
  }
  return true;
}

async function isAlertEmailEnabled(): Promise<boolean> {
  const res = await query<{ value: unknown }>(
    `SELECT value FROM settings WHERE key = 'alert_email_enabled' AND is_active = true LIMIT 1`,
  );
  if (!res.rows[0]) return false;
  const v = res.rows[0].value;
  return v === true || v === 'true';
}

export async function sendEmailSafe(params: {
  to: string;
  subject: string;
  text: string;
}): Promise<{ sent: boolean; skipped?: string; error?: string }> {
  const { config, status } = readSmtpConfig();
  if (!config) {
    return { sent: false, skipped: status.message };
  }
  try {
    await sendSmtpMessage(config, params);
    return { sent: true };
  } catch (err) {
    const safeMsg = explainSmtpError(err, config);
    console.error(JSON.stringify({ level: 'error', msg: 'SMTP send failed', detail: safeMsg }));
    return { sent: false, error: safeMsg };
  }
}

export async function sendTestEmailToAdmin(params: {
  to: string;
  name: string;
  requestOrigin?: string | null;
}): Promise<{ ok: boolean; to: string; message: string }> {
  const { config, status } = readSmtpConfig();
  if (!config) {
    return {
      ok: false,
      to: params.to,
      message: status.message,
    };
  }
  const baseUrl = resolveAppBaseUrl(params.requestOrigin);
  const istNow = new Date(Date.now() + 330 * 60_000).toISOString().replace('T', ' ').slice(0, 19) + ' IST';
  try {
    await sendSmtpMessage(config, {
      to: params.to,
      subject: '[Planner] Test email',
      text: [
        `Hello ${params.name},`,
        '',
        'This is a test email from Production Planner.',
        `Sender: ${config.from}`,
        `Server: ${config.host}:${config.port}${config.port === 465 ? ' (TLS)' : config.requireStartTls ? ' (STARTTLS)' : ''}`,
        `Sent at: ${istNow}`,
        '',
        `Open Production Planner: ${baseUrl}/settings`,
      ].join('\n'),
    });
    return {
      ok: true,
      to: params.to,
      message: `Test email sent to ${params.to}.`,
    };
  } catch (err) {
    const reason = explainSmtpError(err, config);
    console.error(JSON.stringify({ level: 'error', msg: 'Admin test email failed', detail: reason }));
    return {
      ok: false,
      to: params.to,
      message: reason,
    };
  }
}

export async function sendUserInvitationEmail(params: {
  to: string;
  name: string;
  token: string;
  expiresDays: number;
  requestOrigin?: string | null;
}): Promise<{ sent: boolean; notice: string }> {
  const link = `${resolveAppBaseUrl(params.requestOrigin)}/set-password?token=${encodeURIComponent(params.token)}`;
  const subject = '[Planner] Invitation: set your password';
  const text = [
    `Hello ${params.name},`,
    '',
    'You have been invited to Production Planner.',
    `Use the link below to set your password (valid for ${params.expiresDays} days):`,
    '',
    link,
    '',
    'If you did not expect this invitation, you can ignore this email.',
  ].join('\n');

  const res = await sendEmailSafe({ to: params.to, subject, text });
  if (res.sent) {
    return { sent: true, notice: `Invitation email sent to ${params.to}.` };
  }
  return {
    sent: false,
    notice: res.skipped
      ? `User saved, but invitation email was not sent: ${res.skipped}`
      : `User saved, but invitation email failed to send (${res.error || 'SMTP error'}).`,
  };
}

export async function sendPasswordResetEmail(params: {
  to: string;
  name: string;
  token: string;
  expiresDays: number;
  requestOrigin?: string | null;
}): Promise<{ sent: boolean; notice: string }> {
  const link = `${resolveAppBaseUrl(params.requestOrigin)}/set-password?token=${encodeURIComponent(params.token)}`;
  const subject = '[Planner] Reset your password';
  const text = [
    `Hello ${params.name},`,
    '',
    'A password reset was requested for your Production Planner account.',
    `Use the link below to choose a new password (valid for ${params.expiresDays} days):`,
    '',
    link,
    '',
    'If you did not request this reset, please contact your administrator.',
  ].join('\n');

  const res = await sendEmailSafe({ to: params.to, subject, text });
  if (res.sent) {
    return { sent: true, notice: `Password reset email sent to ${params.to}.` };
  }
  return {
    sent: false,
    notice: res.skipped
      ? `Reset link created, but email was not sent: ${res.skipped}`
      : `Reset link created, but email failed to send (${res.error || 'SMTP error'}).`,
  };
}

interface AlertRowForEmail {
  id: string;
  alert_type: string;
  severity: string;
  message: string;
  order_no: string | null;
  machine_code: string | null;
  item_id: string | null;
  division_id: string | null;
  created_by: string | null;
  raised_at: Date;
}

interface UserRowForEmail {
  id: string;
  name: string;
  email: string;
  role: string;
  division_scope: string[];
}

/**
 * Section 18.3: When alert_email_enabled is true, email each open Critical alert ONCE
 * when first raised to active users whose role is in Notified roles and whose division_scope
 * includes the entity.
 */
export async function sendCriticalAlertEmailsForNewAlerts(): Promise<{
  sent: number;
  alerts_processed: number;
  failed: number;
  skipped?: string;
}> {
  const enabled = await isAlertEmailEnabled();
  if (!enabled) return { sent: 0, alerts_processed: 0, failed: 0, skipped: 'alert_email_disabled' };

  const { config } = readSmtpConfig();
  if (!config) return { sent: 0, alerts_processed: 0, failed: 0, skipped: 'smtp_not_configured' };

  const alertsRes = await query<AlertRowForEmail>(
    `SELECT a.id, a.alert_type, a.severity, a.message,
            o.order_no, m.code AS machine_code, a.item_id,
            COALESCE(o.division_id, mg.division_id, i.division_id) AS division_id,
            a.created_by, a.raised_at
       FROM alerts a
       LEFT JOIN orders o ON o.id = a.order_id
       LEFT JOIN machines m ON m.id = a.machine_id
       LEFT JOIN machine_groups mg ON mg.id = m.machine_group_id
       LEFT JOIN items i ON i.id = a.item_id
      WHERE a.is_active = true
        AND a.resolved_at IS NULL
        AND a.severity = 'Critical'
        AND a.critical_email_sent_at IS NULL
      ORDER BY a.raised_at ASC
      LIMIT 100`,
  );

  if (alertsRes.rows.length === 0) {
    return { sent: 0, alerts_processed: 0, failed: 0 };
  }

  const usersRes = await query<UserRowForEmail>(
    `SELECT id, name, email, role, division_scope
       FROM users
      WHERE is_active = true AND status = 'Active' AND email IS NOT NULL AND email <> ''`,
  );

  const baseUrl = resolveAppBaseUrl();
  let sent = 0;
  let failed = 0;
  let alertsProcessed = 0;

  for (const alert of alertsRes.rows) {
    const recipients = usersRes.rows.filter((u) => isUserScopedForEntity(u, alert));
    const link = `${baseUrl}${buildAlertPath(alert)}`;
    const subject = `[Planner] ${alert.severity}: ${alert.message}`;
    let alertFailed = false;

    for (const user of recipients) {
      const text = [
        `Hello ${user.name},`,
        '',
        `A Critical alert was raised:`,
        alert.message,
        '',
        `Open in Production Planner: ${link}`,
      ].join('\n');
      const res = await sendEmailSafe({ to: user.email, subject, text });
      if (res.sent) {
        sent += 1;
      } else {
        failed += 1;
        alertFailed = true;
      }
    }

    // Mark sent only when all recipients succeeded (or there were no eligible recipients)
    if (!alertFailed) {
      await query(
        `UPDATE alerts SET critical_email_sent_at = now(), updated_at = now() WHERE id = $1 AND critical_email_sent_at IS NULL`,
        [alert.id],
      );
      alertsProcessed += 1;
    }
  }

  return { sent, alerts_processed: alertsProcessed, failed };
}

/**
 * Section 18.3: Daily 08:00 IST warnings digest.
 * Emails each active user only the open Warning alerts matching their role and division scope.
 */
export async function sendWarningsDigestEmails(now: Date = new Date()): Promise<{
  sent: number;
  recipients: number;
  total_warnings: number;
  failed: number;
  skipped?: string;
}> {
  const alertsRes = await query<AlertRowForEmail>(
    `SELECT a.id, a.alert_type, a.severity, a.message,
            o.order_no, m.code AS machine_code, a.item_id,
            COALESCE(o.division_id, mg.division_id, i.division_id) AS division_id,
            a.created_by, a.raised_at
       FROM alerts a
       LEFT JOIN orders o ON o.id = a.order_id
       LEFT JOIN machines m ON m.id = a.machine_id
       LEFT JOIN machine_groups mg ON mg.id = m.machine_group_id
       LEFT JOIN items i ON i.id = a.item_id
      WHERE a.is_active = true
        AND a.resolved_at IS NULL
        AND a.severity = 'Warning'
      ORDER BY a.raised_at DESC
      LIMIT 500`,
  );

  const totalWarnings = alertsRes.rows.length;
  const { config } = readSmtpConfig();
  if (!config) {
    return { sent: 0, recipients: 0, total_warnings: totalWarnings, failed: 0, skipped: 'smtp_not_configured' };
  }

  const enabled = await isAlertEmailEnabled();
  if (!enabled) {
    return { sent: 0, recipients: 0, total_warnings: totalWarnings, failed: 0, skipped: 'alert_email_disabled' };
  }

  if (totalWarnings === 0) {
    return { sent: 0, recipients: 0, total_warnings: 0, failed: 0 };
  }

  const usersRes = await query<UserRowForEmail>(
    `SELECT id, name, email, role, division_scope
       FROM users
      WHERE is_active = true AND status = 'Active' AND email IS NOT NULL AND email <> ''`,
  );

  const baseUrl = resolveAppBaseUrl();
  const dateLabel = new Date(now.getTime() + 330 * 60_000).toISOString().slice(0, 10);
  let sent = 0;
  let recipients = 0;
  let failed = 0;

  for (const user of usersRes.rows) {
    const userWarnings = alertsRes.rows.filter((a) => isUserScopedForEntity(user, a));
    if (userWarnings.length === 0) continue;
    recipients += 1;

    const lines = userWarnings.map((a) => {
      const link = `${baseUrl}${buildAlertPath(a)}`;
      return `- [${a.alert_type}] ${a.message}\n  ${link}`;
    });
    const subject = `[Planner] Warning: ${userWarnings.length} open warning(s) digest (${dateLabel})`;
    const text = [
      `Hello ${user.name},`,
      '',
      `Here are your open Production Planner warnings as of ${dateLabel} 08:00 IST:`,
      '',
      ...lines,
      '',
      `Open Production Planner: ${baseUrl}/`,
    ].join('\n');

    const res = await sendEmailSafe({ to: user.email, subject, text });
    if (res.sent) sent += 1;
    else failed += 1;
  }

  return { sent, recipients, total_warnings: totalWarnings, failed };
}
