import AsyncStorage from '@react-native-async-storage/async-storage';
import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import { Text } from 'react-native';

import BootstrapGate from '../../../app/index';
import { NativeIntentController, toLandedNativePath } from '../../lib/navigation/native-intent';
import {
  createPendingNativeIntentStore,
  PENDING_NATIVE_INTENT_KEY,
  type PendingNativeIntentStore,
  type PendingNativeIntentStorage,
} from '../../lib/navigation/pending-native-intent';
import { ids } from '../../test/tracking-fixtures';
import { NativeIntentProvider, useNativeIntentState } from '../native-intent-provider';
import {
  SessionBootstrapProvider,
  useSessionBootstrap,
  type SessionBootstrapDependencies,
} from '../session-bootstrap-provider';

jest.mock('@react-native-async-storage/async-storage', () =>
  jest.requireActual('@react-native-async-storage/async-storage/jest/async-storage-mock'),
);
jest.mock('../../lib/auth/client', () => ({
  authClient: {
    auth: {
      getSession: jest.fn(),
      onAuthStateChange: jest.fn(),
    },
  },
}));

let mockRouterReplace = jest.fn();
let mockSegments: string[] = [];
let mockRedirectCapture = jest.fn();
let mockNavigationEvents: string[] = [];

jest.mock('expo-router', () => {
  const React = jest.requireActual('react');

  return {
    Redirect: ({ href }: { href: string }) => {
      React.useEffect(() => {
        mockRedirectCapture(href);
      }, [href]);
      return null;
    },
    useRouter: () => ({ replace: mockRouterReplace }),
    useSegments: () => mockSegments,
  };
});

const readyBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-07-31T12:00:00.000Z',
} as const satisfies MobileBootstrap;

const onboardingBootstrap = {
  ...readyBootstrap,
  organization: null,
  role: null,
  onboarding: {
    state: 'needs_onboarding',
    user: readyBootstrap.user,
  },
} as const satisfies MobileBootstrap;

type InitialSession = 'checking' | 'signed_out' | 'onboarding' | 'offline_cached' | 'ready';

beforeEach(async () => {
  mockRouterReplace = jest.fn();
  mockSegments = [];
  mockRedirectCapture = jest.fn();
  mockNavigationEvents = [];
  await AsyncStorage.clear();
});

it('holds a cold intent through bootstrap and consumes it exactly once when ready', async () => {
  const storage = createMemoryStorage();
  const app = await renderNativeIntentHarness({ initialSession: 'checking', storage });
  const path = `procuremate://inventory/item/${ids.item}`;

  let redirectResult: string | null | undefined;
  await act(async () => {
    redirectResult = await app.controller.redirectSystemPath({ path, initial: true });
  });
  expect(redirectResult).toBe('/');
  await waitFor(() => expect(screen.getByTestId('native-intent-state')).toHaveTextContent('held'));
  expect(app.homeRedirect).not.toHaveBeenCalled();
  await app.publishReady();

  await waitFor(() => expect(app.replace).toHaveBeenCalledWith(`/track/item/${ids.item}`));
  expect(app.replace).toHaveBeenCalledTimes(1);
  await expect(app.store.take()).resolves.toBeNull();
});

it.each(['signed_out', 'onboarding', 'offline_cached'] as const)(
  'holds a pending intent through %s',
  async (initialSession) => {
    const storage = createMemoryStorage();
    const pending = createPendingNativeIntentStore({
      now: Date.now,
      resolvePath: toLandedNativePath,
      storage,
    });
    await pending.stage(`procuremate://inventory/room/${ids.room}`);

    const harness = await renderNativeIntentHarness({ initialSession, storage });

    expect(harness.replace).not.toHaveBeenCalled();
    await expect(harness.store.peek()).resolves.not.toBeNull();
    await harness.publishReady();
    await waitFor(() => expect(harness.replace).toHaveBeenCalledTimes(1));
  },
);

