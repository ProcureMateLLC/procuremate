import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import { useEffect, useRef } from 'react';
import { Text } from 'react-native';
import { z } from 'zod';
import { AuthRetryableFetchError, type AuthChangeEvent, type Session } from '@supabase/supabase-js';

import { authClient } from '../../lib/auth/client';
import { loadBootstrap } from '../../lib/api/bootstrap';
import { createApiClient, type ApiClient } from '../../lib/api/client';
import { createAuthMutex } from '../../lib/auth/auth-mutex';
import { mobileSnapshotStore } from '../../lib/offline/runtime-snapshots';
import { mobileProductQueryKey } from '../../lib/query/query-key';
import { AppProviders } from '../app-providers';

import {
  SessionBootstrapProvider,
  useSessionBootstrap,
  type SessionBootstrapDependencies,
} from '../session-bootstrap-provider';

jest.mock('../../lib/auth/client', () => ({
  authClient: {
    auth: {
      getSession: jest.fn(),
      onAuthStateChange: jest.fn(),
    },
  },
}));
jest.mock('../../lib/auth/legal-consent', () => ({
  loadLegalConsent: jest.fn(async () => ({ userId: 'user-1', version: 'current', accepted: true })),
}));
jest.mock('../../lib/api/bootstrap', () => ({
  ...jest.requireActual('../../lib/api/bootstrap'),
  loadBootstrap: jest.fn(),
}));
jest.mock('expo-font', () => ({ useFonts: () => [true, null] }));
jest.mock('expo-splash-screen', () => ({
  hideAsync: jest.fn(() => Promise.resolve()),
  preventAutoHideAsync: jest.fn(() => Promise.resolve()),
}));
jest.mock('react-native-gesture-handler', () => {
  const { View } = jest.requireActual('react-native');
  return { GestureHandlerRootView: View };
});
jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaProvider: View };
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
} as const;

const productSchema = z.object({ value: z.string() });
const testQueryClients = new Set<QueryClient>();

