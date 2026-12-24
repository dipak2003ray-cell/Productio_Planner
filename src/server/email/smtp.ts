import net from 'node:net';
import tls from 'node:tls';

export const DEFAULT_GMAIL_HOST = 'smtp.gmail.com';
export const DEFAULT_GMAIL_PORT = 587;
export const DEFAULT_SENDER_NAME = 'Production Planner';

export interface SmtpConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
  mode: 'gmail' | 'custom';
  requireStartTls: boolean;
}

export interface SmtpStatus {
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

export interface SmtpMessage {
  to: string;
  subject: string;
  text: string;
  from?: string;
}

export interface SmtpSendResult {
  accepted: boolean;
  responseCode: number;
}

export const IN_APP_ONLY_ALERTS_WHEN_EMAIL_OFF = [
  'Critical alerts normally emailed immediately: predicted late order (A01), material shortage within 24 hours (A03), active machine downtime (A05), ERP sync failure (A14), machine breakdown on the floor (A15), idle constraint machine (A16), and batch in Red buffer zone (A17).',
  'Daily 08:00 IST Warnings digest: at-risk order (A02), material shortage >24h (A03), understaffed operation (A04), late start (A06), running over plan (A07), waiting for despatch >2 days (A10), idle issued material (A11), low cover (A12), rejected import rows (A13), floor problem warning (A15), overloaded constraint (A18), missing shift output (A20), and pending BOM/route (A23).',
  'Account emails: new-user 3-day invitation links and password reset links are not emailed (Admin must set passwords manually in Users and Roles).',
];

function sanitizeHeaderValue(value: string, field: string): string {
  if (/[\r\n]/.test(value)) {
    throw new Error(`Invalid SMTP header value for ${field}.`);
  }
  return value.trim();
}

function extractAngleEmail(address: string): string {
  const match = /<([^<>]+)>/.exec(address);
  return (match ? match[1] : address).trim();
}

/**
 * Normalizes a 16-character Google App Password pasted as "xxxx xxxx xxxx xxxx"
 * without altering arbitrary custom passwords.
 */
function normalizeMailAppPassword(raw: string): string {
  const trimmed = raw.trim();
  if (/^[a-z]{4}(?: [a-z]{4}){3}$/i.test(trimmed)) {
    return trimmed.replace(/ /g, '');
  }
  return trimmed;
}

export function redactSmtpSecrets(input: string): string {
  let out = String(input || '');
  const candidates = [
    process.env.MAIL_APP_PASSWORD || '',
    (process.env.MAIL_APP_PASSWORD || '').trim(),
    normalizeMailAppPassword(process.env.MAIL_APP_PASSWORD || ''),
    process.env.SMTP_PASSWORD || '',
    (process.env.SMTP_PASSWORD || '').trim(),
  ];
  for (const secret of candidates) {
    if (secret && secret.length >= 4) {
      out = out.split(secret).join('[redacted]');
    }
  }
  return out;
}

export function readSmtpConfig(): { config: SmtpConfig | null; status: SmtpStatus } {
  const mailAddress = (process.env.MAIL_ADDRESS || '').trim();
  const mailAppPasswordRaw = process.env.MAIL_APP_PASSWORD || '';
  const mailAppPassword = normalizeMailAppPassword(mailAppPasswordRaw);

  const smtpHost = (process.env.SMTP_HOST || '').trim();
  const smtpPortRaw = (process.env.SMTP_PORT || '').trim();
  const smtpUser = (process.env.SMTP_USER || '').trim();
  const smtpPassword = (process.env.SMTP_PASSWORD || '').trim();
  const smtpFrom = (process.env.SMTP_FROM || '').trim();

  const hasCustomOverride = Boolean(smtpHost || smtpPortRaw || smtpUser || smtpPassword || smtpFrom);
  const usingOnlyCustom = Boolean(smtpHost && !mailAddress && !mailAppPassword);

  const host = smtpHost || (mailAddress || mailAppPassword ? DEFAULT_GMAIL_HOST : '');
  const portRaw = smtpPortRaw || (host ? String(DEFAULT_GMAIL_PORT) : '');
  const user = smtpUser || mailAddress;
  const password = smtpPassword || mailAppPassword;
  const from =
    smtpFrom ||
    (mailAddress
      ? `${DEFAULT_SENDER_NAME} <${mailAddress}>`
      : '');

  const missing: string[] = [];

  if (!smtpHost && !mailAddress) {
    missing.push('MAIL_ADDRESS');
  } else if (smtpHost && !from) {
    missing.push('SMTP_FROM (or MAIL_ADDRESS)');
  }

  if (!smtpPassword && !mailAppPassword) {
    if (!usingOnlyCustom) {
      missing.push('MAIL_APP_PASSWORD');
    } else if (smtpUser) {
      missing.push('SMTP_PASSWORD');
    }
  }

  if (password && !user) {
    missing.push(smtpPassword ? 'SMTP_USER (or MAIL_ADDRESS)' : 'MAIL_ADDRESS');
  }

  const port = portRaw ? Number(portRaw) : NaN;
  if (portRaw && (!Number.isInteger(port) || port < 1 || port > 65535)) {
    missing.push('SMTP_PORT (must be 1-65535)');
  }

  const mode: 'gmail' | 'custom' | 'unconfigured' =
    missing.length > 0
      ? 'unconfigured'
      : hasCustomOverride && (smtpHost && smtpHost !== DEFAULT_GMAIL_HOST || smtpUser || smtpPassword || smtpFrom)
        ? 'custom'
        : 'gmail';

  const starttls = Boolean(host && port !== 465);

  if (missing.length > 0 || !host || !from || !Number.isInteger(port)) {
    return {
      config: null,
      status: {
        configured: false,
        mode: 'unconfigured',
        missing,
        host: host || null,
        port: Number.isInteger(port) ? port : null,
        from: from || null,
        has_auth: Boolean(user && password),
        starttls: false,
        message: `Email is off. Set ${missing.join(' and ')} in Secrets to enable email notifications.`,
        in_app_only_summary: 'Email is off. Alerts still appear in the Alerts bell inside the app, but no emails are sent.',
        in_app_only_alerts: IN_APP_ONLY_ALERTS_WHEN_EMAIL_OFF,
      },
    };
  }

  const isLocalHost = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  const requireStartTls =
    port !== 465 &&
    (host.toLowerCase() === DEFAULT_GMAIL_HOST || (port === DEFAULT_GMAIL_PORT && !isLocalHost));

  return {
    config: {
      host,
      port,
      user,
      password,
      from,
      mode: mode === 'custom' ? 'custom' : 'gmail',
      requireStartTls,
    },
    status: {
      configured: true,
      mode: mode === 'custom' ? 'custom' : 'gmail',
      missing: [],
      host,
      port,
      from,
      has_auth: Boolean(user && password),
      starttls,
      message:
        mode === 'custom'
          ? `Email enabled via custom SMTP (${host}:${port}, sender ${from}).`
          : `Email enabled via Gmail (${host}:${port} STARTTLS, sender ${from}).`,
      in_app_only_summary: '',
      in_app_only_alerts: [],
    },
  };
}

/**
 * Translates raw SMTP/TLS/socket failures into clear plain-English explanations
 * for Admins without ever exposing passwords.
 */
export function explainSmtpError(err: unknown, config?: Pick<SmtpConfig, 'host' | 'port' | 'mode'> | null): string {
  const raw = redactSmtpSecrets(err instanceof Error ? err.message : String(err));
  const lower = raw.toLowerCase();
  const target = config ? `${config.host}:${config.port}` : 'the mail server';

  if (
    lower.includes('application-specific password') ||
    lower.includes('5.7.9') ||
    lower.includes('invalidsecondfactor') ||
    lower.includes('webloginrequired') ||
    lower.includes('2-step')
  ) {
    return 'Google requires 2-Step Verification and an App Password. Turn on 2-Step Verification in your Google Account, generate a 16-character App Password, and save it in MAIL_APP_PASSWORD.';
  }

  if (
    lower.includes('535') ||
    lower.includes('5.7.8') ||
    lower.includes('badcredentials') ||
    lower.includes('username and password not accepted') ||
    lower.includes('authentication failed') ||
    lower.includes('credentials invalid')
  ) {
    return config?.mode === 'gmail' || config?.host === DEFAULT_GMAIL_HOST
      ? 'Wrong Gmail address or App Password (server rejected login with 535). Check MAIL_ADDRESS and MAIL_APP_PASSWORD in Secrets.'
      : 'Wrong SMTP username or password (server rejected login with 535). Check MAIL_APP_PASSWORD or SMTP_USER / SMTP_PASSWORD.';
  }

  if (lower.includes('starttls') || lower.includes('530 5.7.0') || lower.includes('must issue a starttls')) {
    return `Mail server at ${target} requires STARTTLS encryption on port 587 or rejected the encrypted upgrade.`;
  }

  if (lower.includes('econnrefused')) {
    return `Could not connect to ${target} (connection refused). Verify SMTP_HOST and SMTP_PORT.`;
  }

  if (lower.includes('enotfound') || lower.includes('eai_again')) {
    return `Could not find mail server "${config?.host || 'host'}" (DNS lookup failed).`;
  }

  if (lower.includes('timed out') || lower.includes('etimedout')) {
    return `Connection to ${target} timed out. Check outbound network/firewall access to port ${config?.port || 587}.`;
  }

  if (
    lower.includes('cert') ||
    lower.includes('certificate') ||
    lower.includes('wrong version number') ||
    lower.includes('tls')
  ) {
    return `Secure TLS connection to ${target} failed (${raw}). Check that the port matches STARTTLS (587) or SSL (465).`;
  }

  if (lower.includes('550') || lower.includes('553') || lower.includes('554') || lower.includes('421')) {
    return `Mail server rejected the message (${raw}).`;
  }

  return `Could not send email: ${raw}`;
}

interface SmtpResponse {
  code: number;
  lines: string[];
}

class SmtpLineReader {
  private buffer = '';
  private queue: string[] = [];
  private waiters: Array<{ resolve: (line: string) => void; reject: (err: Error) => void }> = [];
  private closedError: Error | null = null;
  private socket: net.Socket | tls.TLSSocket;