it('preserves sign-in routing ahead of a pending product intent', async () => {
  const storage = createMemoryStorage();
  const pending = createPendingNativeIntentStore({
    now: Date.now,
    resolvePath: toLandedNativePath,
    storage,
  });
  await pending.stage(`procuremate://inventory/item/${ids.item}`);

  const signedOut = await renderNativeIntentHarness({ initialSession: 'signed_out', storage });

  expect(signedOut.signInRedirect).toHaveBeenCalledTimes(1);
  expect(signedOut.homeRedirect).not.toHaveBeenCalled();
  expect(signedOut.replace).not.toHaveBeenCalled();
  await signedOut.completeSignIn();
  await waitFor(() => expect(signedOut.replace).toHaveBeenCalledTimes(1));
});

it('exits onboarding before consuming the durable intent', async () => {
  const storage = createMemoryStorage();
  const pending = createPendingNativeIntentStore({
    now: Date.now,
    resolvePath: toLandedNativePath,
    storage,
  });
  await pending.stage(`procuremate://inventory/room/${ids.room}`);

  const app = await renderNativeIntentHarness({
    initialSegments: ['(onboarding)'],
    initialSession: 'onboarding',
    storage,
  });
  await app.publishReady();

  expect(app.replace).not.toHaveBeenCalled();
  await expect(app.store.peek()).resolves.not.toBeNull();
  await app.setSegments([]);
  await waitFor(() => expect(app.replace).toHaveBeenCalledWith(`/track/room/${ids.room}`));
});

it.each([
  ['auth', 'callback'],
  ['(auth)', 'reset-password'],
] as const)('never consumes while the focused route is %s/%s', async (...initialSegments) => {
  const storage = createMemoryStorage();
  const pending = createPendingNativeIntentStore({
    now: Date.now,
    resolvePath: toLandedNativePath,
    storage,
  });
  await pending.stage(`procuremate://inventory/item/${ids.item}`);

  const app = await renderNativeIntentHarness({
    initialSegments: [...initialSegments],
    initialSession: 'ready',
    storage,
  });

  expect(app.replace).not.toHaveBeenCalled();
  await expect(app.store.peek()).resolves.not.toBeNull();
});

it('survives a provider remount against the same serialized storage', async () => {
  const storage = createMemoryStorage();
  const first = await renderNativeIntentHarness({ initialSession: 'signed_out', storage });
  await act(async () => {
    await first.controller.redirectSystemPath({
      path: `procuremate://inventory/item/${ids.item}`,
      initial: false,
    });
  });
  await first.unmount();

  const remounted = await renderNativeIntentHarness({ initialSession: 'ready', storage });

  await waitFor(() => expect(remounted.replace).toHaveBeenCalledTimes(1));
  await expect(remounted.store.take()).resolves.toBeNull();
});

it('routes a warm-ready intent directly without staging or consuming storage', async () => {
  const app = await renderNativeIntentHarness({ initialSession: 'ready' });
  await waitFor(() => expect(screen.getByTestId('native-intent-state')).toHaveTextContent('idle'));
  const stage = jest.spyOn(app.store, 'stage');
  const beginDelivery = jest.spyOn(app.store, 'beginDelivery');

  await expect(
    app.controller.redirectSystemPath({
      path: `procuremate://inventory/item/${ids.item}`,
      initial: false,
    }),
  ).resolves.toBe(`/track/item/${ids.item}`);

  expect(stage).not.toHaveBeenCalled();
  expect(beginDelivery).not.toHaveBeenCalled();
});

it('keeps warm ingress held until the older drain is superseded by the newest target', async () => {
  const storage = createMemoryStorage();
  const durableStore = createPendingNativeIntentStore({
    now: Date.now,
    resolvePath: toLandedNativePath,
    storage,
  });
  const oldPath = `procuremate://inventory/item/${ids.item}`;
  const newestPath = `procuremate://inventory/room/${ids.room}`;
  await durableStore.stage(oldPath);
  const deliveryStarted = deferred<void>();
  const releaseDelivery = deferred<void>();
  const delayedStore = {
    peek: () => durableStore.peek(),
    stage: (path: string) => durableStore.stage(path),
    subscribe: (listener: () => void) => durableStore.subscribe(listener),
    take: () => durableStore.take(),
    beginDelivery: async () => {
      deliveryStarted.resolve();
      await releaseDelivery.promise;
      return durableStore.beginDelivery();
    },
  };
  const app = await renderNativeIntentHarness({ initialSession: 'ready', store: delayedStore });
  await deliveryStarted.promise;

  let warmResult: string | null | undefined;
  await act(async () => {
    warmResult = await app.controller.redirectSystemPath({ path: newestPath, initial: false });
  });
  releaseDelivery.resolve();

  expect(warmResult).toBeNull();
  await waitFor(() => expect(app.replace).toHaveBeenCalledWith(`/track/room/${ids.room}`));
  expect(app.replace).toHaveBeenCalledTimes(1);
  expect(app.replace).not.toHaveBeenCalledWith(`/track/item/${ids.item}`);
  await expect(durableStore.peek()).resolves.toBeNull();
});