afterEach(() => {
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

function StateProbe() {
  const { retry, state } = useSessionBootstrap();

  return (
    <>
      <Text>{state.status}</Text>
      {state.status === 'offline_cached' ? <Text>{`cached:${state.reason}`}</Text> : null}
      {state.status === 'ready' ? <Text>Protected stack</Text> : null}
      {'message' in state ? <Text>{state.message}</Text> : null}
      <Text onPress={retry}>Refresh bootstrap</Text>
    </>
  );
}

function TenantRaceProbe({ client }: Readonly<{ client: ApiClient }>) {
  const queryClient = useQueryClient();
  const { state } = useSessionBootstrap();
  const startedScopes = useRef(new Set<string>());

  useEffect(() => {
    if (state.status !== 'ready' || state.bootstrap.organization === null) return;
    const scope = {
      organizationId: state.bootstrap.organization.id,
      userId: state.bootstrap.user.id,
    };
    const scopeId = `${scope.userId}:${scope.organizationId}`;
    if (startedScopes.current.has(scopeId)) return;
    startedScopes.current.add(scopeId);

    void queryClient
      .fetchQuery({
        queryFn: ({ signal }) => client.request('/api/mobile/today', productSchema, { signal }),
        queryKey: mobileProductQueryKey(scope, 'identity-race'),
        staleTime: 0,
      })
      .catch(() => undefined);
  }, [client, queryClient, state]);

  return (
    <Text>
      {state.status === 'ready' && state.bootstrap.organization !== null
        ? `workspace:${state.bootstrap.user.id}:${state.bootstrap.organization.id}`
        : state.status}
    </Text>
  );
}

function dependencies(
  overrides: Partial<SessionBootstrapDependencies> = {},
): SessionBootstrapDependencies {
  return {
    getSession: () => Promise.resolve({ userId: 'user-1' }),
    loadBootstrap: () => Promise.resolve(readyBootstrap),
    loadConsent: (userId) => Promise.resolve({ userId, version: 'current', accepted: true }),
    subscribe: () => () => undefined,
    ...overrides,
  };
}

it('requires missing or outdated consent before opening the workspace, then resumes after a saved acceptance', async () => {
  const loadConsent = jest
    .fn()
    .mockResolvedValue({ userId: 'user-1', version: 'current', accepted: false });
  await renderWithQueryClient(
    <SessionBootstrapProvider dependencies={dependencies({ loadConsent })}>
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('consent_required')).toBeTruthy();
  expect(screen.queryByText('Protected stack')).toBeNull();
  loadConsent.mockResolvedValue({ userId: 'user-1', version: 'current', accepted: true });
  await act(async () => screen.getByText('Refresh bootstrap').props.onPress());
  expect(await screen.findByText('Protected stack')).toBeTruthy();
});

it('does not restore a previously active workspace after a policy change even if bootstrap then fails', async () => {
  const loadConsent = jest
    .fn()
    .mockResolvedValue({ userId: 'user-1', version: 'current', accepted: true });
  const bootstrapLoad = jest.fn().mockResolvedValue(readyBootstrap);
  await renderWithQueryClient(
    <SessionBootstrapProvider
      cachedBootstrap={readyBootstrap}
      dependencies={dependencies({ loadConsent, loadBootstrap: bootstrapLoad })}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('Protected stack')).toBeTruthy();
  loadConsent.mockResolvedValue({ userId: 'user-1', version: 'new-policy', accepted: false });
  bootstrapLoad.mockRejectedValue({ kind: 'server', status: 503, message: 'Server unavailable' });
  await act(async () => screen.getByText('Refresh bootstrap').props.onPress());
  expect(await screen.findByText('retry')).toBeTruthy();
  expect(screen.queryByText('Protected stack')).toBeNull();
  expect(screen.queryByText('offline_cached')).toBeNull();
});

it('never uses another account acceptance or an unaccepted cached workspace', async () => {
  const loadConsent = jest
    .fn()
    .mockResolvedValue({ userId: 'other-user', version: 'current', accepted: true });
  await renderWithQueryClient(
    <SessionBootstrapProvider
      cachedBootstrap={readyBootstrap}
      dependencies={dependencies({ loadConsent })}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('forbidden')).toBeTruthy();
  loadConsent.mockRejectedValue({ kind: 'offline', message: 'You appear to be offline' });
  await act(async () => screen.getByText('Refresh bootstrap').props.onPress());
  expect(await screen.findByText('retry')).toBeTruthy();
  expect(screen.queryByText('Protected stack')).toBeNull();
});

it.each([
  ['unauthorized', 'signed_out'],
  ['forbidden', 'forbidden'],
  ['incompatible', 'upgrade_required'],
] as const)('preserves the %s consent failure state', async (kind, status) => {
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({
        loadConsent: async () => {
          throw { kind, status: 401, message: 'Unavailable' };
        },
      })}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText(status)).toBeTruthy();
});

it('retries a failed cold-start session read instead of trusting INITIAL_SESSION null', async () => {
  let listener: ((event: AuthChangeEvent, session: Session | null) => void) | undefined;
  jest.mocked(authClient.auth.getSession).mockResolvedValue({
    data: { session: null },
    error: new AuthRetryableFetchError('temporary refresh failure', 0),
  });
  jest.mocked(authClient.auth.onAuthStateChange).mockImplementation((callback) => {
    listener = callback;
    return { data: { subscription: { unsubscribe: jest.fn() } } } as never;
  });
  const restoredSession = { user: { id: 'user-1' } } as Session;
  jest.mocked(loadBootstrap).mockResolvedValue(readyBootstrap);

  await renderWithQueryClient(
    <SessionBootstrapProvider snapshots={null}>
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('retry')).toBeTruthy();

  // auth-js sends this fallback when its own initial session read fails.
  await act(async () => listener?.('INITIAL_SESSION', null));
  expect(screen.queryByText('signed_out')).toBeNull();
  expect(screen.getByText('retry')).toBeTruthy();

  jest.mocked(authClient.auth.getSession).mockResolvedValue({
    data: { session: restoredSession },
    error: null,
  });
  await act(async () => screen.getByText('Refresh bootstrap').props.onPress());
  expect(await screen.findByText('ready')).toBeTruthy();

  // A real sign-out must still immediately remove access.
  await act(async () => listener?.('SIGNED_OUT', null));
  expect(await screen.findByText('signed_out')).toBeTruthy();
});