  constructor(socket: net.Socket | tls.TLSSocket) {
    this.socket = socket;
    this.attach(socket);
  }

  attach(socket: net.Socket | tls.TLSSocket): void {
    this.socket = socket;
    this.buffer = '';
    this.closedError = null;
    socket.on('data', (chunk) => {
      this.buffer += chunk.toString('utf8');
      let idx: number;
      while ((idx = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, idx).replace(/\r$/, '');
        this.buffer = this.buffer.slice(idx + 1);
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(line);
        else this.queue.push(line);
      }
    });
    socket.on('error', (err) => {
      this.failAll(new Error(redactSmtpSecrets(err.message)));
    });
    socket.on('close', () => {
      this.failAll(new Error('SMTP connection closed unexpectedly.'));
    });
  }

  private failAll(err: Error): void {
    this.closedError = err;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      waiter.reject(err);
    }
  }

  private nextLine(): Promise<string> {
    if (this.queue.length > 0) return Promise.resolve(this.queue.shift()!);
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  async readResponse(): Promise<SmtpResponse> {
    const lines: string[] = [];
    let code = 0;
    while (true) {
      const line = await this.nextLine();
      lines.push(line);
      const match = /^(\d{3})([ -])/.exec(line);
      if (!match) {
        throw new Error('Malformed SMTP server response.');
      }
      code = Number(match[1]);
      if (match[2] === ' ') break;
    }
    return { code, lines };
  }
}

function sendLine(socket: net.Socket | tls.TLSSocket, line: string): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.write(`${line}\r\n`, 'utf8', (err) => {
      if (err) reject(new Error(redactSmtpSecrets(err.message)));
      else resolve();
    });
  });
}