it('does not expose Home when the first durable read rejects and the retry succeeds', async () => {
  const memory = createMemoryStorage();
  let getFailures = 1;
  const storage: PendingNativeIntentStorage = {
    ...memory,
    getItem: async (key) => {
      if (getFailures > 0) {
        getFailures -= 1;
        throw new Error('get unavailable');
      }
      return memory.getItem(key);
    },
  };
  const pending = createPendingNativeIntentStore({
    now: Date.now,
    resolvePath: toLandedNativePath,
    storage,
  });
  await pending.stage(`procuremate://inventory/item/${ids.item}`);

  const app = await renderNativeIntentHarness({ initialSession: 'ready', storage });

  await waitFor(() => expect(app.replace).toHaveBeenCalledWith(`/track/item/${ids.item}`));
  expect(mockNavigationEvents[0]).toBe(`replace:/track/item/${ids.item}`);
  expect(app.replace).toHaveBeenCalledTimes(1);
  await expect(app.store.peek()).resolves.toBeNull();
});

it('retries a transient delivery read on the bounded timer without exposing Home first', async () => {
  const memory = createMemoryStorage();
  let getCalls = 0;
  const storage: PendingNativeIntentStorage = {
    ...memory,
    getItem: async (key) => {
      getCalls += 1;
      if (getCalls <= 2) throw new Error('get unavailable');
      return memory.getItem(key);
    },
  };
  const pending = createPendingNativeIntentStore({
    now: Date.now,
    resolvePath: toLandedNativePath,
    storage,
  });
  await pending.stage(`procuremate://inventory/item/${ids.item}`);

  const app = await renderNativeIntentHarness({ initialSession: 'ready', storage });

  await waitFor(() => expect(app.replace).toHaveBeenCalledWith(`/track/item/${ids.item}`), {
    timeout: 1_500,
  });
  expect(mockNavigationEvents[0]).toBe(`replace:/track/item/${ids.item}`);
  expect(getCalls).toBeGreaterThanOrEqual(3);
});

it('waits the full retry delay between repeated begin failures', async () => {
  const storage = createMemoryStorage();
  const durableStore = createPendingNativeIntentStore({
    now: () => 1_900_000_000_000,
    resolvePath: toLandedNativePath,
    storage,
  });
  const blockedBegin = deferred<null>();
  let beginAttempts = 0;
  const store: PendingNativeIntentStore = {
    ...durableStore,
    beginDelivery: jest.fn(() => {
      beginAttempts += 1;
      if (beginAttempts <= 2) return Promise.reject(new Error('get unavailable'));
      return blockedBegin.promise;
    }),
  };
  const app = await renderNativeIntentHarness({ initialSession: 'ready', store });
  jest.useFakeTimers();
  const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
  const path = `procuremate://inventory/item/${ids.item}`;

  try {
    await act(async () => {
      await store.stage(path);
      await flushMicrotasks();
    });
    const raw = await storage.getItem(PENDING_NATIVE_INTENT_KEY);

    expect(beginAttempts).toBe(1);
    expect(retryTimerCalls(setTimeoutSpy)).toBe(1);
    expect(app.replace).not.toHaveBeenCalled();
    await act(async () => {
      jest.advanceTimersByTime(249);
      await flushMicrotasks();
    });
    expect(beginAttempts).toBe(1);
    expect(await storage.getItem(PENDING_NATIVE_INTENT_KEY)).toBe(raw);

    await act(async () => {
      jest.advanceTimersByTime(1);
      await flushMicrotasks();
    });
    expect(beginAttempts).toBe(2);
    expect(retryTimerCalls(setTimeoutSpy)).toBe(2);
    expect(app.replace).not.toHaveBeenCalled();
    expect(await storage.getItem(PENDING_NATIVE_INTENT_KEY)).toBe(raw);
  } finally {
    blockedBegin.resolve(null);
    await act(flushMicrotasks);
    await app.unmount();
    setTimeoutSpy.mockRestore();
    jest.useRealTimers();
  }
});

