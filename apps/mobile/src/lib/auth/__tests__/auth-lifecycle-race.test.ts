import type { SupportedStorage } from '@supabase/supabase-js';
import { z } from 'zod';

import { createApiClient } from '../../api/client';
import { createAuthIntentStore } from '../auth-intent';
import { createAuthMutex } from '../auth-mutex';
import { createAuthCallbackCompleter } from '../callback';
import { clearSessionData, unavailableCleanup } from '../session-cleanup';

jest.mock('../client', () => ({
  authClient: { auth: { exchangeCodeForSession: jest.fn() } },
}));

function createMemoryStorage(): SupportedStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => Promise.resolve(values.get(key) ?? null),
    removeItem: (key) => {
      values.delete(key);
      return Promise.resolve();
    },
    setItem: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
}

function cleanupDependencies(
  clearPendingAuthState: () => Promise<void>,
  removeSession: () => Promise<void>,
  deregisterDevice = unavailableCleanup('not_registered'),
) {
  return {
    clearCaptureData: unavailableCleanup('capture_not_initialized'),
    clearPendingAuthState,
    clearPendingUiState: () => Promise.resolve(),
    clearQueries: () => undefined,
    clearSnapshots: unavailableCleanup('snapshots_not_initialized'),
    deregisterDevice,
    removeSession,
  };
}

const flowId = '11111111111111111111111111111111';
const callbackUrl = `procuremate://auth/callback?code=one-time-code&sb_flow_id=${flowId}`;
const responseSchema = z.object({ saved: z.boolean() });

function response(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status,
  });
}

function authorizedSession(accessToken: string) {
  return { accessToken, userId: 'user-a' } as const;
}

function refreshClient(
  lifecycle: ReturnType<typeof createAuthMutex>,
  fetch: jest.MockedFunction<typeof globalThis.fetch>,
  refreshAuthorizedSession: () => Promise<ReturnType<typeof authorizedSession> | null>,
) {
  return createApiClient({
    apiBaseUrl: 'https://api.example.com',
    authStorageMutation: lifecycle,
    createRequestId: () => '11111111-1111-4111-8111-111111111111',
    fetch,
    isOnline: () => true,
    readAuthorizedSession: () => Promise.resolve(authorizedSession('expired-token')),
    refreshAuthorizedSession,
  });
}

it('invalidates an exchanging callback when sign-out begins', async () => {
  const lifecycle = createAuthMutex();
  const intents = createAuthIntentStore(createMemoryStorage());
  await intents.saveFlowIntent(flowId, { destination: 'home', restartTarget: 'sign_in' });
  let sessionPresent = false;
  let releaseExchange: (() => void) | undefined;
  let markExchangeStarted: (() => void) | undefined;
  const exchangeStarted = new Promise<void>((resolve) => {
    markExchangeStarted = resolve;
  });
  const exchange = jest.fn(
    () =>
      new Promise<Readonly<{ error: null }>>((resolve) => {
        markExchangeStarted?.();
        releaseExchange = () => {
          sessionPresent = true;
          resolve({ error: null });
        };
      }),
  );
  const complete = createAuthCallbackCompleter({
    exchange,
    intents,
    storageMutation: lifecycle,
  });
  const removeSession = jest.fn(() => {
    sessionPresent = false;
    return Promise.resolve();
  });

  const first = complete(callbackUrl);
  const duplicate = complete(callbackUrl);
  await exchangeStarted;
  const signout = clearSessionData(
    cleanupDependencies(() => intents.clearAll(), removeSession),
    lifecycle,
  );
  await Promise.resolve();
  expect(removeSession).not.toHaveBeenCalled();

  const firstRejection = expect(first).rejects.toMatchObject({ name: 'AuthSessionEndingError' });
  const duplicateRejection = expect(duplicate).rejects.toMatchObject({
    name: 'AuthSessionEndingError',
  });
  releaseExchange?.();
  await firstRejection;
  await duplicateRejection;
  await expect(signout).resolves.toBeUndefined();
  expect(exchange).toHaveBeenCalledTimes(1);
  expect(removeSession).toHaveBeenCalledTimes(1);
  expect(sessionPresent).toBe(false);
});