function dotStuffBody(text: string): string {
  return text
    .replace(/\r?\n/g, '\r\n')
    .split('\r\n')
    .map((line) => (line.startsWith('.') ? `.${line}` : line))
    .join('\r\n');
}

function encodeHeaderUtf8(value: string): string {
  if (/^[\x20-\x7e]*$/.test(value)) return value;
  const b64 = Buffer.from(value, 'utf8').toString('base64');
  return `=?UTF-8?B?${b64}?=`;
}

function connectSocket(host: string, port: number, implicitTls: boolean, timeoutMs: number): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error) => {
      reject(new Error(redactSmtpSecrets(err.message)));
    };
    const sock = implicitTls
      ? tls.connect({ host, port, servername: host, rejectUnauthorized: true }, () => {
          sock.off('error', onError);
          resolve(sock);
        })
      : net.connect({ host, port }, () => {
          sock.off('error', onError);
          resolve(sock);
        });
    sock.setTimeout(timeoutMs, () => {
      sock.destroy(new Error(`SMTP connection timed out after ${timeoutMs}ms.`));
    });
    sock.once('error', onError);
  });
}

function upgradeToStartTls(socket: net.Socket, host: string, timeoutMs: number): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    const tlsSock = tls.connect({ socket, servername: host, rejectUnauthorized: true }, () => {
      resolve(tlsSock);
    });
    tlsSock.setTimeout(timeoutMs, () => {
      tlsSock.destroy(new Error(`SMTP STARTTLS timed out after ${timeoutMs}ms.`));
    });
    tlsSock.once('error', (err) => {
      reject(new Error(redactSmtpSecrets(err.message)));
    });
  });
}