it('waits the full retry delay between repeated delivered-record cleanup failures', async () => {
  const memory = createMemoryStorage();
  const blockedRemove = deferred<void>();
  let removeAttempts = 0;
  const storage: PendingNativeIntentStorage = {
    ...memory,
    removeItem: async (key) => {
      removeAttempts += 1;
      if (removeAttempts <= 2) throw new Error('remove unavailable');
      await blockedRemove.promise;
      await memory.removeItem(key);
    },
  };
  const store = createPendingNativeIntentStore({
    now: () => 1_900_000_000_000,
    resolvePath: toLandedNativePath,
    storage,
  });
  const beginDelivery = jest.spyOn(store, 'beginDelivery');
  const app = await renderNativeIntentHarness({ initialSession: 'ready', store });
  jest.useFakeTimers();
  const setTimeoutSpy = jest.spyOn(globalThis, 'setTimeout');
  const path = `procuremate://inventory/item/${ids.item}`;

  try {
    await act(async () => {
      await store.stage(path);
      await flushMicrotasks();
    });
    const raw = await storage.getItem(PENDING_NATIVE_INTENT_KEY);

    expect(beginDelivery).toHaveBeenCalledTimes(1);
    expect(removeAttempts).toBe(1);
    expect(retryTimerCalls(setTimeoutSpy)).toBe(1);
    expect(app.replace).toHaveBeenCalledTimes(1);
    await act(async () => {
      jest.advanceTimersByTime(249);
      await flushMicrotasks();
    });
    expect(beginDelivery).toHaveBeenCalledTimes(1);
    expect(removeAttempts).toBe(1);
    expect(await storage.getItem(PENDING_NATIVE_INTENT_KEY)).toBe(raw);

    await act(async () => {
      jest.advanceTimersByTime(1);
      await flushMicrotasks();
    });
    expect(beginDelivery).toHaveBeenCalledTimes(2);
    expect(removeAttempts).toBe(2);
    expect(retryTimerCalls(setTimeoutSpy)).toBe(2);
    expect(app.replace).toHaveBeenCalledTimes(1);
    expect(await storage.getItem(PENDING_NATIVE_INTENT_KEY)).toBe(raw);
  } finally {
    blockedRemove.resolve();
    await act(async () => {
      jest.runOnlyPendingTimers();
      await flushMicrotasks();
    });
    await app.unmount();
    setTimeoutSpy.mockRestore();
    jest.useRealTimers();
  }
});

it('stays held until a rejected stage write is conclusively observed as empty', async () => {
  const memory = createMemoryStorage();
  let setFailures = 1;
  const storage: PendingNativeIntentStorage = {
    ...memory,
    setItem: async (key, value) => {
      if (setFailures > 0) {
        setFailures -= 1;
        throw new Error('set unavailable');
      }
      await memory.setItem(key, value);
    },
  };
  const app = await renderNativeIntentHarness({ initialSession: 'checking', storage });
  let redirectResult: string | null | undefined;

  await act(async () => {
    redirectResult = await app.controller.redirectSystemPath({
      path: `procuremate://inventory/item/${ids.item}`,
      initial: true,
    });
  });

  expect(redirectResult).toBe('/');
  expect(screen.getByTestId('native-intent-state')).toHaveTextContent('held');
  expect(app.homeRedirect).not.toHaveBeenCalled();
  await app.publishReady();
  await waitFor(() => expect(screen.getByTestId('native-intent-state')).toHaveTextContent('idle'));
  expect(app.replace).not.toHaveBeenCalled();
  await expect(app.store.peek()).resolves.toBeNull();
});