it('does not expose protected content until auth and bootstrap agree', async () => {
  let releaseSession: ((session: { userId: string }) => void) | undefined;
  const getSession = () =>
    new Promise<{ userId: string }>((resolve) => {
      releaseSession = resolve;
    });

  await renderWithQueryClient(
    <SessionBootstrapProvider dependencies={dependencies({ getSession })}>
      <StateProbe />
    </SessionBootstrapProvider>,
  );

  expect(screen.getByText('checking')).toBeTruthy();
  expect(screen.queryByText('Protected stack')).toBeNull();

  await act(async () => {
    releaseSession?.({ userId: 'user-1' });
  });
  expect(await screen.findByText('ready')).toBeTruthy();
  expect(screen.getByText('Protected stack')).toBeTruthy();
});

it.each(['getSession', 'loadBootstrap'] as const)(
  'keeps %s failures retryable without exposing native internals or private payloads',
  async (stage) => {
    const privateError = new Error(
      'KeyChainException at SecureStoreModule.swift:168 private-token',
    );
    await renderWithQueryClient(
      <SessionBootstrapProvider
        dependencies={dependencies({
          [stage]: () => Promise.reject(privateError),
        })}
      >
        <StateProbe />
      </SessionBootstrapProvider>,
    );

    expect(await screen.findByText('retry')).toBeTruthy();
    expect(
      screen.getByText(
        "We couldn't load your account. Try again. If this continues, close and reopen ProcureMate.",
      ),
    ).toBeTruthy();
    expect(screen.queryByText(/KeyChainException|private-token|SecureStoreModule/)).toBeNull();
    expect(screen.queryByText('Protected stack')).toBeNull();
    expect(screen.getByText('Refresh bootstrap')).toBeTruthy();
  },
);

it('keeps the active protected screen mounted during same-user token refresh', async () => {
  const nextBootstrap = deferred<typeof readyBootstrap>();
  let publishSession: ((session: { userId: string } | null) => void) | undefined;
  const loadBootstrap = jest
    .fn()
    .mockResolvedValueOnce(readyBootstrap)
    .mockImplementationOnce(() => nextBootstrap.promise);
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({
        loadBootstrap,
        subscribe: (listener) => {
          publishSession = listener;
          return () => undefined;
        },
      })}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('Protected stack')).toBeTruthy();
  await act(async () => {
    publishSession?.({ userId: 'user-1' });
  });
  expect(screen.getByText('Protected stack')).toBeTruthy();
  expect(screen.queryByText('checking')).toBeNull();
  await act(async () => {
    nextBootstrap.resolve(readyBootstrap);
  });
  expect(screen.getByText('Protected stack')).toBeTruthy();
});

it.each([
  { kind: 'server', status: 500, message: 'Temporarily unavailable' },
  { kind: 'server', status: 503, message: 'Temporarily unavailable' },
  { kind: 'offline', message: 'Offline' },
  { kind: 'timeout', message: 'Timed out' },
] as const)(
  'retains the active workspace and mounted draft after a warm %o failure',
  async (problem) => {
    let publishSession: ((session: { userId: string } | null) => void) | undefined;
    const mounted = jest.fn();
    const unmounted = jest.fn();
    function Draft() {
      useEffect(() => {
        mounted();
        return unmounted;
      }, []);
      return <Text>Unsaved room draft</Text>;
    }
    function ProtectedDraft() {
      const { state } = useSessionBootstrap();
      return state.status === 'ready' || state.status === 'offline_cached' ? <Draft /> : null;
    }
    const bootstrapLoad = jest
      .fn()
      .mockResolvedValueOnce(readyBootstrap)
      .mockRejectedValueOnce(problem)
      .mockResolvedValueOnce(readyBootstrap);
    const snapshots = {
      clearPendingUiState: jest.fn(() => Promise.resolve()),
      clearScope: jest.fn(() => Promise.resolve()),
      readLatest: jest.fn().mockRejectedValue(new Error('Storage unavailable')),
      save: jest.fn().mockRejectedValue(new Error('Storage unavailable')),
    };
    const queryClient = createTestQueryClient();
    const key = mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'inventory');
    await renderWithQueryClient(
      <SessionBootstrapProvider
        dependencies={dependencies({
          loadBootstrap: bootstrapLoad,
          subscribe: (listener) => {
            publishSession = listener;
            return () => undefined;
          },
        })}
        snapshots={snapshots}
      >
        <StateProbe />
        <ProtectedDraft />
      </SessionBootstrapProvider>,
      queryClient,
    );
    expect(await screen.findByText('ready')).toBeTruthy();
    queryClient.setQueryData(key, { quantity: 12 });
    await act(async () => publishSession?.({ userId: 'user-1' }));
    expect(await screen.findByText(`cached:${problem.kind}`)).toBeTruthy();
    expect(screen.getByText('Unsaved room draft')).toBeTruthy();
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(unmounted).not.toHaveBeenCalled();
    expect(queryClient.getQueryData(key)).toEqual({ quantity: 12 });
    expect(snapshots.clearScope).not.toHaveBeenCalled();
    expect(snapshots.clearPendingUiState).not.toHaveBeenCalled();
    expect(snapshots.readLatest).not.toHaveBeenCalled();

    await act(async () => screen.getByText('Refresh bootstrap').props.onPress());
    expect(await screen.findByText('ready')).toBeTruthy();
    expect(mounted).toHaveBeenCalledTimes(1);
    expect(queryClient.getQueryData(key)).toEqual({ quantity: 12 });
  },
);

