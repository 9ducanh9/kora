import crypto from 'node:crypto';
import { AuthResult, AuthService } from '../generationContracts';

export const KORA_SESSION_COOKIE_NAME = 'kora_sb_access_token';
const AUTH_REQUEST_TIMEOUT_MS = 5_000;

export interface SupabaseAuthConfig {
  supabaseUrl: string;
  supabaseAnonKey: string;
  fetcher?: typeof fetch;
}

export function extractCookieValue(cookieHeader: string | null, name: string): string | null {
  if (!cookieHeader) return null;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) {
      const value = part.slice(idx + 1).trim();
      if (!value) return null;
      try {
        return decodeURIComponent(value);
      } catch {
        return null;
      }
    }
  }
  return null;
}

export function buildSessionCookieHeader(
  accessToken: string,
  options: { secure: boolean; maxAgeSeconds?: number }
): string {
  const maxAge = Math.max(60, Math.floor(options.maxAgeSeconds ?? 3600));
  const flags = [
    `${KORA_SESSION_COOKIE_NAME}=${encodeURIComponent(accessToken)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAge}`
  ];
  if (options.secure) flags.push('Secure');
  return flags.join('; ');
}

export function buildClearSessionCookieHeader(options: { secure: boolean }): string {
  const flags = [
    `${KORA_SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (options.secure) flags.push('Secure');
  return flags.join('; ');
}

/**
 * Verifies Supabase Auth sessions server-side using the HttpOnly session cookie.
 * Never trusts client-supplied user IDs or plans and never exposes tokens back to the browser.
 */
export class SupabaseAuthAdapter implements AuthService {
  readonly name = 'supabase-auth';
  private readonly baseUrl: string;
  private readonly anonKey: string;
  private readonly fetcher: typeof fetch;

  constructor(config: SupabaseAuthConfig) {
    this.baseUrl = config.supabaseUrl.replace(/\/+$/, '');
    this.anonKey = config.supabaseAnonKey;
    this.fetcher = config.fetcher ?? globalThis.fetch;
  }

  async authenticate(request: Request): Promise<AuthResult> {
    const token = extractCookieValue(request.headers.get('cookie'), KORA_SESSION_COOKIE_NAME);
    if (!token) {
      return { authenticated: false, reason: 'missing' };
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUTH_REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetcher(`${this.baseUrl}/auth/v1/user`, {
        method: 'GET',
        headers: {
          apikey: this.anonKey,
          Authorization: `Bearer ${token}`
        },
        signal: controller.signal
      });

      if (response.status === 401 || response.status === 403) {
        return { authenticated: false, reason: 'expired' };
      }
      if (!response.ok) {
        return { authenticated: false, reason: 'invalid' };
      }

      const data = (await response.json()) as { id?: unknown };
      if (typeof data?.id !== 'string' || data.id.length === 0) {
        return { authenticated: false, reason: 'invalid' };
      }

      const sessionHash = crypto.createHash('sha256').update(token).digest('hex').slice(0, 16);
      return {
        authenticated: true,
        user: {
          accountId: data.id,
          sessionId: `sb_${sessionHash}`
        }
      };
    } catch {
      return { authenticated: false, reason: 'invalid' };
    } finally {
      clearTimeout(timer);
    }
  }

  async signInWithPassword(email: string, password: string): Promise<
    | { ok: true; accessToken: string; expiresInSeconds: number; accountId: string }
    | { ok: false; status: number; code: string; message: string }
  > {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUTH_REQUEST_TIMEOUT_MS);
    try {
      const response = await this.fetcher(`${this.baseUrl}/auth/v1/token?grant_type=password`, {
        method: 'POST',
        headers: {
          apikey: this.anonKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ email, password }),
        signal: controller.signal
      });

      if (!response.ok) {
        return {
          ok: false,
          status: response.status === 400 || response.status === 401 ? 401 : 502,
          code: 'INVALID_CREDENTIALS',
          message: 'Email or password is invalid.'
        };
      }

      const data = (await response.json()) as {
        access_token?: unknown;
        expires_in?: unknown;
        user?: { id?: unknown };
      };
      if (typeof data.access_token !== 'string' || typeof data.user?.id !== 'string') {
        return {
          ok: false,
          status: 502,
          code: 'AUTH_PROVIDER_ERROR',
          message: 'Authentication service returned an unexpected response.'
        };
      }

      return {
        ok: true,
        accessToken: data.access_token,
        expiresInSeconds: typeof data.expires_in === 'number' ? data.expires_in : 3600,
        accountId: data.user.id
      };
    } catch {
      return {
        ok: false,
        status: 502,
        code: 'AUTH_PROVIDER_UNAVAILABLE',
        message: 'Could not reach authentication service.'
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async signOut(request: Request): Promise<void> {
    const token = extractCookieValue(request.headers.get('cookie'), KORA_SESSION_COOKIE_NAME);
    if (!token) return;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AUTH_REQUEST_TIMEOUT_MS);
    try {
      await this.fetcher(`${this.baseUrl}/auth/v1/logout`, {
        method: 'POST',
        headers: {
          apikey: this.anonKey,
          Authorization: `Bearer ${token}`
        },
        signal: controller.signal
      });
    } catch {
      // Best-effort upstream revoke; caller still clears the local HttpOnly cookie.
    } finally {
      clearTimeout(timer);
    }
  }
}
