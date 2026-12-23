const CSRF_COOKIE_NAME = 'wifi_admin_csrf';
let memoryCsrfToken: string | null = null;

export class ApiError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
  }
}

export function setCsrfToken(token: string | null | undefined) {
  memoryCsrfToken = token || null;
}

export function readCsrfCookie(): string | null {
  if (typeof document === 'undefined' || !document.cookie) {
    return memoryCsrfToken;
  }
  const parts = document.cookie.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === CSRF_COOKIE_NAME) {
      const raw = part.slice(idx + 1).trim();
      try {
        return decodeURIComponent(raw);
      } catch {
        return raw;
      }
    }
  }
  return memoryCsrfToken;
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  body?: unknown;
  skipUnauthorizedEvent?: boolean;
}

export async function apiRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method || 'GET';
  const headers: Record<string, string> = {
    Accept: 'application/json',
  };

  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  // Attach double-submit CSRF token on every state-changing request
  if (method !== 'GET') {
    const csrf = readCsrfCookie();
    if (csrf) {
      headers['X-CSRF-Token'] = csrf;
    }
  }

  let response: Response;
  try {
    response = await fetch(path, {
      method,
      headers,
      credentials: 'include',
      body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'NETWORK_ERROR', 'Unable to reach the server. Check your network connection.');
  }

  const parsed = await response.json().catch(() => ({}));

  if (response.status === 401 && !options.skipUnauthorizedEvent) {
    window.dispatchEvent(new CustomEvent('admin:unauthorized'));
  }

  if (!response.ok) {
    const detailsMsg = parsed?.error?.details?.[0]?.message;
    const msg = detailsMsg || parsed?.error?.message || `Request failed (${response.status})`;
    const code = parsed?.error?.code || 'REQUEST_FAILED';
    throw new ApiError(response.status, code, msg);
  }

  return parsed as T;
}