it.each([
  [{ kind: 'unauthorized', status: 401, message: 'Sign in again' }, 'signed_out'],
  [{ kind: 'forbidden', status: 403, message: 'Access removed' }, 'forbidden'],
  [{ kind: 'incompatible', status: 409, message: 'Update the app' }, 'upgrade_required'],
] as const)('still clears the established workspace after %o', async (problem, expectedState) => {
  const snapshots = {
    clearPendingUiState: jest.fn(() => Promise.resolve()),
    clearScope: jest.fn(() => Promise.resolve()),
    readLatest: jest.fn().mockResolvedValue(readyBootstrap),
    save: jest.fn(() => Promise.resolve()),
  };
  const bootstrapLoad = jest
    .fn()
    .mockResolvedValueOnce(readyBootstrap)
    .mockRejectedValueOnce(problem);
  const queryClient = createTestQueryClient();
  const key = mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'inventory');
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({ loadBootstrap: bootstrapLoad })}
      snapshots={snapshots}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
    queryClient,
  );
  expect(await screen.findByText('ready')).toBeTruthy();
  queryClient.setQueryData(key, { quantity: 12 });
  await act(async () => screen.getByText('Refresh bootstrap').props.onPress());
  expect(await screen.findByText(expectedState)).toBeTruthy();
  expect(queryClient.getQueryData(key)).toBeUndefined();
  expect(snapshots.clearScope).toHaveBeenCalledWith({ userId: 'user-1', organizationId: 'org-1' });
  expect(snapshots.clearPendingUiState).toHaveBeenCalledTimes(1);
  expect(snapshots.readLatest).not.toHaveBeenCalled();
});

it('never restores the previous account when a new user hits a server outage', async () => {
  let publishSession: ((session: { userId: string } | null) => void) | undefined;
  const bootstrapLoad = jest.fn().mockResolvedValueOnce(readyBootstrap).mockRejectedValueOnce({
    kind: 'server',
    status: 503,
    message: 'Temporarily unavailable',
  });
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({
        loadBootstrap: bootstrapLoad,
        subscribe: (listener) => {
          publishSession = listener;
          return () => undefined;
        },
      })}
      snapshots={null}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('ready')).toBeTruthy();
  await act(async () => publishSession?.({ userId: 'user-2' }));
  expect(await screen.findByText('retry')).toBeTruthy();
  expect(screen.queryByText('offline_cached')).toBeNull();
  expect(screen.queryByText('Protected stack')).toBeNull();
});

