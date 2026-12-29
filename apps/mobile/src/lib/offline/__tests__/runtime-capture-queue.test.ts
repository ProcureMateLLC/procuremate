import AsyncStorage from '@react-native-async-storage/async-storage';

import { purgeRuntimeCaptureScope, startRuntimeCaptureQueue } from '../runtime-capture-queue';

const mockUploadCapture = jest.fn();
const mockRemoveSubscription = jest.fn();
let mockConnectivityListener: ((value: { status: 'online' | 'offline' }) => void) | undefined;

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(),
    removeItem: jest.fn().mockResolvedValue(undefined),
    setItem: jest.fn().mockResolvedValue(undefined),
  },
}));
jest.mock('../../api/upload', () => ({ uploadCapture: mockUploadCapture }));
jest.mock('../../device/network', () => ({
  getConnectivity: jest.fn().mockResolvedValue({ status: 'online' }),
  observeConnectivity: jest.fn((listener) => {
    mockConnectivityListener = listener;
    return { remove: mockRemoveSubscription };
  }),
}));
jest.mock('../capture-files', () => ({
  createDefaultCaptureFileStore: () => ({
    isManaged: jest.fn().mockReturnValue(false),
    persist: jest.fn(),
    purgeScope: jest.fn().mockResolvedValue(undefined),
    remove: jest.fn().mockResolvedValue(undefined),
  }),
}));

const mockStorage = jest.mocked(AsyncStorage);

const scope = {
  organizationId: '11111111-1111-4111-8111-111111111111',
  userId: '22222222-2222-4222-8222-222222222222',
} as const;

it('cancels a pending runtime start before exact-scope purge can return', async () => {
  let releaseInitialStorageRead: (() => void) | undefined;
  const initialStorageRead = new Promise<null>((resolve) => {
    releaseInitialStorageRead = () => resolve(null);
  });
  mockStorage.getItem.mockReturnValueOnce(initialStorageRead).mockResolvedValue(null);

  const startup = startRuntimeCaptureQueue(scope);
  const startupOutcomePromise = startup.then(
    () => 'started' as const,
    () => 'cancelled' as const,
  );
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  expect(mockStorage.getItem).toHaveBeenCalledTimes(1);
  const purge = purgeRuntimeCaptureScope(scope);
  await Promise.resolve();
  const removedWhileStartupWasPending = mockRemoveSubscription.mock.calls.length;

  releaseInitialStorageRead?.();
  await expect(purge).resolves.toBeUndefined();
  const startupOutcome = await startupOutcomePromise;
  mockConnectivityListener?.({ status: 'online' });
  await Promise.resolve();

  expect(removedWhileStartupWasPending).toBe(1);
  expect(startupOutcome).toBe('cancelled');
  expect(mockRemoveSubscription).toHaveBeenCalledTimes(1);
  expect(mockUploadCapture).not.toHaveBeenCalled();
});