it('keeps delivered cleanup outside component lifetime and suppresses remount duplicates', async () => {
  const memory = createMemoryStorage();
  const removeStarted = deferred<void>();
  const releaseRemove = deferred<void>();
  let removeAttempts = 0;
  const storage: PendingNativeIntentStorage = {
    ...memory,
    removeItem: async (key) => {
      removeAttempts += 1;
      if (removeAttempts === 1) {
        removeStarted.resolve();
        await releaseRemove.promise;
        throw new Error('remove unavailable');
      }
      await memory.removeItem(key);
    },
  };
  const pending = createPendingNativeIntentStore({
    now: Date.now,
    resolvePath: toLandedNativePath,
    storage,
  });
  await pending.stage(`procuremate://inventory/item/${ids.item}`);
  const first = await renderNativeIntentHarness({
    initialSession: 'ready',
    store: pending,
  });
  await removeStarted.promise;
  const replacedBeforeCleanup = first.replace.mock.calls.some(
    ([target]) => target === `/track/item/${ids.item}`,
  );
  await first.unmount();

  const remounted = await renderNativeIntentHarness({
    initialSession: 'ready',
    store: pending,
  });
  expect(remounted.homeRedirect).not.toHaveBeenCalled();
  releaseRemove.resolve();

  await waitFor(() => expect(screen.getByTestId('native-intent-state')).toHaveTextContent('idle'));
  expect(replacedBeforeCleanup).toBe(true);
  expect(first.replace).toHaveBeenCalledTimes(1);
  expect(remounted.replace).not.toHaveBeenCalled();
  await expect(pending.peek()).resolves.toBeNull();
});

it('holds after eligibility disappears while delivery is in flight and preserves a newer stage', async () => {
  const storage = createMemoryStorage();
  const durableStore = createPendingNativeIntentStore({
    now: Date.now,
    resolvePath: toLandedNativePath,
    storage,
  });
  await durableStore.stage(`procuremate://inventory/item/${ids.item}`);
  const releaseDelivery = deferred<void>();
  const deliveryStarted = deferred<void>();
  const delayedStore = {
    peek: () => durableStore.peek(),
    stage: (path: string) => durableStore.stage(path),
    subscribe: (listener: () => void) => durableStore.subscribe(listener),
    take: () => durableStore.take(),
    beginDelivery: async () => {
      const delivery = await durableStore.beginDelivery();
      deliveryStarted.resolve();
      await releaseDelivery.promise;
      return delivery;
    },
  };
  const first = await renderNativeIntentHarness({
    initialSession: 'ready',
    store: delayedStore,
  });
  await deliveryStarted.promise;
  await first.publishSignedOut();
  await act(async () => {
    await durableStore.stage(`procuremate://inventory/room/${ids.room}`);
  });

  releaseDelivery.resolve();
  await waitFor(() => expect(screen.getByTestId('native-intent-state')).toHaveTextContent('held'));
  expect(first.replace).not.toHaveBeenCalled();
  await first.unmount();

  const remounted = await renderNativeIntentHarness({
    initialSession: 'ready',
    store: durableStore,
  });
  await waitFor(() => expect(remounted.replace).toHaveBeenCalledWith(`/track/room/${ids.room}`));
  expect(remounted.replace).toHaveBeenCalledTimes(1);
  await expect(durableStore.take()).resolves.toBeNull();
});

