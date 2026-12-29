import * as SecureStore from 'expo-secure-store';

import { authStorageMutationMutex } from '../auth-mutex';
import { authStorage } from '../secure-store-adapter';
import { clearSessionData, unavailableCleanup } from '../session-cleanup';

jest.mock('expo-secure-store', () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  deleteItemAsync: jest.fn(),
  getItemAsync: jest.fn(),
  setItemAsync: jest.fn(),
}));

const getItemAsync = jest.mocked(SecureStore.getItemAsync);
const setItemAsync = jest.mocked(SecureStore.setItemAsync);
const deleteItemAsync = jest.mocked(SecureStore.deleteItemAsync);

beforeEach(() => {
  getItemAsync.mockReset();
  setItemAsync.mockReset();
  deleteItemAsync.mockReset();
});

it('reads auth values only from native secure storage', async () => {
  getItemAsync.mockResolvedValue('stored-session');

  await expect(authStorage.getItem('auth-key')).resolves.toBe('stored-session');
  expect(getItemAsync).toHaveBeenCalledWith('auth-key');
});

it('writes auth values with device-only keychain protection', async () => {
  await authStorage.setItem('auth-key', 'session-value');

  expect(setItemAsync).toHaveBeenCalledWith('auth-key', 'session-value', {
    keychainAccessible: 'AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY',
  });
});

it('settles and rejects an auth write before the teardown fence reopens', async () => {
  let releaseWrite: (() => void) | undefined;
  setItemAsync.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        releaseWrite = resolve;
      }),
  );
  deleteItemAsync.mockResolvedValueOnce();
  const write = authStorage.setItem('auth-key', 'stale-session');
  const teardown = authStorageMutationMutex.beginTeardown();
  let teardownEntered = false;
  const teardownOperation = teardown.runExclusive(() => {
    teardownEntered = true;
    return Promise.resolve();
  });
  const writeRejection = expect(write).rejects.toMatchObject({
    name: 'AuthSessionEndingError',
  });
  await Promise.resolve();
  expect(teardownEntered).toBe(false);

  releaseWrite?.();
  await writeRejection;
  await teardownOperation;
  expect(deleteItemAsync).not.toHaveBeenCalled();
  await teardown.finish();
});

it('preserves a pre-fence native write when capture purge rejects before teardown', async () => {
  let nativeValue: string | null = 'existing-session';
  let releaseWrite: (() => void) | undefined;
  let writeCount = 0;
  setItemAsync.mockImplementation((_key, value) => {
    writeCount += 1;
    if (writeCount === 1) {
      return new Promise<void>((resolve) => {
        releaseWrite = () => {
          nativeValue = value;
          resolve();
        };
      });
    }
    nativeValue = value;
    return Promise.resolve();
  });
  deleteItemAsync.mockImplementation(() => {
    nativeValue = null;
    return Promise.resolve();
  });
  getItemAsync.mockImplementation(() => Promise.resolve(nativeValue));
  const staleWrite = authStorage.setItem('auth-key', 'refreshed-session');
  let signOutSettled = false;
  const signout = clearSessionData({
    clearCaptureData: {
      availability: 'available',
      run: () => Promise.reject(new Error('capture purge failed')),
    },
    clearPendingAuthState: () => Promise.resolve(),
    clearPendingUiState: () => Promise.resolve(),
    clearQueries: () => undefined,
    clearSnapshots: unavailableCleanup('not_needed'),
    deregisterDevice: unavailableCleanup('not_needed'),
    removeSession: async () => authStorage.removeItem('auth-key'),
  });
  const signoutRejection = expect(signout).rejects.toThrow('capture purge failed');
  void signout
    .finally(() => {
      signOutSettled = true;
    })
    .catch(() => undefined);
  await Promise.resolve();
  await Promise.resolve();
  const settledBeforeNativeWrite = signOutSettled;
  const writeDuringTeardown = await Promise.resolve(
    authStorage.setItem('auth-key', 'too-early-session'),
  ).then(
    () => 'resolved',
    (error: unknown) => (error instanceof Error ? error.name : 'unknown'),
  );

  releaseWrite?.();
  await expect(staleWrite).rejects.toMatchObject({ name: 'AuthSessionEndingError' });
  await signoutRejection;
  const valueAfterAbort = await authStorage.getItem('auth-key');
  await authStorage.setItem('auth-key', 'fresh-session');

  expect(settledBeforeNativeWrite).toBe(false);
  expect(writeDuringTeardown).toBe('AuthSessionEndingError');
  expect(valueAfterAbort).toBe('refreshed-session');
  await expect(authStorage.getItem('auth-key')).resolves.toBe('fresh-session');
  expect(deleteItemAsync).not.toHaveBeenCalled();
});

it('settles a pre-fence native write before successful teardown removes the session', async () => {
  let nativeValue: string | null = 'existing-session';
  let releaseWrite: (() => void) | undefined;
  setItemAsync.mockImplementationOnce(
    (_key, value) =>
      new Promise<void>((resolve) => {
        releaseWrite = () => {
          nativeValue = value;
          resolve();
        };
      }),
  );
  deleteItemAsync.mockImplementation(() => {
    nativeValue = null;
    return Promise.resolve();
  });
  getItemAsync.mockImplementation(() => Promise.resolve(nativeValue));
  const staleWrite = authStorage.setItem('auth-key', 'refreshed-session');
  let signOutSettled = false;
  const signout = clearSessionData({
    clearCaptureData: { availability: 'available', run: () => Promise.resolve() },
    clearPendingAuthState: () => Promise.resolve(),
    clearPendingUiState: () => Promise.resolve(),
    clearQueries: () => undefined,
    clearSnapshots: unavailableCleanup('not_needed'),
    deregisterDevice: unavailableCleanup('not_needed'),
    removeSession: async () => authStorage.removeItem('auth-key'),
  });
  void signout.finally(() => {
    signOutSettled = true;
  });
  await Promise.resolve();
  await Promise.resolve();
  const settledBeforeNativeWrite = signOutSettled;

  releaseWrite?.();
  await expect(staleWrite).rejects.toMatchObject({ name: 'AuthSessionEndingError' });
  await expect(signout).resolves.toBeUndefined();

  expect(settledBeforeNativeWrite).toBe(false);
  await expect(authStorage.getItem('auth-key')).resolves.toBeNull();
  expect(deleteItemAsync).toHaveBeenCalledTimes(1);
});

it('removes auth values from native secure storage', async () => {
  await authStorage.removeItem('auth-key');

  expect(deleteItemAsync).toHaveBeenCalledWith('auth-key');
});