it('fences a callback before waiting for deferred capture purge', async () => {
  const lifecycle = createAuthMutex();
  const intents = createAuthIntentStore(createMemoryStorage());
  await intents.saveFlowIntent(flowId, { destination: 'home', restartTarget: 'sign_in' });
  let releaseCapturePurge: (() => void) | undefined;
  let markCapturePurgeStarted: (() => void) | undefined;
  const capturePurgeStarted = new Promise<void>((resolve) => {
    markCapturePurgeStarted = resolve;
  });
  const exchange = jest.fn().mockResolvedValue({ error: null });
  const complete = createAuthCallbackCompleter({ exchange, intents, storageMutation: lifecycle });
  const signout = clearSessionData(
    {
      ...cleanupDependencies(
        () => intents.clearAll(),
        () => Promise.resolve(),
      ),
      clearCaptureData: {
        availability: 'available',
        run: () => {
          markCapturePurgeStarted?.();
          return new Promise<void>((resolve) => {
            releaseCapturePurge = resolve;
          });
        },
      },
    },
    lifecycle,
  );
  await capturePurgeStarted;

  const callback = complete(callbackUrl);
  const callbackRejection = expect(callback).rejects.toMatchObject({
    name: 'AuthSessionEndingError',
  });
  await Promise.resolve();
  expect(exchange).not.toHaveBeenCalled();

  releaseCapturePurge?.();
  await expect(signout).resolves.toBeUndefined();
  await callbackRejection;
});

it('lets sign-out finish first, then rejects the consumed callback without exchange', async () => {
  const lifecycle = createAuthMutex();
  const intents = createAuthIntentStore(createMemoryStorage());
  await intents.saveFlowIntent(flowId, { destination: 'home', restartTarget: 'sign_in' });
  let releaseDeregistration: (() => void) | undefined;
  let markDeregistrationStarted: (() => void) | undefined;
  const deregistrationStarted = new Promise<void>((resolve) => {
    markDeregistrationStarted = resolve;
  });
  const exchange = jest.fn().mockResolvedValue({ error: null });
  const complete = createAuthCallbackCompleter({
    exchange,
    intents,
    storageMutation: lifecycle,
  });
  const removeSession = jest.fn(() => Promise.resolve());
  const signout = clearSessionData(
    cleanupDependencies(() => intents.clearAll(), removeSession, {
      availability: 'available',
      run: () => {
        markDeregistrationStarted?.();
        return new Promise<void>((resolve) => {
          releaseDeregistration = resolve;
        });
      },
    }),
    lifecycle,
  );
  await deregistrationStarted;

  const callback = complete(callbackUrl);
  await Promise.resolve();
  expect(exchange).not.toHaveBeenCalled();

  releaseDeregistration?.();
  await expect(signout).resolves.toBeUndefined();
  await expect(callback).rejects.toMatchObject({ name: 'AuthSessionEndingError' });
  expect(exchange).not.toHaveBeenCalled();
  expect(removeSession).toHaveBeenCalledTimes(1);
});

