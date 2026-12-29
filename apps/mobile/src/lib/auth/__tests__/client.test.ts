import { createClient } from '@supabase/supabase-js';
import * as WebBrowser from 'expo-web-browser';

import type { Session, User } from '@supabase/supabase-js';

import {
  authClient,
  sendRecovery,
  signIn,
  signOut,
  signUp,
  startGoogleSignIn,
  type SignOutCleanup,
  updatePassword,
  updateEmail,
} from '../client';
import { authIntentStore } from '../auth-intent';
import { createAuthCallbackCompleter } from '../callback';
import { authStorage } from '../secure-store-adapter';

jest.mock('@supabase/supabase-js', () => ({
  createClient: jest.fn(() => ({
    auth: {
      resetPasswordForEmail: jest.fn(),
      signInWithOAuth: jest.fn(),
      signInWithPassword: jest.fn(),
      signOut: jest.fn(),
      signUp: jest.fn(),
      updateUser: jest.fn(),
    },
  })),
}));

jest.mock('expo-web-browser', () => ({
  WebBrowserResultType: { CANCEL: 'cancel' },
  openAuthSessionAsync: jest.fn(),
}));

jest.mock('../auth-intent', () => ({
  authIntentStore: {
    bindLocalIntent: jest.fn(),
    clearAll: jest.fn(),
    consume: jest.fn(),
    createLocalIntent: jest.fn(),
    discardFlowIntent: jest.fn(),
    discardLocalIntent: jest.fn(),
    load: jest.fn(),
    saveFlowIntent: jest.fn(),
  },
}));

jest.mock('../../../config/native-runtime', () => ({
  readNativeRuntimeConfig: () => ({
    EXPO_PUBLIC_API_BASE_URL: 'https://www.procuremateai.com',
    EXPO_PUBLIC_SUPABASE_ANON_KEY: 'public-anon-key',
    EXPO_PUBLIC_SUPABASE_URL: 'https://project.supabase.co',
  }),
}));

const createSupabaseClient = jest.mocked(createClient);
const openAuthSessionAsync = jest.mocked(WebBrowser.openAuthSessionAsync);
const mockSignInWithPassword = jest.mocked(authClient.auth.signInWithPassword);
const mockSignInWithOAuth = jest.mocked(authClient.auth.signInWithOAuth);
const mockSignUpWithPassword = jest.mocked(authClient.auth.signUp);
const mockResetPasswordForEmail = jest.mocked(authClient.auth.resetPasswordForEmail);
const mockUpdateAuthUser = jest.mocked(authClient.auth.updateUser);
const mockRemoveAuthSession = jest.mocked(authClient.auth.signOut);
const mockBindLocalIntent = jest.mocked(authIntentStore.bindLocalIntent);
const mockClearAuthIntents = jest.mocked(authIntentStore.clearAll);
const mockConsumeAuthIntent = jest.mocked(authIntentStore.consume);
const mockCreateLocalIntent = jest.mocked(authIntentStore.createLocalIntent);
const mockDiscardFlowIntent = jest.mocked(authIntentStore.discardFlowIntent);
const mockDiscardLocalIntent = jest.mocked(authIntentStore.discardLocalIntent);
const mockLoadAuthIntent = jest.mocked(authIntentStore.load);
const mockSaveFlowIntent = jest.mocked(authIntentStore.saveFlowIntent);
const getAuthStorageItem = jest.spyOn(authStorage, 'getItem');
let storedFlowIds: string[] = [];
const callbackFlowId = '44444444444444444444444444444444';
const signupFlowId = '22222222222222222222222222222222';
const googleFlowId = '11111111111111111111111111111111';
const mockUser: User = {
  app_metadata: {},
  aud: 'authenticated',
  created_at: '2026-07-31T00:00:00.000Z',
  email: 'person@example.com',
  id: 'user-123',
  role: 'authenticated',
  user_metadata: {},
};
const mockSession: Session = {
  access_token: 'access-token-for-test-only',
  expires_in: 3600,
  refresh_token: 'refresh-token-for-test-only',
  token_type: 'bearer',
  user: mockUser,
};