it('cannot restore denied workspace access after snapshot cleanup fails and a later server outage', async () => {
  const bootstrapLoad = jest
    .fn()
    .mockResolvedValueOnce(readyBootstrap)
    .mockRejectedValueOnce({ kind: 'forbidden', status: 403, message: 'Access removed' })
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Temporarily unavailable' });
  const clearScope = jest
    .fn()
    .mockRejectedValueOnce(new Error('Storage unavailable'))
    .mockResolvedValue(undefined);
  await renderWithQueryClient(
    <SessionBootstrapProvider
      cachedBootstrap={readyBootstrap}
      dependencies={dependencies({ loadBootstrap: bootstrapLoad })}
      snapshots={{
        clearPendingUiState: () => Promise.resolve(),
        clearScope,
        readLatest: () => Promise.resolve(readyBootstrap),
        save: () => Promise.resolve(),
      }}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('ready')).toBeTruthy();
  await act(async () => screen.getByText('Refresh bootstrap').props.onPress());
  expect(await screen.findByText('retry')).toBeTruthy();
  expect(clearScope).toHaveBeenCalledTimes(1);

  await act(async () => screen.getByText('Refresh bootstrap').props.onPress());
  await waitFor(() => expect(bootstrapLoad).toHaveBeenCalledTimes(3));
  expect(await screen.findByText('retry')).toBeTruthy();
  expect(screen.queryByText('offline_cached')).toBeNull();
  expect(screen.queryByText('Protected stack')).toBeNull();
});

it('routes an authenticated unaffiliated user to onboarding', async () => {
  const bootstrap = {
    ...readyBootstrap,
    organization: null,
    role: null,
    onboarding: {
      state: 'needs_onboarding',
      user: { id: 'user-1', email: 'alex@example.com' },
    },
  } as const;

  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({ loadBootstrap: () => Promise.resolve(bootstrap) })}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );

  expect(await screen.findByText('onboarding')).toBeTruthy();
  expect(screen.queryByText('Protected stack')).toBeNull();
});

it('leaves onboarding after a successful bootstrap refresh', async () => {
  const needsOnboarding = {
    ...readyBootstrap,
    organization: null,
    role: null,
    onboarding: {
      state: 'needs_onboarding',
      user: { id: 'user-1', email: 'alex@example.com' },
    },
  } as const;
  const loadBootstrap = jest
    .fn()
    .mockResolvedValueOnce(needsOnboarding)
    .mockResolvedValueOnce(readyBootstrap);

  await renderWithQueryClient(
    <SessionBootstrapProvider dependencies={dependencies({ loadBootstrap })}>
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('onboarding')).toBeTruthy();

  await act(async () => {
    screen.getByText('Refresh bootstrap').props.onPress();
  });

  expect(await screen.findByText('ready')).toBeTruthy();
  expect(screen.getByText('Protected stack')).toBeTruthy();
  expect(loadBootstrap).toHaveBeenCalledTimes(2);
});

it('uses only a matching cached bootstrap when the network is offline', async () => {
  const offline = { kind: 'offline', message: 'You appear to be offline' } as const;

  const cached = await renderWithQueryClient(
    <SessionBootstrapProvider
      cachedBootstrap={readyBootstrap}
      dependencies={dependencies({ loadBootstrap: () => Promise.reject(offline) })}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );

  expect(await screen.findByText('offline_cached')).toBeTruthy();
  await cached.unmount();

  await renderWithQueryClient(
    <SessionBootstrapProvider
      cachedBootstrap={{ ...readyBootstrap, user: { ...readyBootstrap.user, id: 'other-user' } }}
      dependencies={dependencies({ loadBootstrap: () => Promise.reject(offline) })}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );

  await waitFor(() => expect(screen.getByText('retry')).toBeTruthy());
});

it('loads a user-bound bootstrap snapshot only for offline or timeout failures', async () => {
  const snapshots = {
    clearPendingUiState: jest.fn(() => Promise.resolve()),
    clearScope: jest.fn(() => Promise.resolve()),
    readLatest: jest.fn().mockResolvedValue(readyBootstrap),
    save: jest.fn(() => Promise.resolve()),
  };
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({
        loadBootstrap: () => Promise.reject({ kind: 'timeout', message: 'Timed out' }),
      })}
      snapshots={snapshots}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );

  expect(await screen.findByText('offline_cached')).toBeTruthy();
  expect(screen.getByText('cached:timeout')).toBeTruthy();
  expect(snapshots.readLatest).toHaveBeenCalledWith('user-1');
});