async function renderNativeIntentHarness({
  initialSegments = [],
  initialSession,
  store: storeOverride,
  storage = createMemoryStorage(),
}: Readonly<{
  initialSegments?: string[];
  initialSession: InitialSession;
  store?: PendingNativeIntentStore;
  storage?: PendingNativeIntentStorage;
}>) {
  mockSegments = initialSegments;
  const replace = jest.fn((target: string) => {
    mockNavigationEvents.push(`replace:${target}`);
  });
  mockRouterReplace = replace;
  const redirect = jest.fn((target: string) => {
    mockNavigationEvents.push(`redirect:${target}`);
  });
  mockRedirectCapture = redirect;
  const store =
    storeOverride ??
    createPendingNativeIntentStore({
      now: Date.now,
      resolvePath: toLandedNativePath,
      storage,
    });
  const controller = new NativeIntentController(store);
  let publishSession: ((session: { userId: string } | null) => void) | undefined;
  let releaseChecking: ((session: { userId: string }) => void) | undefined;
  let nextBootstrap: MobileBootstrap =
    initialSession === 'onboarding' ? onboardingBootstrap : readyBootstrap;
  let offline = initialSession === 'offline_cached';

  const dependencies: SessionBootstrapDependencies = {
    loadConsent: (userId) => Promise.resolve({ userId, accepted: true, version: 'current' }),
    getSession: () => {
      if (initialSession === 'checking') {
        return new Promise((resolve) => {
          releaseChecking = resolve;
        });
      }
      return Promise.resolve(
        initialSession === 'signed_out' ? null : { userId: readyBootstrap.user.id },
      );
    },
    loadBootstrap: () =>
      offline
        ? Promise.reject({ kind: 'offline', message: 'You appear to be offline' })
        : Promise.resolve(nextBootstrap),
    subscribe: (listener) => {
      publishSession = listener;
      return () => undefined;
    },
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });

  function Tree() {
    return (
      <QueryClientProvider client={queryClient}>
        <SessionBootstrapProvider
          cachedBootstrap={initialSession === 'offline_cached' ? readyBootstrap : null}
          dependencies={dependencies}
        >
          <NativeIntentProvider controller={controller} store={store}>
            <BootstrapGate />
            <StateProbe />
          </NativeIntentProvider>
        </SessionBootstrapProvider>
      </QueryClientProvider>
    );
  }

  const output = await render(<Tree />);
  await waitFor(() =>
    expect(screen.getByTestId('session-state')).toHaveTextContent(initialSession),
  );

  const publishReady = async () => {
    nextBootstrap = readyBootstrap;
    offline = false;
    await act(async () => {
      if (initialSession === 'checking') {
        releaseChecking?.({ userId: readyBootstrap.user.id });
      } else {
        publishSession?.({ userId: readyBootstrap.user.id });
      }
    });
    await waitFor(() => expect(screen.getByTestId('session-state')).toHaveTextContent('ready'));
  };

  const publishSignedOut = async () => {
    await act(async () => {
      publishSession?.(null);
    });
    await waitFor(() =>
      expect(screen.getByTestId('session-state')).toHaveTextContent('signed_out'),
    );
  };

  return {
    ...output,
    completeSignIn: publishReady,
    controller,
    homeRedirect: redirectFor('/(tabs)/home', redirect),
    publishReady,
    publishSignedOut,
    replace,
    setSegments: async (segments: string[]) => {
      mockSegments = segments;
      await output.rerender(<Tree />);
    },
    signInRedirect: redirectFor('/(auth)/sign-in', redirect),
    store,
  };
}

function deferred<Value>() {
  let resolve!: (value: Value | PromiseLike<Value>) => void;
  const promise = new Promise<Value>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function retryTimerCalls(spy: jest.SpyInstance): number {
  return spy.mock.calls.filter(([, delay]) => delay === 250).length;
}

function StateProbe() {
  const { state } = useSessionBootstrap();
  const nativeIntentState = useNativeIntentState();
  return (
    <>
      <Text testID="session-state">{state.status}</Text>
      <Text testID="native-intent-state">{nativeIntentState}</Text>
    </>
  );
}

function redirectFor(href: string, redirect: jest.Mock) {
  const filtered = jest.fn();
  attachRedirectObserver(redirect, href, filtered);
  return filtered;
}

function attachRedirectObserver(source: jest.Mock, href: string, target: jest.Mock): void {
  const calls = source.mock.calls.filter(([value]) => value === href);
  for (const call of calls) target(...call);
  const original = source.getMockImplementation();
  source.mockImplementation((...args: unknown[]) => {
    original?.(...args);
    if (args[0] === href) target(...args);
  });
}

function createMemoryStorage(): PendingNativeIntentStorage {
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