/**
 * Minimal zero-dependency RFC 5321 SMTP client supporting:
 * - Gmail defaults (smtp.gmail.com, port 587, STARTTLS) with MAIL_ADDRESS & MAIL_APP_PASSWORD
 * - Optional SMTP_* overrides (plain local relay in CI/tests, STARTTLS, implicit TLS on 465)
 * - AUTH PLAIN / AUTH LOGIN
 * Never logs or leaks credentials.
 */
export async function sendSmtpMessage(
  config: SmtpConfig,
  message: SmtpMessage,
  options?: { timeoutMs?: number },
): Promise<SmtpSendResult> {
  const timeoutMs = options?.timeoutMs ?? 10_000;
  const fromHeader = sanitizeHeaderValue(message.from || config.from, 'From');
  const toHeader = sanitizeHeaderValue(message.to, 'To');
  const subjectHeader = sanitizeHeaderValue(message.subject, 'Subject');
  const mailFrom = extractAngleEmail(fromHeader);
  const rcptTo = extractAngleEmail(toHeader);

  if (!mailFrom || !mailFrom.includes('@') || !rcptTo || !rcptTo.includes('@')) {
    throw new Error('Invalid email address for SMTP delivery.');
  }

  const implicitTls = config.port === 465;
  let socket = await connectSocket(config.host, config.port, implicitTls, timeoutMs);
  const reader = new SmtpLineReader(socket);

  try {
    const greeting = await reader.readResponse();
    if (greeting.code !== 220) {
      throw new Error(`SMTP greeting failed (${greeting.lines.join(' ')}).`);
    }

    await sendLine(socket, 'EHLO production-planner.local');
    let ehlo = await reader.readResponse();
    if (ehlo.code !== 250) {
      await sendLine(socket, 'HELO production-planner.local');
      ehlo = await reader.readResponse();
      if (ehlo.code !== 250) {
        throw new Error(`SMTP HELO/EHLO rejected (${ehlo.lines.join(' ')}).`);
      }
    }

    const supportsStartTls = !implicitTls && ehlo.lines.some((l) => /STARTTLS/i.test(l));
    if (config.requireStartTls && !supportsStartTls) {
      throw new Error('SMTP server does not support STARTTLS encryption.');
    }
    if (supportsStartTls) {
      await sendLine(socket, 'STARTTLS');
      const stRes = await reader.readResponse();
      if (stRes.code !== 220) {
        throw new Error(`SMTP STARTTLS rejected (${stRes.lines.join(' ')}).`);
      }
      socket.removeAllListeners('data');
      socket.removeAllListeners('error');
      socket.removeAllListeners('close');
      const upgraded = await upgradeToStartTls(socket as net.Socket, config.host, timeoutMs);
      socket = upgraded;
      reader.attach(socket);
      await sendLine(socket, 'EHLO production-planner.local');
      ehlo = await reader.readResponse();
      if (ehlo.code !== 250) {
        throw new Error(`SMTP post-TLS EHLO rejected (${ehlo.lines.join(' ')}).`);
      }
    }

    if (config.user && config.password) {
      const authLines = ehlo.lines.filter((l) => /AUTH/i.test(l)).join(' ');
      if (/LOGIN/i.test(authLines) && !/PLAIN/i.test(authLines)) {
        await sendLine(socket, 'AUTH LOGIN');
        const uChallenge = await reader.readResponse();
        if (uChallenge.code !== 334) {
          throw new Error(`SMTP AUTH LOGIN failed (${uChallenge.lines.join(' ')}).`);
        }
        await sendLine(socket, Buffer.from(config.user, 'utf8').toString('base64'));
        const pChallenge = await reader.readResponse();
        if (pChallenge.code !== 334) {
          throw new Error(`SMTP AUTH LOGIN user rejected (${pChallenge.lines.join(' ')}).`);
        }
        await sendLine(socket, Buffer.from(config.password, 'utf8').toString('base64'));
        const authDone = await reader.readResponse();
        if (authDone.code !== 235) {
          throw new Error(`SMTP authentication failed (${authDone.lines.join(' ')}).`);
        }
      } else {
        const plain = Buffer.from(`\0${config.user}\0${config.password}`, 'utf8').toString('base64');
        await sendLine(socket, `AUTH PLAIN ${plain}`);
        const authDone = await reader.readResponse();
        if (authDone.code !== 235) {
          throw new Error(`SMTP authentication failed (${authDone.lines.join(' ')}).`);
        }
      }
    }

    await sendLine(socket, `MAIL FROM:<${mailFrom}>`);
    const mailRes = await reader.readResponse();
    if (mailRes.code < 200 || mailRes.code >= 300) {
      throw new Error(`SMTP MAIL FROM rejected (${mailRes.lines.join(' ')}).`);
    }

    await sendLine(socket, `RCPT TO:<${rcptTo}>`);
    const rcptRes = await reader.readResponse();
    if (rcptRes.code < 200 || rcptRes.code >= 300) {
      throw new Error(`SMTP RCPT TO rejected (${rcptRes.lines.join(' ')}).`);
    }

    await sendLine(socket, 'DATA');
    const dataReady = await reader.readResponse();
    if (dataReady.code !== 354) {
      throw new Error(`SMTP DATA rejected (${dataReady.lines.join(' ')}).`);
    }

    const msgId = `<${Date.now()}.${Math.random().toString(36).slice(2)}@production-planner.local>`;
    const payload = [
      `From: ${fromHeader}`,
      `To: ${toHeader}`,
      `Subject: ${encodeHeaderUtf8(subjectHeader)}`,
      `Date: ${new Date().toUTCString()}`,
      `Message-ID: ${msgId}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=UTF-8',
      'Content-Transfer-Encoding: 8bit',
      '',
      dotStuffBody(message.text),
      '.',
    ].join('\r\n');

    await sendLine(socket, payload);
    const done = await reader.readResponse();
    if (done.code < 200 || done.code >= 300) {
      throw new Error(`SMTP message rejected (${done.lines.join(' ')}).`);
    }

    await sendLine(socket, 'QUIT').catch(() => {});
    await reader.readResponse().catch(() => {});
    return { accepted: true, responseCode: done.code };
  } catch (err) {
    throw new Error(redactSmtpSecrets(err instanceof Error ? err.message : String(err)));
  } finally {
    socket.destroy();
  }
}
