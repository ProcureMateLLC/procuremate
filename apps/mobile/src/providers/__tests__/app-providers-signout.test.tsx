import { render, screen } from '@testing-library/react-native';
import { Text } from 'react-native';

import { restockCart } from '../../features/buy/restock-cart';
import { mobileSnapshotStore } from '../../lib/offline/runtime-snapshots';
import { AppProviders, useMobileRuntime } from '../app-providers';

jest.mock('expo-font', () => ({
  useFonts: jest.fn(() => [true, null]),
}));

jest.mock('expo-splash-screen', () => ({
  hideAsync: jest.fn(() => Promise.resolve(undefined)),
  preventAutoHideAsync: jest.fn(() => Promise.resolve(true)),
}));

jest.mock('react-native-gesture-handler', () => {
  const { View } = jest.requireActual('react-native');
  return { GestureHandlerRootView: View };
});

jest.mock('react-native-safe-area-context', () => {
  const { View } = jest.requireActual('react-native');
  return { SafeAreaProvider: View };
});

jest.mock('../../lib/offline/runtime-snapshots', () => ({
  mobileSnapshotStore: { clearScope: jest.fn(() => Promise.resolve()) },
}));

jest.mock('../../features/buy/restock-cart', () => ({
  restockCart: { clear: jest.fn(() => Promise.resolve()) },
}));

const scope = { userId: 'user-1', organizationId: 'org-1' } as const;

async function renderRuntime() {
  const seen: { runtime: ReturnType<typeof useMobileRuntime> } = { runtime: null };
  function Probe() {
    seen.runtime = useMobileRuntime();
    return <Text>Native app content</Text>;
  }
  await render(
    <AppProviders>
      <Probe />
    </AppProviders>,
  );
  await screen.findByText('Native app content');
  const { runtime } = seen;
  if (runtime === null) throw new Error('The mobile runtime was not provided');
  return runtime;
}

beforeEach(() => {
  jest.mocked(restockCart.clear).mockClear();
  jest.mocked(mobileSnapshotStore.clearScope).mockClear();
});

// The Restock cart names the workspace's products, stores and prices; signing
// out of a shared handheld must not leave it behind.
it("clears the signed-out workspace's Restock cart with its snapshots at sign-out", async () => {
  const runtime = await renderRuntime();

  const cleanup = runtime.createSignOutCleanup(scope);
  if (cleanup.clearSnapshots.availability !== 'available') {
    throw new Error('Sign-out must clear the scoped local data');
  }
  await cleanup.clearSnapshots.run();

  expect(mobileSnapshotStore.clearScope).toHaveBeenCalledWith(scope);
  expect(restockCart.clear).toHaveBeenCalledWith(scope);
});

// The cart is the person's own choice of stores, not a downloaded copy.
it('keeps the Restock cart when the person clears downloaded data', async () => {
  const runtime = await renderRuntime();

  await runtime.clearLocalCache(scope);

  expect(mobileSnapshotStore.clearScope).toHaveBeenCalledWith(scope);
  expect(restockCart.clear).not.toHaveBeenCalled();
});