it('does not let a deferred old-user offline snapshot overwrite a newer signed-out state', async () => {
  const cached = deferred<typeof readyBootstrap | null>();
  let publishSession: ((session: { userId: string } | null) => void) | undefined;
  const snapshots = {
    clearPendingUiState: jest.fn(() => Promise.resolve()),
    clearScope: jest.fn(() => Promise.resolve()),
    readLatest: jest.fn(() => cached.promise),
    save: jest.fn(() => Promise.resolve()),
  };
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({
        loadBootstrap: () => Promise.reject({ kind: 'offline', message: 'Offline' }),
        subscribe: (listener) => {
          publishSession = listener;
          return () => undefined;
        },
      })}
      snapshots={snapshots}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  await waitFor(() => expect(snapshots.readLatest).toHaveBeenCalledWith('user-1'));

  await act(async () => publishSession?.(null));
  expect(await screen.findByText('signed_out')).toBeTruthy();
  await act(async () => cached.resolve(readyBootstrap));

  await waitFor(() => expect(screen.getByText('signed_out')).toBeTruthy());
  expect(screen.queryByText('offline_cached')).toBeNull();
});

it('does not let a deferred mismatch purge overwrite a newer signed-out state', async () => {
  const mismatchPurge = deferred<void>();
  let clearCalls = 0;
  let publishSession: ((session: { userId: string } | null) => void) | undefined;
  const mismatchBootstrap = {
    ...readyBootstrap,
    user: { id: 'wrong-user', email: 'wrong@example.com' },
  } as const;
  const loadBootstrap = jest
    .fn()
    .mockResolvedValueOnce(readyBootstrap)
    .mockResolvedValueOnce(mismatchBootstrap);
  const snapshots = {
    clearPendingUiState: jest.fn(() => Promise.resolve()),
    clearScope: jest.fn(() => {
      clearCalls += 1;
      return clearCalls === 1 ? mismatchPurge.promise : Promise.resolve();
    }),
    readLatest: jest.fn().mockResolvedValue(null),
    save: jest.fn(() => Promise.resolve()),
  };
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({
        loadBootstrap,
        subscribe: (listener) => {
          publishSession = listener;
          return () => undefined;
        },
      })}
      snapshots={snapshots}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('ready')).toBeTruthy();
  await act(async () => screen.getByText('Refresh bootstrap').props.onPress());
  await waitFor(() => expect(snapshots.clearScope).toHaveBeenCalledTimes(1));

  await act(async () => publishSession?.(null));
  expect(await screen.findByText('signed_out')).toBeTruthy();
  await act(async () => mismatchPurge.resolve());

  await waitFor(() => expect(screen.getByText('signed_out')).toBeTruthy());
  expect(screen.queryByText('forbidden')).toBeNull();
});

it('does not let a crossed user purge rewrite the current session identity refs', async () => {
  const oldUserPurge = deferred<void>();
  let clearScopeCalls = 0;
  let pendingIntent: string | null = 'old-user-intent';
  let publishSession: ((session: { userId: string } | null) => void) | undefined;
  const nextBootstrap = {
    ...readyBootstrap,
    user: { id: 'user-2', email: 'bea@example.com' },
    organization: { ...readyBootstrap.organization, id: 'org-2', name: 'Maple Park' },
    onboarding: { ...readyBootstrap.onboarding, organizationId: 'org-2' },
  } as const;
  const snapshots = {
    clearPendingUiState: jest.fn(() => {
      pendingIntent = null;
      return Promise.resolve();
    }),
    clearScope: jest.fn(() => {
      clearScopeCalls += 1;
      return clearScopeCalls === 1 ? oldUserPurge.promise : Promise.resolve();
    }),
    readLatest: jest.fn().mockResolvedValue(null),
    save: jest.fn(() => Promise.resolve()),
  };
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({
        loadBootstrap: jest
          .fn()
          .mockResolvedValueOnce(readyBootstrap)
          .mockResolvedValue(nextBootstrap),
        subscribe: (listener) => {
          publishSession = listener;
          return () => undefined;
        },
      })}
      snapshots={snapshots}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );
  expect(await screen.findByText('ready')).toBeTruthy();

  await act(async () => publishSession?.({ userId: 'user-2' }));
  await waitFor(() => expect(snapshots.clearScope).toHaveBeenCalledTimes(1));
  await act(async () => publishSession?.(null));
  expect(await screen.findByText('signed_out')).toBeTruthy();
  await waitFor(() => expect(snapshots.clearPendingUiState).toHaveBeenCalledTimes(1));
  pendingIntent = 'new-signed-out-intent';

  await act(async () => {
    oldUserPurge.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(snapshots.clearPendingUiState).toHaveBeenCalledTimes(1);
  expect(pendingIntent).toBe('new-signed-out-intent');
  await act(async () => publishSession?.({ userId: 'user-2' }));

  expect(await screen.findByText('ready')).toBeTruthy();
  expect(snapshots.clearPendingUiState).toHaveBeenCalledTimes(2);
  expect(pendingIntent).toBeNull();
});

