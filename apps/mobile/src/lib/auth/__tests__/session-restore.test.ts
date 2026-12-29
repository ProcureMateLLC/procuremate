import { GoTrueClient } from '@supabase/auth-js';
import * as SecureStore from 'expo-secure-store';

import { authStorage } from '../secure-store-adapter';

jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  deleteItemAsync: jest.fn(),
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
}));

const storageKey = 'session-restore-characterization';
const storedValues = new Map<string, string>();
const clients: GoTrueClient[] = [];

function savedSession(expiresAt: number) {
  return {
    access_token: 'synthetic-access-token',
    expires_at: expiresAt,
    expires_in: 3600,
    refresh_token: 'synthetic-refresh-token',
    token_type: 'bearer',
    user: { id: 'session-restore-user' },
  };
}

function createClient(fetch: typeof globalThis.fetch) {
  const client = new GoTrueClient({
    autoRefreshToken: true,
    detectSessionInUrl: false,
    fetch,
    flowType: 'pkce',
    headers: {},
    persistSession: true,
    storage: authStorage,
    storageKey,
    url: 'https://session-restore.invalid/auth/v1',
  });
  clients.push(client);
  return client;
}

beforeEach(() => {
  storedValues.clear();
  jest
    .mocked(SecureStore.getItemAsync)
    .mockImplementation(async (key) => storedValues.get(key) ?? null);
  jest.mocked(SecureStore.setItemAsync).mockImplementation(async (key, value) => {
    storedValues.set(key, value);
  });
  jest
    .mocked(SecureStore.deleteItemAsync)
    .mockReset()
    .mockImplementation(async (key) => {
      storedValues.delete(key);
    });
});

afterEach(async () => {
  for (const client of clients.splice(0)) await client.stopAutoRefresh();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

it('restores a saved native session in fresh clients without asking the server to sign in', async () => {
  const session = savedSession(Math.floor(Date.now() / 1000) + 3600);
  await authStorage.setItem(storageKey, JSON.stringify(session));
  const fetch = jest.fn();

  const firstLaunch = createClient(fetch);
  await expect(firstLaunch.getSession()).resolves.toMatchObject({
    data: { session },
    error: null,
  });
  await firstLaunch.stopAutoRefresh();

  const relaunch = createClient(fetch);
  await expect(relaunch.getSession()).resolves.toMatchObject({
    data: { session },
    error: null,
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
});

it('preserves a saved session through a transient startup refresh failure and recovers without sign-in', async () => {
  jest.useFakeTimers();
  const session = savedSession(Math.floor(Date.now() / 1000) - 120);
  await authStorage.setItem(storageKey, JSON.stringify(session));
  const fetch = jest.fn().mockImplementation(
    async () =>
      new Response(JSON.stringify({ message: 'Temporarily unavailable' }), {
        headers: { 'content-type': 'application/json' },
        status: 503,
      }),
  );
  const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const client = createClient(fetch);
  const events: { event: string; hasSession: boolean }[] = [];
  const { data } = client.onAuthStateChange((event, nextSession) => {
    events.push({ event, hasSession: nextSession !== null });
  });
  try {
    const loading = client.getSession();
    await jest.advanceTimersByTimeAsync(30_000);
    await expect(loading).resolves.toMatchObject({
      data: { session: null },
      error: { name: 'AuthRetryableFetchError', status: 503 },
    });
    // INITIAL_SESSION null is an SDK fallback for errors, not proof of logout.
    expect(events).toContainEqual({ event: 'INITIAL_SESSION', hasSession: false });
    expect(events.some(({ event }) => event === 'SIGNED_OUT')).toBe(false);
    expect(storedValues.get(storageKey)).toBe(JSON.stringify(session));
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalled();

    await client.stopAutoRefresh();
    jest.setSystemTime(Date.now() + 90_000);
    fetch.mockImplementation(
      async () =>
        new Response(
          JSON.stringify({
            ...session,
            access_token: 'synthetic-refreshed-token',
            expires_at: Math.floor(Date.now() / 1000) + 3600,
            expires_in: 3600,
          }),
          {
            headers: { 'content-type': 'application/json' },
            status: 200,
          },
        ),
    );
    await expect(client.getSession()).resolves.toMatchObject({
      data: { session: { access_token: 'synthetic-refreshed-token', user: session.user } },
      error: null,
    });
    expect(events).toContainEqual({ event: 'TOKEN_REFRESHED', hasSession: true });
    expect(
      fetch.mock.calls.every(([url]) => String(url).endsWith('/token?grant_type=refresh_token')),
    ).toBe(true);
    expect(SecureStore.deleteItemAsync).not.toHaveBeenCalled();
  } finally {
    data.subscription.unsubscribe();
    await client.stopAutoRefresh();
    jest.useRealTimers();
  }
});
