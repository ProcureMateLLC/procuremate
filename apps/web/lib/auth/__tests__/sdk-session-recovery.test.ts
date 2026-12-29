import { createServerClient, type CookieOptions } from '@supabase/ssr';
import type { Session, User } from '@supabase/supabase-js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readVerifiedUser } from '../verified-user';
import { SessionUnavailableError } from '../session-unavailable';

const AUTH_URL = 'https://sdk-recovery.supabase.co/auth/v1';
const COOKIE_NAME = 'sb-sdk-recovery-auth-token';
const USER: User = {
  id: '11111111-1111-4111-8111-111111111111',
  aud: 'authenticated',
  role: 'authenticated',
  email: 'session-fixture@example.test',
  app_metadata: {},
  user_metadata: {},
  created_at: '2026-09-01T00:00:00.000Z',
};

function session(expired = false): Session {
  return {
    access_token: 'synthetic-access-token',
    refresh_token: 'synthetic-refresh-token',
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: Math.floor(Date.now() / 1000) + (expired ? -60 : 3600),
    user: USER,
  };
}

function json(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: { 'x-supabase-api-version': '2024-01-01' },
  });
}

function fixture(storedSession: Session, respond: typeof globalThis.fetch) {
  const cookies = new Map([
    [COOKIE_NAME, `base64-${Buffer.from(JSON.stringify(storedSession)).toString('base64url')}`],
  ]);
  const fetch = vi.fn(respond);
  const setAll = vi.fn((updates: { name: string; value: string; options: CookieOptions }[]) => {
    for (const { name, value, options } of updates) {
      if (options.maxAge === 0) cookies.delete(name);
      else cookies.set(name, value);
    }
  });
  const request = () =>
    createServerClient('https://sdk-recovery.supabase.co', 'synthetic-anon-key', {
      global: { fetch },
      cookies: {
        getAll: () => Array.from(cookies, ([name, value]) => ({ name, value })),
        setAll,
      },
    });
  return { cookies, fetch, setAll, request };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime('2026-09-28T00:00:00.000Z');
  vi.stubGlobal(
    'fetch',
    vi.fn(() => {
      throw new Error('This test must use the injected local fetch');
    }),
  );
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('installed Supabase SDK session recovery', () => {
  it('preserves the cookie and reports unavailable when a valid session gets a /user 503', async () => {
    const sdk = fixture(session(), () => Promise.resolve(json({ message: 'Unavailable' }, 503)));
    const before = Array.from(sdk.cookies);
    const verification = readVerifiedUser(sdk.request());

    await expect(verification).rejects.toBeInstanceOf(SessionUnavailableError);
    await expect(verification).rejects.toMatchObject({
      cause: { name: 'AuthRetryableFetchError', status: 503 },
    });
    expect(sdk.fetch).toHaveBeenCalledExactlyOnceWith(
      `${AUTH_URL}/user`,
      expect.objectContaining({ method: 'GET' }),
    );
    expect(sdk.setAll).not.toHaveBeenCalled();
    expect(Array.from(sdk.cookies)).toEqual(before);
  });

  it('retains expired-session refresh credentials through an outage and recovers after the SDK cooldown', async () => {
    let recovered = false;
    const rotatedSession = {
      ...session(),
      access_token: 'synthetic-rotated-access-token',
      refresh_token: 'synthetic-rotated-refresh-token',
    };
    const sdk = fixture(session(true), (input) => {
      if (!recovered) return Promise.resolve(json({ message: 'Unavailable' }, 503));
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
      return Promise.resolve(json(url.includes('/token?') ? rotatedSession : USER));
    });
    const client = sdk.request();
    const before = Array.from(sdk.cookies);
    const verification = expect(readVerifiedUser(client)).rejects.toBeInstanceOf(
      SessionUnavailableError,
    );

    // Run the SDK's real exponential retry delays using fake time, not wall-clock waits.
    await vi.runAllTimersAsync();
    await verification;
    expect(sdk.fetch.mock.calls.length).toBeGreaterThan(0);
    for (const [url, options] of sdk.fetch.mock.calls) {
      expect(url).toBe(`${AUTH_URL}/token?grant_type=refresh_token`);
      expect(options).toMatchObject({
        method: 'POST',
        body: JSON.stringify({ refresh_token: 'synthetic-refresh-token' }),
      });
    }
    expect(sdk.setAll).not.toHaveBeenCalled();
    expect(Array.from(sdk.cookies)).toEqual(before);

    recovered = true;
    const attempts = sdk.fetch.mock.calls.length;
    await expect(readVerifiedUser(client)).rejects.toBeInstanceOf(SessionUnavailableError);
    expect(sdk.fetch).toHaveBeenCalledTimes(attempts);

    // auth-js caches the last refresh failure for 60 seconds on this request client.
    await vi.advanceTimersByTimeAsync(60_001);
    await expect(readVerifiedUser(client)).resolves.toMatchObject({ id: USER.id });
    expect(sdk.setAll).toHaveBeenCalled();
    const stored: unknown = JSON.parse(
      Buffer.from(sdk.cookies.get(COOKIE_NAME)!.replace(/^base64-/, ''), 'base64url').toString(),
    );
    expect(stored).toMatchObject({ refresh_token: rotatedSession.refresh_token });

    // The next server request can verify the same user using the persisted rotated cookie.
    await expect(readVerifiedUser(sdk.request())).resolves.toMatchObject({ id: USER.id });
    const lastCall = sdk.fetch.mock.calls.at(-1);
    expect(lastCall?.[0]).toBe(`${AUTH_URL}/user`);
    expect(new Headers(lastCall?.[1]?.headers).get('Authorization')).toBe(
      `Bearer ${rotatedSession.access_token}`,
    );
  });

  it('clears a truly revoked refresh token and remains signed out on the next request', async () => {
    const sdk = fixture(session(true), () =>
      Promise.resolve(
        json(
          {
            message: 'Invalid refresh token',
            code: 'refresh_token_not_found',
          },
          400,
        ),
      ),
    );

    await expect(readVerifiedUser(sdk.request())).resolves.toBeNull();
    expect(sdk.fetch).toHaveBeenCalledExactlyOnceWith(
      `${AUTH_URL}/token?grant_type=refresh_token`,
      expect.objectContaining({ method: 'POST' }),
    );
    const clearedCookie = sdk.setAll.mock.calls
      .flatMap(([updates]) => updates)
      .find(({ name }) => name === COOKIE_NAME);
    expect(clearedCookie).toMatchObject({ name: COOKIE_NAME, value: '', options: { maxAge: 0 } });
    expect(sdk.cookies.has(COOKIE_NAME)).toBe(false);
    await expect(readVerifiedUser(sdk.request())).resolves.toBeNull();
    expect(sdk.fetch).toHaveBeenCalledTimes(1);
  });
});