it('uses the AppProviders production snapshot runtime when no override prop is supplied', async () => {
  await mobileSnapshotStore.save({
    contractVersion: MOBILE_API_VERSION,
    data: readyBootstrap,
    endpoint: 'bootstrap',
    scope: { userId: 'user-1', organizationId: 'org-1' },
  });

  const view = await render(
    <AppProviders>
      <SessionBootstrapProvider
        dependencies={dependencies({
          loadBootstrap: () => Promise.reject({ kind: 'offline', message: 'Offline' }),
        })}
      >
        <StateProbe />
      </SessionBootstrapProvider>
    </AppProviders>,
  );

  expect(await screen.findByText('offline_cached')).toBeTruthy();
  await view.unmount();
  await mobileSnapshotStore.clearScope({ userId: 'user-1', organizationId: 'org-1' });
});

it('keeps an authenticated bootstrap failure retryable when snapshot storage is unavailable', async () => {
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({
        loadBootstrap: () => Promise.reject({ kind: 'offline', message: 'Offline' }),
      })}
      snapshots={{
        clearPendingUiState: () => Promise.resolve(),
        clearScope: () => Promise.resolve(),
        readLatest: () => Promise.reject(new Error('Storage unavailable')),
        save: () => Promise.resolve(),
      }}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );

  expect(await screen.findByText('retry')).toBeTruthy();
});

it('persists only an exact parsed ready bootstrap after a live success', async () => {
  const snapshots = {
    clearPendingUiState: jest.fn(() => Promise.resolve()),
    clearScope: jest.fn(() => Promise.resolve()),
    readLatest: jest.fn().mockResolvedValue(null),
    save: jest.fn(() => Promise.resolve()),
  };
  await renderWithQueryClient(
    <SessionBootstrapProvider dependencies={dependencies()} snapshots={snapshots}>
      <StateProbe />
    </SessionBootstrapProvider>,
  );

  expect(await screen.findByText('ready')).toBeTruthy();
  await waitFor(() => expect(snapshots.save).toHaveBeenCalledWith(readyBootstrap));
});

it.each([
  [{ kind: 'forbidden', status: 403, message: 'Workspace mismatch' }, 'forbidden'],
  [
    { kind: 'incompatible', status: 409, message: 'Update ProcureMate to continue' },
    'upgrade_required',
  ],
] as const)('maps bootstrap problem %o to %s', async (problem, status) => {
  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({ loadBootstrap: () => Promise.reject(problem) })}
    >
      <StateProbe />
    </SessionBootstrapProvider>,
  );

  expect(await screen.findByText(status)).toBeTruthy();
});

it('atomically aborts and removes product work when the authenticated user changes', async () => {
  const nextBootstrap = {
    ...readyBootstrap,
    user: { id: 'user-2', email: 'bea@example.com' },
    organization: { ...readyBootstrap.organization, id: 'org-2', name: 'Maple Park' },
    onboarding: { ...readyBootstrap.onboarding, organizationId: 'org-2' },
  } as const;
  let publishSession: ((session: { userId: string } | null) => void) | undefined;
  const loadBootstrap = jest
    .fn()
    .mockResolvedValueOnce(readyBootstrap)
    .mockResolvedValueOnce(nextBootstrap);
  const token = deferred<string | null>();
  const fetch = jest
    .fn()
    .mockResolvedValue(
      apiResponse({ ok: true, data: { value: 'user-2-private-data' } }),
    ) as jest.MockedFunction<typeof globalThis.fetch>;
  const client = apiClient(fetch, () => token.promise);
  const queryClient = createTestQueryClient();
  const priorKey = mobileProductQueryKey(
    { userId: 'user-1', organizationId: 'org-1' },
    'identity-race',
  );
  const nextKey = mobileProductQueryKey(
    { userId: 'user-2', organizationId: 'org-2' },
    'identity-race',
  );

  await renderWithQueryClient(
    <SessionBootstrapProvider
      dependencies={dependencies({
        loadBootstrap,
        subscribe: (listener) => {
          publishSession = listener;
          return () => undefined;
        },
      })}
    >
      <TenantRaceProbe client={client} />
    </SessionBootstrapProvider>,
    queryClient,
  );
  expect(await screen.findByText('workspace:user-1:org-1')).toBeTruthy();
  await waitFor(() => expect(queryClient.getQueryState(priorKey)?.fetchStatus).toBe('fetching'));

  await act(async () => {
    publishSession?.({ userId: 'user-2' });
  });
  expect(screen.queryByText('workspace:user-1:org-1')).toBeNull();
  expect(await screen.findByText('workspace:user-2:org-2')).toBeTruthy();

  token.resolve('user-2-token');
  await act(async () => {
    await Promise.resolve();
  });

  expect(queryClient.getQueryState(priorKey)).toBeUndefined();
  expect(queryClient.getQueryData(nextKey)).toEqual({ value: 'user-2-private-data' });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(new Headers(fetch.mock.calls[0]?.[1]?.headers).get('Authorization')).toBe(
    'Bearer user-2-token',
  );
});