it('binds an email change to its own verified callback without replacing the current identity', async () => {
  mockUpdateAuthUser.mockImplementation(() => {
    storedFlowIds = [...storedFlowIds, callbackFlowId];
    return Promise.resolve({ data: { user: mockUser }, error: null });
  });
  await updateEmail('new@example.com');
  expect(mockUpdateAuthUser).toHaveBeenCalledWith(
    { email: 'new@example.com' },
    {
      emailRedirectTo:
        'https://www.procuremateai.com/auth/callback?pm_intent=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
  );
  expect(mockBindLocalIntent).toHaveBeenCalledWith(
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    callbackFlowId,
  );
  expect(mockCreateLocalIntent).toHaveBeenCalledWith({
    destination: 'home',
    restartTarget: 'sign_in',
  });
});

function defaultSignOutCleanup(
  deregisterDevice: SignOutCleanup['deregisterDevice'] = {
    availability: 'unavailable',
    reason: 'not_registered',
  },
): SignOutCleanup {
  return {
    clearCaptureData: { availability: 'unavailable', reason: 'capture_not_initialized' },
    clearPendingUiState: () => Promise.resolve(),
    clearQueries: () => undefined,
    clearSnapshots: { availability: 'unavailable', reason: 'snapshots_not_initialized' },
    deregisterDevice,
  };
}

async function flushAsyncWork(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  storedFlowIds = [];
  mockSignInWithPassword.mockReset();
  mockSignInWithOAuth.mockReset();
  mockSignUpWithPassword.mockReset();
  mockResetPasswordForEmail.mockReset();
  mockUpdateAuthUser.mockReset();
  mockRemoveAuthSession.mockReset();
  openAuthSessionAsync.mockReset();
  mockBindLocalIntent.mockReset().mockResolvedValue();
  mockClearAuthIntents.mockReset().mockResolvedValue();
  mockConsumeAuthIntent.mockReset().mockResolvedValue();
  mockCreateLocalIntent.mockReset().mockResolvedValue('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  mockDiscardFlowIntent.mockReset().mockResolvedValue();
  mockDiscardLocalIntent.mockReset().mockResolvedValue();
  mockLoadAuthIntent.mockReset().mockResolvedValue(null);
  mockSaveFlowIntent.mockReset().mockResolvedValue();
  getAuthStorageItem
    .mockReset()
    .mockImplementation((key) =>
      Promise.resolve(
        key === 'sb-project-auth-token-flows-code-verifier' ? JSON.stringify(storedFlowIds) : null,
      ),
    );
  mockSignInWithPassword.mockResolvedValue({
    data: { session: mockSession, user: mockUser },
    error: null,
  });
  mockSignInWithOAuth.mockImplementation(() => {
    storedFlowIds = [...storedFlowIds, '11111111111111111111111111111111'];
    return Promise.resolve({
      data: {
        flowId: '11111111111111111111111111111111',
        provider: 'google',
        url: 'https://accounts.google.com/oauth',
      },
      error: null,
    });
  });
  mockSignUpWithPassword.mockImplementation(() => {
    storedFlowIds = [...storedFlowIds, '22222222222222222222222222222222'];
    return Promise.resolve({
      data: { session: null, user: mockUser },
      error: null,
    });
  });
  mockResetPasswordForEmail.mockImplementation(() => {
    storedFlowIds = [...storedFlowIds, '33333333333333333333333333333333'];
    return Promise.resolve({ data: {}, error: null });
  });
  mockUpdateAuthUser.mockResolvedValue({ data: { user: mockUser }, error: null });
  mockRemoveAuthSession.mockResolvedValue({ error: null });
  openAuthSessionAsync.mockResolvedValue({
    type: 'success',
    url: 'procuremate://auth/callback?code=oauth-code&sb_flow_id=11111111111111111111111111111111',
  });
});

it('creates the only native Supabase client with SecureStore-only PKCE persistence', () => {
  expect(authClient.auth).toBeDefined();
  expect(createSupabaseClient).toHaveBeenCalledWith(
    'https://project.supabase.co',
    'public-anon-key',
    {
      auth: {
        autoRefreshToken: true,
        detectSessionInUrl: false,
        flowType: 'pkce',
        experimental: { appendPkceFlowIdToRedirects: true },
        persistSession: true,
        storage: authStorage,
        storageKey: 'sb-project-auth-token',
      },
    },
  );
});

it('signs in with email and password without placing credentials in a route', async () => {
  await signIn('person@example.com', 'not-a-route-secret');

  expect(mockSignInWithPassword).toHaveBeenCalledWith({
    email: 'person@example.com',
    password: 'not-a-route-secret',
  });
});

it('binds account confirmation to the exact newly created auth-js flow', async () => {
  await expect(
    signUp({ email: 'person@example.com', fullName: 'Alex Stone', password: 'secure-pass' }),
  ).resolves.toBe('confirm_email');
  expect(mockSignUpWithPassword).toHaveBeenCalledWith({
    email: 'person@example.com',
    password: 'secure-pass',
    options: {
      data: { name: 'Alex Stone' },
      emailRedirectTo:
        'https://www.procuremateai.com/auth/callback?pm_intent=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
  });
  expect(mockBindLocalIntent).toHaveBeenCalledWith(
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '22222222222222222222222222222222',
  );
});

it('opens Google OAuth in the native auth browser with the exact return URL', async () => {
  await expect(startGoogleSignIn('home')).resolves.toBe(
    'procuremate://auth/callback?code=oauth-code&sb_flow_id=11111111111111111111111111111111',
  );
  expect(mockSignInWithOAuth).toHaveBeenCalledWith({
    provider: 'google',
    options: {
      redirectTo: 'procuremate://auth/callback',
      skipBrowserRedirect: true,
    },
  });
  expect(mockSaveFlowIntent).toHaveBeenCalledWith('11111111111111111111111111111111', {
    destination: 'home',
    restartTarget: 'sign_in',
  });
  expect(openAuthSessionAsync).toHaveBeenCalledWith(
    'https://accounts.google.com/oauth',
    'procuremate://auth/callback',
  );
});

it('discards the Google flow intent when the native browser is cancelled', async () => {
  openAuthSessionAsync.mockResolvedValue({ type: WebBrowser.WebBrowserResultType.CANCEL });

  await expect(startGoogleSignIn('home')).rejects.toThrow('Google sign-in was cancelled.');

  expect(mockDiscardFlowIntent).toHaveBeenCalledWith('11111111111111111111111111111111');
});

it('cleans only the returned Google flow when intent persistence fails', async () => {
  mockSaveFlowIntent.mockRejectedValue(new Error('secure storage unavailable'));

  await expect(startGoogleSignIn('home')).rejects.toThrow(
    'Could not start Google sign-in. Please try again.',
  );

  expect(mockDiscardFlowIntent).toHaveBeenCalledWith('11111111111111111111111111111111');
  expect(mockDiscardLocalIntent).not.toHaveBeenCalled();
  expect(openAuthSessionAsync).not.toHaveBeenCalled();
});

it('binds recovery to its exact auth-js flow without exposing whether an account exists', async () => {
  await sendRecovery('person@example.com');

  expect(mockResetPasswordForEmail).toHaveBeenCalledWith('person@example.com', {
    redirectTo:
      'https://www.procuremateai.com/auth/callback?pm_intent=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  });
  expect(mockBindLocalIntent).toHaveBeenCalledWith(
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '33333333333333333333333333333333',
  );
});

it('cleans only the provisional signup intent when the auth start fails', async () => {
  mockSignUpWithPassword.mockRejectedValue(new Error('signup start failed'));

  await expect(
    signUp({ email: 'person@example.com', fullName: 'Alex Stone', password: 'secure-pass' }),
  ).rejects.toThrow('signup start failed');

  expect(mockDiscardLocalIntent).toHaveBeenCalledWith('aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
  expect(mockDiscardFlowIntent).not.toHaveBeenCalled();
});

it('serializes overlapping Google and signup starts through exact intent binding', async () => {
  let releaseGoogle: (() => void) | undefined;
  let markGoogleStarted: (() => void) | undefined;
  const googleStarted = new Promise<void>((resolve) => {
    markGoogleStarted = resolve;
  });
  let releaseIntentSave: (() => void) | undefined;
  let markIntentSaveStarted: (() => void) | undefined;
  const intentSaveStarted = new Promise<void>((resolve) => {
    markIntentSaveStarted = resolve;
  });
  mockSaveFlowIntent.mockImplementation(() => {
    markIntentSaveStarted?.();
    return new Promise<void>((resolve) => {
      releaseIntentSave = resolve;
    });
  });
  mockSignInWithOAuth.mockImplementation(async () => {
    markGoogleStarted?.();
    await new Promise<void>((resolve) => {
      releaseGoogle = resolve;
    });
    storedFlowIds = [...storedFlowIds, '11111111111111111111111111111111'];
    return {
      data: {
        flowId: '11111111111111111111111111111111',
        provider: 'google',
        url: 'https://accounts.google.com/oauth',
      },
      error: null,
    };
  });

  const google = startGoogleSignIn('home');
  await googleStarted;
  const signup = signUp({
    email: 'person@example.com',
    fullName: 'Alex Stone',
    password: 'secure-pass',
  });
  await Promise.resolve();
  expect(mockSignUpWithPassword).not.toHaveBeenCalled();

  releaseGoogle?.();
  await intentSaveStarted;
  expect(mockSignUpWithPassword).not.toHaveBeenCalled();
  releaseIntentSave?.();
  await expect(Promise.all([google, signup])).resolves.toEqual([
    'procuremate://auth/callback?code=oauth-code&sb_flow_id=11111111111111111111111111111111',
    'confirm_email',
  ]);
  expect(mockSaveFlowIntent).toHaveBeenCalledWith('11111111111111111111111111111111', {
    destination: 'home',
    restartTarget: 'sign_in',
  });
  expect(mockBindLocalIntent).toHaveBeenCalledWith(
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '22222222222222222222222222222222',
  );
  expect(storedFlowIds).toEqual([
    '11111111111111111111111111111111',
    '22222222222222222222222222222222',
  ]);
});

it('holds an overlapping recovery start through exact intent binding before Google', async () => {
  let releaseRecovery: (() => void) | undefined;
  let markRecoveryStarted: (() => void) | undefined;
  const recoveryStarted = new Promise<void>((resolve) => {
    markRecoveryStarted = resolve;
  });
  mockResetPasswordForEmail.mockImplementation(async () => {
    markRecoveryStarted?.();
    await new Promise<void>((resolve) => {
      releaseRecovery = resolve;
    });
    storedFlowIds = [...storedFlowIds, '33333333333333333333333333333333'];
    return { data: {}, error: null };
  });
  let releaseIntentBinding: (() => void) | undefined;
  let markIntentBindingStarted: (() => void) | undefined;
  const intentBindingStarted = new Promise<void>((resolve) => {
    markIntentBindingStarted = resolve;
  });
  mockBindLocalIntent.mockImplementation(() => {
    markIntentBindingStarted?.();
    return new Promise<void>((resolve) => {
      releaseIntentBinding = resolve;
    });
  });

  const recovery = sendRecovery('person@example.com');
  await recoveryStarted;
  const google = startGoogleSignIn('home');
  await Promise.resolve();
  expect(mockSignInWithOAuth).not.toHaveBeenCalled();

  releaseRecovery?.();
  await intentBindingStarted;
  expect(mockSignInWithOAuth).not.toHaveBeenCalled();
  releaseIntentBinding?.();
  await expect(Promise.all([google, recovery])).resolves.toEqual([
    'procuremate://auth/callback?code=oauth-code&sb_flow_id=11111111111111111111111111111111',
    undefined,
  ]);
  expect(mockBindLocalIntent).toHaveBeenCalledWith(
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    '33333333333333333333333333333333',
  );
  expect(storedFlowIds).toEqual([
    '33333333333333333333333333333333',
    '11111111111111111111111111111111',
  ]);
});

it('holds callback exchange until an in-progress email flow is exactly bound', async () => {
  storedFlowIds = [callbackFlowId];
  mockLoadAuthIntent.mockResolvedValue({
    destination: 'home',
    flowId: callbackFlowId,
    restartTarget: 'sign_in',
    storageId: `flow.${callbackFlowId}`,
  });
  let releaseEmail: (() => void) | undefined;
  let markEmailStarted: (() => void) | undefined;
  const emailStarted = new Promise<void>((resolve) => {
    markEmailStarted = resolve;
  });
  mockSignUpWithPassword.mockImplementation(async () => {
    markEmailStarted?.();
    await new Promise<void>((resolve) => {
      releaseEmail = resolve;
    });
    storedFlowIds = [...storedFlowIds, signupFlowId];
    return { data: { session: null, user: mockUser }, error: null };
  });
  let releaseBinding: (() => void) | undefined;
  let markBindingStarted: (() => void) | undefined;
  const bindingStarted = new Promise<void>((resolve) => {
    markBindingStarted = resolve;
  });
  mockBindLocalIntent.mockImplementation(() => {
    markBindingStarted?.();
    return new Promise<void>((resolve) => {
      releaseBinding = resolve;
    });
  });
  const exchange = jest.fn().mockImplementation(() => {
    storedFlowIds = storedFlowIds.filter((flowId) => flowId !== callbackFlowId);
    return Promise.resolve({ error: null });
  });
  const complete = createAuthCallbackCompleter({ exchange, intents: authIntentStore });

  const signup = signUp({
    email: 'person@example.com',
    fullName: 'Alex Stone',
    password: 'secure-pass',
  });
  await emailStarted;
  const callback = complete(
    `procuremate://auth/callback?code=callback-code&sb_flow_id=${callbackFlowId}`,
  );
  await flushAsyncWork();
  const exchangedBeforeEmailReturned = exchange.mock.calls.length > 0;

  releaseEmail?.();
  await bindingStarted;
  const exchangedBeforeBinding = exchange.mock.calls.length > 0;
  releaseBinding?.();
  await expect(Promise.all([signup, callback])).resolves.toEqual([
    'confirm_email',
    { destination: 'home' },
  ]);
  expect(exchangedBeforeEmailReturned).toBe(false);
  expect(exchangedBeforeBinding).toBe(false);
  expect(storedFlowIds).toEqual([signupFlowId]);
});

it('holds an email start until callback exchange removes only its verifier', async () => {
  storedFlowIds = [callbackFlowId];
  mockLoadAuthIntent.mockResolvedValue({
    destination: 'home',
    flowId: callbackFlowId,
    restartTarget: 'sign_in',
    storageId: `flow.${callbackFlowId}`,
  });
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
          storedFlowIds = storedFlowIds.filter((flowId) => flowId !== callbackFlowId);
          resolve({ error: null });
        };
      }),
  );
  const complete = createAuthCallbackCompleter({ exchange, intents: authIntentStore });

  const callback = complete(
    `procuremate://auth/callback?code=callback-code&sb_flow_id=${callbackFlowId}`,
  );
  await exchangeStarted;
  const signup = signUp({
    email: 'person@example.com',
    fullName: 'Alex Stone',
    password: 'secure-pass',
  });
  await flushAsyncWork();
  const emailStartedBeforeExchangeSettled = mockSignUpWithPassword.mock.calls.length > 0;

  releaseExchange?.();
  await expect(Promise.all([callback, signup])).resolves.toEqual([
    { destination: 'home' },
    'confirm_email',
  ]);
  expect(emailStartedBeforeExchangeSettled).toBe(false);
  expect(mockBindLocalIntent).toHaveBeenCalledWith(
    'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    signupFlowId,
  );
  expect(storedFlowIds).toEqual([signupFlowId]);
});

it('invalidates an in-flight auth start before its deferred intent save can persist', async () => {
  const persistedIntents = new Set<string>();
  let releaseIntentSave: (() => void) | undefined;
  let markIntentSaveStarted: (() => void) | undefined;
  const intentSaveStarted = new Promise<void>((resolve) => {
    markIntentSaveStarted = resolve;
  });
  mockSaveFlowIntent.mockImplementation((flowId) => {
    markIntentSaveStarted?.();
    return new Promise<void>((resolve) => {
      releaseIntentSave = () => {
        persistedIntents.add(flowId);
        resolve();
      };
    });
  });
  mockClearAuthIntents.mockImplementation(() => {
    persistedIntents.clear();
    return Promise.resolve();
  });
  const google = startGoogleSignIn('home');
  await intentSaveStarted;
  const signout = signOut(defaultSignOutCleanup());
  const googleRejection = expect(google).rejects.toMatchObject({
    name: 'AuthSessionEndingError',
  });
  await flushAsyncWork();
  const sessionRemovedBeforeStartSettled = mockRemoveAuthSession.mock.calls.length > 0;

  releaseIntentSave?.();
  await googleRejection;
  await expect(signout).resolves.toBeUndefined();
  expect(openAuthSessionAsync).not.toHaveBeenCalled();
  expect(persistedIntents.size).toBe(0);
  expect(sessionRemovedBeforeStartSettled).toBe(false);
});

it('finishes sign-out before a concurrently requested auth start mutates storage', async () => {
  const order: string[] = [];
  let releaseDeregistration: (() => void) | undefined;
  let markDeregistrationStarted: (() => void) | undefined;
  const deregistrationStarted = new Promise<void>((resolve) => {
    markDeregistrationStarted = resolve;
  });
  mockRemoveAuthSession.mockImplementation(() => {
    order.push('session');
    return Promise.resolve({ error: null });
  });
  mockSignInWithOAuth.mockImplementation(() => {
    order.push('oauth');
    storedFlowIds = [...storedFlowIds, googleFlowId];
    return Promise.resolve({
      data: {
        flowId: googleFlowId,
        provider: 'google',
        url: 'https://accounts.google.com/oauth',
      },
      error: null,
    });
  });
  const signout = signOut(
    defaultSignOutCleanup({
      availability: 'available',
      run: () => {
        markDeregistrationStarted?.();
        return new Promise<void>((resolve) => {
          releaseDeregistration = resolve;
        });
      },
    }),
  );
  await deregistrationStarted;

  const google = startGoogleSignIn('home');
  const googleRejection = expect(google).rejects.toMatchObject({
    name: 'AuthSessionEndingError',
  });
  await flushAsyncWork();
  const authStartedDuringSignout = mockSignInWithOAuth.mock.calls.length > 0;

  releaseDeregistration?.();
  await expect(signout).resolves.toBeUndefined();
  await googleRejection;
  expect(authStartedDuringSignout).toBe(false);
  expect(order).toEqual(['session']);
});

it('fences password sign-in synchronously while capture purge is pending', async () => {
  let releaseCapturePurge: (() => void) | undefined;
  let markCapturePurgeStarted: (() => void) | undefined;
  const capturePurgeStarted = new Promise<void>((resolve) => {
    markCapturePurgeStarted = resolve;
  });
  const signout = signOut({
    ...defaultSignOutCleanup(),
    clearCaptureData: {
      availability: 'available',
      run: () => {
        markCapturePurgeStarted?.();
        return new Promise<void>((resolve) => {
          releaseCapturePurge = resolve;
        });
      },
    },
  });
  await capturePurgeStarted;

  const concurrentSignIn = signIn('person@example.com', 'not-a-route-secret');
  const signInRejection = expect(concurrentSignIn).rejects.toMatchObject({
    name: 'AuthSessionEndingError',
  });
  await flushAsyncWork();
  expect(mockSignInWithPassword).not.toHaveBeenCalled();

  releaseCapturePurge?.();
  await expect(signout).resolves.toBeUndefined();
  await signInRejection;
});

it('updates the authenticated recovery session password', async () => {
  await updatePassword('a-new-password');

  expect(mockUpdateAuthUser).toHaveBeenCalledWith({ password: 'a-new-password' });
});

it('signs out only this device, preserving web and desktop sessions', async () => {
  await signOut(defaultSignOutCleanup());

  expect(mockRemoveAuthSession).toHaveBeenCalledWith({ scope: 'local' });
});

it('runs authenticated device teardown and every local cleanup before removing the session', async () => {
  const order: string[] = [];
  mockClearAuthIntents.mockImplementation(() => {
    order.push('auth-state');
    return Promise.resolve();
  });
  mockRemoveAuthSession.mockImplementation(() => {
    order.push('session');
    return Promise.resolve({ error: null });
  });

  await signOut({
    clearCaptureData: {
      availability: 'available',
      run: () => {
        order.push('capture');
        return Promise.resolve();
      },
    },
    clearPendingUiState: () => {
      order.push('ui-state');
      return Promise.resolve();
    },
    clearQueries: () => {
      order.push('queries');
    },
    clearSnapshots: {
      availability: 'available',
      run: () => {
        order.push('snapshots');
        return Promise.resolve();
      },
    },
    deregisterDevice: {
      availability: 'available',
      run: () => {
        order.push('device');
        return Promise.resolve();
      },
    },
  });

  // Capture cancellation may settle an authorized request through refresh, so it
  // must finish before the remaining teardown takes the auth-storage mutex.
  expect(order).toEqual([
    'capture',
    'device',
    'queries',
    'snapshots',
    'auth-state',
    'ui-state',
    'session',
  ]);
  expect(mockRemoveAuthSession).toHaveBeenCalledWith({ scope: 'local' });
});
