import {
  clearSessionData,
  createRuntimeSignOutCleanup,
  unavailableCleanup,
} from '../session-cleanup';
import { createAuthMutex } from '../auth-mutex';
import { createPendingNativeIntentStore } from '../../navigation/pending-native-intent';

function available(order: string[], name: string) {
  return {
    availability: 'available' as const,
    run: () => {
      order.push(name);
      return Promise.resolve();
    },
  };
}

function dependencies(order: string[], removeSession = jest.fn(() => Promise.resolve())) {
  return {
    clearCaptureData: available(order, 'capture'),
    clearPendingAuthState: () => {
      order.push('auth-state');
      return Promise.resolve();
    },
    clearPendingUiState: () => {
      order.push('ui-state');
      return Promise.resolve();
    },
    clearQueries: () => {
      order.push('queries');
    },
    clearSnapshots: available(order, 'snapshots'),
    deregisterDevice: available(order, 'device'),
    removeSession: () => {
      order.push('session');
      return removeSession();
    },
  };
}

it('deregisters while authenticated, clears every tenant surface, then removes the session', async () => {
  const order: string[] = [];

  await clearSessionData(dependencies(order));

  expect(order).toEqual([
    'capture',
    'device',
    'queries',
    'snapshots',
    'auth-state',
    'ui-state',
    'session',
  ]);
});

it('requires unavailable cleanup capabilities to be described explicitly', async () => {
  const order: string[] = [];
  const deps = dependencies(order);

  await clearSessionData({
    ...deps,
    clearCaptureData: unavailableCleanup('capture_not_initialized'),
    clearSnapshots: unavailableCleanup('snapshots_not_initialized'),
    deregisterDevice: unavailableCleanup('device_registration_not_available'),
  });

  expect(order).toEqual(['queries', 'auth-state', 'ui-state', 'session']);
});

it('wires runtime query, exact-scope snapshot, and pending UI cleanup into sign-out order', async () => {
  const order: string[] = [];
  const scope = { userId: 'user-1', organizationId: 'org-1' } as const;
  const runtime = createRuntimeSignOutCleanup({
    clearCaptureData: (receivedScope) => {
      expect(receivedScope).toEqual(scope);
      order.push('capture');
      return Promise.resolve();
    },
    clearPendingUiState: () => {
      order.push('ui-state');
      return Promise.resolve();
    },
    clearQueries: () => order.push('queries'),
    clearSnapshots: (receivedScope) => {
      expect(receivedScope).toEqual(scope);
      order.push('snapshots');
      return Promise.resolve();
    },
    scope,
  });

  await clearSessionData({
    ...runtime,
    clearPendingAuthState: () => {
      order.push('auth-state');
      return Promise.resolve();
    },
    removeSession: () => {
      order.push('session');
      return Promise.resolve();
    },
  });

  expect(order).toEqual(['capture', 'queries', 'snapshots', 'auth-state', 'ui-state', 'session']);
});

it('stops and purges capture work before taking the auth mutex needed by a 401 refresh', async () => {
  const order: string[] = [];
  const lifecycle = createAuthMutex();
  const deps = dependencies(order);

  await clearSessionData(
    {
      ...deps,
      clearCaptureData: {
        availability: 'available',
        run: () =>
          lifecycle.runExclusive(async () => {
            order.push('capture-refresh-settled');
          }),
      },
    },
    lifecycle,
  );

  expect(order[0]).toBe('capture-refresh-settled');
  expect(order.at(-1)).toBe('session');
});

it('queues pending UI cleanup after an already-started deferred intent stage', async () => {
  const values = new Map<string, string>();
  let releaseStage: (() => void) | undefined;
  const pending = createPendingNativeIntentStore({
    now: () => 1_000,
    resolvePath: () => '/home',
    storage: {
      getItem: (key) => Promise.resolve(values.get(key) ?? null),
      removeItem: (key) => {
        values.delete(key);
        return Promise.resolve();
      },
      setItem: async (key, value) => {
        await new Promise<void>((resolve) => {
          releaseStage = resolve;
        });
        values.set(key, value);
      },
    },
  });
  const stage = pending.stage('procuremate://inventory');
  const runtime = createRuntimeSignOutCleanup({
    clearCaptureData: () => Promise.resolve(),
    clearPendingUiState: async () => {
      await pending.take();
    },
    clearQueries: () => undefined,
    clearSnapshots: () => Promise.resolve(),
    scope: { userId: 'user-1', organizationId: 'org-1' },
  });
  const signout = clearSessionData({
    ...runtime,
    clearPendingAuthState: () => Promise.resolve(),
    removeSession: () => Promise.resolve(),
  });

  await Promise.resolve();
  releaseStage?.();
  await stage;
  await signout;

  await expect(pending.peek()).resolves.toBeNull();
});

it.each(['device', 'queries', 'snapshots', 'auth-state', 'ui-state', 'capture'] as const)(
  'keeps the authenticated session when %s cleanup fails',
  async (failedStep) => {
    const order: string[] = [];
    const removeSession = jest.fn(() => Promise.resolve());
    const deps = dependencies(order, removeSession);
    const failure = new Error(`${failedStep} cleanup failed`);
    const fail = () => {
      order.push(failedStep);
      return Promise.reject(failure);
    };

    await expect(
      clearSessionData({
        ...deps,
        ...(failedStep === 'device'
          ? { deregisterDevice: { availability: 'available' as const, run: fail } }
          : {}),
        ...(failedStep === 'queries'
          ? {
              clearQueries: () => {
                order.push('queries');
                throw failure;
              },
            }
          : {}),
        ...(failedStep === 'snapshots'
          ? { clearSnapshots: { availability: 'available' as const, run: fail } }
          : {}),
        ...(failedStep === 'auth-state' ? { clearPendingAuthState: fail } : {}),
        ...(failedStep === 'ui-state' ? { clearPendingUiState: fail } : {}),
        ...(failedStep === 'capture'
          ? { clearCaptureData: { availability: 'available' as const, run: fail } }
          : {}),
      }),
    ).rejects.toBe(failure);
    expect(removeSession).not.toHaveBeenCalled();
  },
);