it('aborts and removes prior product work before exposing a changed bootstrap organization', async () => {
  const nextBootstrap = {
    ...readyBootstrap,
    organization: { ...readyBootstrap.organization, id: 'org-2', name: 'Harbor Annex' },
    onboarding: { ...readyBootstrap.onboarding, organizationId: 'org-2' },
  } as const;
  const loadBootstrap = jest
    .fn()
    .mockResolvedValueOnce(readyBootstrap)
    .mockResolvedValueOnce(nextBootstrap);
  const token = deferred<string | null>();
  const fetch = jest
    .fn()
    .mockResolvedValue(
      apiResponse({ ok: true, data: { value: 'org-2-private-data' } }),
    ) as jest.MockedFunction<typeof globalThis.fetch>;
  const queryClient = createTestQueryClient();
  const priorKey = mobileProductQueryKey(
    { userId: 'user-1', organizationId: 'org-1' },
    'identity-race',
  );
  const nextKey = mobileProductQueryKey(
    { userId: 'user-1', organizationId: 'org-2' },
    'identity-race',
  );

  await renderWithQueryClient(
    <SessionBootstrapProvider dependencies={dependencies({ loadBootstrap })}>
      <TenantRaceProbe client={apiClient(fetch, () => token.promise)} />
      <StateProbe />
    </SessionBootstrapProvider>,
    queryClient,
  );
  expect(await screen.findByText('workspace:user-1:org-1')).toBeTruthy();
  await waitFor(() => expect(queryClient.getQueryState(priorKey)?.fetchStatus).toBe('fetching'));

  await act(async () => {
    screen.getByText('Refresh bootstrap').props.onPress();
  });
  expect(await screen.findByText('workspace:user-1:org-2')).toBeTruthy();
  token.resolve('same-user-token');
  await act(async () => {
    await Promise.resolve();
  });

  expect(queryClient.getQueryState(priorKey)).toBeUndefined();
  expect(queryClient.getQueryData(nextKey)).toEqual({ value: 'org-2-private-data' });
  expect(fetch).toHaveBeenCalledTimes(1);
});

function createTestQueryClient() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false, staleTime: 0 } },
  });
  testQueryClients.add(queryClient);
  return queryClient;
}

function renderWithQueryClient(element: React.ReactElement, queryClient = createTestQueryClient()) {
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  return render(element, { wrapper: Wrapper });
}

function apiClient(
  fetch: jest.MockedFunction<typeof globalThis.fetch>,
  readAccessToken: () => Promise<string | null>,
) {
  return createApiClient({
    apiBaseUrl: 'https://api.example.com',
    authStorageMutation: createAuthMutex(),
    createRequestId: () => 'request-id',
    fetch,
    isOnline: () => true,
    readAuthorizedSession: async () => {
      const accessToken = await readAccessToken();
      return accessToken === null ? null : { accessToken, userId: 'user-a' };
    },
    refreshAuthorizedSession: () =>
      Promise.resolve({ accessToken: 'refreshed-token', userId: 'user-a' }),
  });
}

function apiResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    headers: { 'content-type': 'application/json' },
    status,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((nextResolve) => {
    resolve = nextResolve;
  });
  return { promise, resolve };
}
