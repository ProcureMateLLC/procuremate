import { authStorageMutationMutex, type AuthMutex } from './auth-mutex';
import type { MobileProductQueryScope } from '../query/query-key';

export type CleanupCapability =
  | Readonly<{ availability: 'available'; run: () => Promise<void> }>
  | Readonly<{ availability: 'unavailable'; reason: string }>;

export type SessionCleanupDependencies = Readonly<{
  clearCaptureData: CleanupCapability;
  clearPendingAuthState: () => Promise<void>;
  clearPendingUiState: () => Promise<void>;
  clearQueries: () => void;
  clearSnapshots: CleanupCapability;
  deregisterDevice: CleanupCapability;
  removeSession: () => Promise<void>;
}>;

export function unavailableCleanup(reason: string): CleanupCapability {
  if (reason.trim() === '') throw new Error('Unavailable cleanup requires a reason');
  return { availability: 'unavailable', reason };
}

export function createRuntimeSignOutCleanup({
  clearCaptureData,
  clearPendingUiState,
  clearQueries,
  clearSnapshots,
  deregisterDevice,
  scope,
}: Readonly<{
  clearCaptureData: (scope: MobileProductQueryScope) => Promise<void>;
  clearPendingUiState: () => Promise<void>;
  clearQueries: () => void;
  clearSnapshots: (scope: MobileProductQueryScope) => Promise<void>;
  deregisterDevice?: () => Promise<void>;
  scope: MobileProductQueryScope;
}>) {
  return {
    clearCaptureData: {
      availability: 'available' as const,
      run: () => clearCaptureData(scope),
    },
    clearPendingUiState,
    clearQueries,
    clearSnapshots: {
      availability: 'available' as const,
      run: () => clearSnapshots(scope),
    },
    deregisterDevice:
      deregisterDevice === undefined
        ? unavailableCleanup('device_registration_not_available')
        : { availability: 'available' as const, run: deregisterDevice },
  };
}

/**
 * Device deregistration runs while authenticated. Every tenant-data surface is then
 * cleared before removing the secure session. Any failure preserves the session so
 * the authenticated teardown can be retried.
 */
export async function clearSessionData(
  {
    clearCaptureData,
    clearPendingAuthState,
    clearPendingUiState,
    clearQueries,
    clearSnapshots,
    deregisterDevice,
    removeSession,
  }: SessionCleanupDependencies,
  storageMutation: AuthMutex = authStorageMutationMutex,
): Promise<void> {
  const teardown = storageMutation.beginTeardown();
  // Capture teardown can cancel an authorized signing request that is waiting to refresh.
  // Run it before taking the auth mutex so queue cancellation and refresh cannot deadlock.
  try {
    await runIfAvailable(clearCaptureData);
    await teardown.runExclusive(async () => {
      await runIfAvailable(deregisterDevice);
      clearQueries();
      await runIfAvailable(clearSnapshots);
      await clearPendingAuthState();
      await clearPendingUiState();
      await removeSession();
    });
  } finally {
    await teardown.finish();
  }
}

async function runIfAvailable(capability: CleanupCapability): Promise<void> {
  if (capability.availability === 'available') await capability.run();
}
