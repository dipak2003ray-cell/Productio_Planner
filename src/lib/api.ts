const CSRF_COOKIE_NAME = 'pp_csrf';
const CSRF_HEADER_NAME = 'X-CSRF-Token';

let onUnauthorizedHandler: (() => void) | null = null;

export function setUnauthorizedHandler(fn: () => void): void {
  onUnauthorizedHandler = fn;
}

function readCookie(name: string): string {
  if (typeof document === 'undefined' || !document.cookie) return '';
  const prefix = `${name}=`;
  for (const part of document.cookie.split(';')) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      const raw = trimmed.slice(prefix.length);
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return '';
}

export class ApiError extends Error {
  status: number;
  code: string;
  details?: unknown;
  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function apiFetch<T = unknown>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const headers = new Headers(options.headers || {});
  const method = (options.method || 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS') {
    const csrf = readCookie(CSRF_COOKIE_NAME);
    if (csrf) {
      headers.set(CSRF_HEADER_NAME, csrf);
    }
  }
  if (options.body && !(options.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const res = await fetch(path, { ...options, headers, credentials: 'include' });
  if (res.status === 204 || res.status === 205) return undefined as T;

  const contentType = res.headers.get('content-type') || '';
  if (!res.ok) {
    let code = 'request_failed';
    let message = `Request failed (${res.status}).`;
    let details: unknown;
    if (contentType.includes('application/json')) {
      try {
        const body = await res.json();
        code = body?.error?.code || code;
        message = body?.error?.message || message;
        details = body?.error?.details;
        if (!body?.error && Array.isArray(body?.errors)) {
          return body as T;
        }
      } catch {
        // ignore parse error
      }
    }
    if (
      res.status === 401 &&
      path !== '/api/auth/login' &&
      path !== '/api/auth/me' &&
      onUnauthorizedHandler
    ) {
      onUnauthorizedHandler();
    }
    throw new ApiError(res.status, code, message, details);
  }

  if (contentType.includes('application/json')) {
    return (await res.json()) as T;
  }
  const rawText = await res.text();
  if (!rawText) return undefined as T;
  try {
    return JSON.parse(rawText) as T;
  } catch {
    throw new ApiError(res.status, 'invalid_response', 'Unexpected non-JSON response from server.');
  }
}

export async function listSavedViews<T>(kind: 'schedule' | 'planning_filter'): Promise<T[]> {
  const res = await apiFetch<{ items: T[] }>(`/api/saved-views?kind=${encodeURIComponent(kind)}`);
  return res.items || [];
}

export async function deleteSavedViewAndRefresh<T>(
  id: string,
  kind: 'schedule' | 'planning_filter',
): Promise<T[]> {
  await apiFetch<void>(`/api/saved-views/${encodeURIComponent(id)}`, { method: 'DELETE' });
  return listSavedViews<T>(kind);
}

export async function downloadWithAuth(path: string, filename: string): Promise<void> {
  const res = await fetch(path, { credentials: 'include' });
  if (!res.ok) throw new ApiError(res.status, 'download_failed', 'Failed to download file.');
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function exportRowsToCsv(filename: string, headers: string[], rows: (string | number | boolean | null | undefined)[][]): void {
  const esc = (v: unknown) => {
    const s = v === null || v === undefined ? '' : String(v);
    return `"${s.replace(/"/g, '""')}"`;
  };
  const csv = [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

export function formatPaiseToInr(paise: number | string | null | undefined): string {
  const n = Number(paise || 0) / 100;
  return new Intl.NumberFormat('en-IN', { style: 'currency', currency: 'INR', maximumFractionDigits: 2 }).format(n);
}

export function formatIstDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return new Intl.DateTimeFormat('en-IN', {
    timeZone: 'Asia/Kolkata',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d);
}
