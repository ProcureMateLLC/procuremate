import { createClient } from '@supabase/supabase-js';
import * as WebBrowser from 'expo-web-browser';

import { readNativeRuntimeConfig } from '../../config/native-runtime';
import {
  authIntentStore,
  type AuthCallbackDestination,
  type AuthRestartTarget,
} from './auth-intent';
import { AuthSessionEndingError, authStorageMutationMutex } from './auth-mutex';
import { discoverNewPkceFlowId, readPkceFlowIds, storageKeyForSupabaseUrl } from './pkce-flow';
import { authStorage } from './secure-store-adapter';
import { clearSessionData, type CleanupCapability } from './session-cleanup';

const runtimeConfig = readNativeRuntimeConfig();
const authStorageKey = storageKeyForSupabaseUrl(runtimeConfig.EXPO_PUBLIC_SUPABASE_URL);

export const authClient = createClient(
  runtimeConfig.EXPO_PUBLIC_SUPABASE_URL,
  runtimeConfig.EXPO_PUBLIC_SUPABASE_ANON_KEY,
  {
    auth: {
      autoRefreshToken: true,
      detectSessionInUrl: false,
      experimental: { appendPkceFlowIdToRedirects: true },
      flowType: 'pkce',
      persistSession: true,
      storage: authStorage,
      storageKey: authStorageKey,
    },
  },
);

const nativeCallbackUrl = 'procuremate://auth/callback';
const universalCallbackUrl = 'https://www.procuremateai.com/auth/callback';

export type SignUpInput = Readonly<{
  email: string;
  fullName: string;
  password: string;
}>;

export type SignOutCleanup = Readonly<{
  clearCaptureData: CleanupCapability;
  clearPendingUiState: () => Promise<void>;
  clearQueries: () => void;
  clearSnapshots: CleanupCapability;
  deregisterDevice: CleanupCapability;
}>;

export async function signIn(email: string, password: string): Promise<void> {
  await authStorageMutationMutex.runMutationExclusive(async (guard) => {
    const { error } = await authClient.auth.signInWithPassword({ email, password });
    guard.assertCurrent();
    if (error !== null) throw error;
  });
}

export async function signUp(input: SignUpInput): Promise<'signed_in' | 'confirm_email'> {
  const { data } = await startBoundEmailFlow({
    destination: 'onboarding',
    restartTarget: 'sign_up',
    start: async (redirectTo) => {
      const response = await authClient.auth.signUp({
        email: input.email,
        password: input.password,
        options: {
          data: { name: input.fullName },
          emailRedirectTo: redirectTo,
        },
      });
      if (response.error !== null) throw response.error;
      return response;
    },
  });
  return data.session === null ? 'confirm_email' : 'signed_in';
}

export async function startGoogleSignIn(destination: 'home' | 'onboarding'): Promise<string> {
  const { flowId, url } = await authStorageMutationMutex.runMutationExclusive(async (guard) => {
    const { data, error } = await authClient.auth.signInWithOAuth({
      provider: 'google',
      options: {
        redirectTo: nativeCallbackUrl,
        skipBrowserRedirect: true,
      },
    });

    if (error !== null || typeof data.url !== 'string' || typeof data.flowId !== 'string') {
      throw new Error('Could not start Google sign-in. Please try again.');
    }
    guard.assertCurrent();

    try {
      await authIntentStore.saveFlowIntent(data.flowId, {
        destination,
        restartTarget: destination === 'home' ? 'sign_in' : 'sign_up',
      });
      guard.assertCurrent();
    } catch (error) {
      if (error instanceof AuthSessionEndingError) throw error;
      if (guard.isCurrent()) await authIntentStore.discardFlowIntent(data.flowId);
      throw new Error('Could not start Google sign-in. Please try again.');
    }

    return { flowId: data.flowId, url: data.url };
  });

  try {
    const result = await WebBrowser.openAuthSessionAsync(url, nativeCallbackUrl);
    if (result.type !== 'success') {
      throw new Error('Google sign-in was cancelled.');
    }
    return result.url;
  } catch (error) {
    try {
      await authStorageMutationMutex.runMutationExclusive(() =>
        authIntentStore.discardFlowIntent(flowId),
      );
    } catch (cleanupError) {
      if (!(cleanupError instanceof AuthSessionEndingError)) throw cleanupError;
    }
    throw error;
  }
}

export async function sendRecovery(email: string): Promise<void> {
  try {
    await startBoundEmailFlow({
      destination: 'reset_password',
      restartTarget: 'recovery',
      start: async (redirectTo) => {
        const response = await authClient.auth.resetPasswordForEmail(email, { redirectTo });
        if (response.error !== null) throw response.error;
        return response;
      },
    });
  } catch (error) {
    if (error instanceof AuthSessionEndingError) throw error;
    throw new Error('Could not send a reset link. Please try again.');
  }
}

export async function updatePassword(password: string): Promise<void> {
  try {
    await authStorageMutationMutex.runMutationExclusive(async (guard) => {
      const { error } = await authClient.auth.updateUser({ password });
      guard.assertCurrent();
      if (error !== null) throw error;
    });
  } catch (error) {
    if (error instanceof AuthSessionEndingError) throw error;
    throw new Error('Could not update your password. Please try again.');
  }
}

export async function updateEmail(email: string): Promise<void> {
  try {
    await startBoundEmailFlow({
      destination: 'home',
      restartTarget: 'sign_in',
      start: async (emailRedirectTo) => {
        const response = await authClient.auth.updateUser({ email }, { emailRedirectTo });
        if (response.error !== null) throw response.error;
        return response;
      },
    });
  } catch (error) {
    if (error instanceof AuthSessionEndingError) throw error;
    throw new Error('Could not start the email change. Try again.');
  }
}

export async function signOut({
  clearCaptureData,
  clearPendingUiState,
  clearQueries,
  clearSnapshots,
  deregisterDevice,
}: SignOutCleanup): Promise<void> {
  await clearSessionData({
    clearCaptureData,
    clearPendingAuthState: () => authIntentStore.clearAll(),
    clearPendingUiState,
    clearQueries,
    clearSnapshots,
    deregisterDevice,
    removeSession: async () => {
      const { error } = await authClient.auth.signOut({ scope: 'local' });
      if (error !== null) throw error;
    },
  });
}

async function startBoundEmailFlow<T>({
  destination,
  restartTarget,
  start,
}: Readonly<{
  destination: AuthCallbackDestination;
  restartTarget: AuthRestartTarget;
  start: (redirectTo: string) => Promise<T>;
}>): Promise<T> {
  return authStorageMutationMutex.runMutationExclusive(async (guard) => {
    const before = await readPkceFlowIds(authStorage, authStorageKey);
    guard.assertCurrent();
    const intentId = await authIntentStore.createLocalIntent({ destination, restartTarget });
    guard.assertCurrent();
    try {
      const result = await start(`${universalCallbackUrl}?pm_intent=${intentId}`);
      guard.assertCurrent();
      const after = await readPkceFlowIds(authStorage, authStorageKey);
      guard.assertCurrent();
      await authIntentStore.bindLocalIntent(intentId, discoverNewPkceFlowId(before, after));
      guard.assertCurrent();
      return result;
    } catch (error) {
      if (guard.isCurrent()) await authIntentStore.discardLocalIntent(intentId);
      throw error;
    }
  });
}