it('invalidates an in-progress API refresh and leaves no session behind', async () => {
  const lifecycle = createAuthMutex();
  const order: string[] = [];
  let sessionPresent = true;
  let releaseRefresh: (() => void) | undefined;
  let markRefreshStarted: (() => void) | undefined;
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch
    .mockResolvedValueOnce(
      response({ ok: false, error: { message: 'Unauthorized', code: 'unauthorized' } }, 401),
    )
    .mockResolvedValueOnce(response({ ok: true, data: { saved: true } }));
  const client = refreshClient(lifecycle, fetch, () => {
    order.push('refresh-start');
    markRefreshStarted?.();
    return new Promise<ReturnType<typeof authorizedSession>>((resolve) => {
      releaseRefresh = () => {
        sessionPresent = true;
        order.push('refresh-finish');
        resolve(authorizedSession('refreshed-token'));
      };
    });
  });
  const request = client.post('/api/mobile/save', {}, responseSchema);
  await refreshStarted;
  const signout = clearSessionData(
    cleanupDependencies(
      () => Promise.resolve(),
      () => {
        order.push('signout');
        sessionPresent = false;
        return Promise.resolve();
      },
    ),
    lifecycle,
  );
  await Promise.resolve();
  expect(order).toEqual(['refresh-start']);

  const requestRejection = expect(request).rejects.toMatchObject({
    name: 'AuthSessionEndingError',
  });
  releaseRefresh?.();
  await requestRejection;
  await expect(signout).resolves.toBeUndefined();
  expect(order).toEqual(['refresh-start', 'refresh-finish', 'signout']);
  expect(sessionPresent).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('invalidates refresh completion while deferred capture purge is pending', async () => {
  const lifecycle = createAuthMutex();
  let releaseRefresh: (() => void) | undefined;
  let markRefreshStarted: (() => void) | undefined;
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch
    .mockResolvedValueOnce(
      response({ ok: false, error: { message: 'Unauthorized', code: 'unauthorized' } }, 401),
    )
    .mockResolvedValueOnce(response({ ok: true, data: { saved: true } }));
  const request = refreshClient(lifecycle, fetch, () => {
    markRefreshStarted?.();
    return new Promise<ReturnType<typeof authorizedSession>>((resolve) => {
      releaseRefresh = () => resolve(authorizedSession('refreshed-token'));
    });
  }).post('/api/mobile/save', {}, responseSchema);
  await refreshStarted;
  let releaseCapturePurge: (() => void) | undefined;
  let markCapturePurgeStarted: (() => void) | undefined;
  const capturePurgeStarted = new Promise<void>((resolve) => {
    markCapturePurgeStarted = resolve;
  });
  const signout = clearSessionData(
    {
      ...cleanupDependencies(
        () => Promise.resolve(),
        () => Promise.resolve(),
      ),
      clearCaptureData: {
        availability: 'available',
        run: () => {
          markCapturePurgeStarted?.();
          return new Promise<void>((resolve) => {
            releaseCapturePurge = resolve;
          });
        },
      },
    },
    lifecycle,
  );
  await capturePurgeStarted;

  const requestRejection = expect(request).rejects.toMatchObject({
    name: 'AuthSessionEndingError',
  });
  releaseRefresh?.();
  await requestRejection;
  expect(fetch).toHaveBeenCalledTimes(1);

  releaseCapturePurge?.();
  await expect(signout).resolves.toBeUndefined();
});

it('queues API refresh behind sign-out and cannot restore the removed session', async () => {
  const lifecycle = createAuthMutex();
  const order: string[] = [];
  let sessionPresent = true;
  let releaseDeregistration: (() => void) | undefined;
  let markDeregistrationStarted: (() => void) | undefined;
  const deregistrationStarted = new Promise<void>((resolve) => {
    markDeregistrationStarted = resolve;
  });
  const signout = clearSessionData(
    cleanupDependencies(
      () => Promise.resolve(),
      () => {
        order.push('signout');
        sessionPresent = false;
        return Promise.resolve();
      },
      {
        availability: 'available',
        run: () => {
          order.push('signout-start');
          markDeregistrationStarted?.();
          return new Promise<void>((resolve) => {
            releaseDeregistration = resolve;
          });
        },
      },
    ),
    lifecycle,
  );
  await deregistrationStarted;
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch.mockResolvedValue(
    response({ ok: false, error: { message: 'Unauthorized', code: 'unauthorized' } }, 401),
  );
  const refresh = jest.fn(() => {
    order.push('refresh');
    return Promise.resolve(sessionPresent ? authorizedSession('refreshed-token') : null);
  });
  const request = refreshClient(lifecycle, fetch, refresh).post(
    '/api/mobile/save',
    {},
    responseSchema,
  );
  const requestRejection = expect(request).rejects.toMatchObject({
    name: 'AuthSessionEndingError',
  });
  await Promise.resolve();
  expect(refresh).not.toHaveBeenCalled();

  releaseDeregistration?.();
  await expect(signout).resolves.toBeUndefined();
  await requestRejection;
  expect(order).toEqual(['signout-start', 'signout']);
  expect(sessionPresent).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('queues recovery callback exchange behind refresh without deadlock or destination loss', async () => {
  const lifecycle = createAuthMutex();
  const intents = createAuthIntentStore(createMemoryStorage());
  await intents.saveFlowIntent(flowId, {
    destination: 'reset_password',
    restartTarget: 'recovery',
  });
  const order: string[] = [];
  let releaseRefresh: (() => void) | undefined;
  let markRefreshStarted: (() => void) | undefined;
  const refreshStarted = new Promise<void>((resolve) => {
    markRefreshStarted = resolve;
  });
  const fetch = jest.fn() as jest.MockedFunction<typeof globalThis.fetch>;
  fetch
    .mockResolvedValueOnce(
      response({ ok: false, error: { message: 'Unauthorized', code: 'unauthorized' } }, 401),
    )
    .mockResolvedValueOnce(response({ ok: true, data: { saved: true } }));
  const request = refreshClient(lifecycle, fetch, () => {
    order.push('refresh-start');
    markRefreshStarted?.();
    return new Promise<ReturnType<typeof authorizedSession>>((resolve) => {
      releaseRefresh = () => {
        order.push('refresh-finish');
        resolve(authorizedSession('refreshed-token'));
      };
    });
  }).post('/api/mobile/save', {}, responseSchema);
  await refreshStarted;
  const complete = createAuthCallbackCompleter({
    exchange: () => {
      order.push('callback');
      return Promise.resolve({ error: null });
    },
    intents,
    storageMutation: lifecycle,
  });
  const callback = complete(callbackUrl);
  await Promise.resolve();
  expect(order).toEqual(['refresh-start']);

  releaseRefresh?.();
  await expect(Promise.all([request, callback])).resolves.toEqual([
    { saved: true },
    { destination: 'reset_password' },
  ]);
  expect(order).toEqual(['refresh-start', 'refresh-finish', 'callback']);
});
