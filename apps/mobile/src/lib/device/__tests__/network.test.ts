import * as Network from 'expo-network';

import { getConnectivity, observeConnectivity } from '../network';

jest.mock('expo-network', () => ({
  getNetworkStateAsync: jest.fn(),
  addNetworkStateListener: jest.fn(),
  NetworkStateType: {
    NONE: 'NONE',
    UNKNOWN: 'UNKNOWN',
    CELLULAR: 'CELLULAR',
    WIFI: 'WIFI',
  },
}));

const getNetworkState = jest.mocked(Network.getNetworkStateAsync);
const addNetworkStateListener = jest.mocked(Network.addNetworkStateListener);

beforeEach(() => {
  jest.clearAllMocks();
});

it.each([
  [
    {
      type: Network.NetworkStateType.WIFI,
      isConnected: true,
      isInternetReachable: true,
    },
    { status: 'online', connectionType: 'wifi' },
  ],
  [
    {
      type: Network.NetworkStateType.CELLULAR,
      isConnected: true,
      isInternetReachable: false,
    },
    { status: 'offline', connectionType: 'cellular' },
  ],
  [
    {
      type: Network.NetworkStateType.UNKNOWN,
      isConnected: true,
      isInternetReachable: undefined,
    },
    { status: 'unknown', connectionType: 'unknown' },
  ],
] as const)('normalizes the current native connectivity state', async (native, expected) => {
  getNetworkState.mockResolvedValue(native);

  await expect(getConnectivity()).resolves.toEqual(expected);
});

it('delivers offline-to-online transitions and preserves native unsubscribe', () => {
  let nativeListener: ((state: Network.NetworkState) => void) | undefined;
  const remove = jest.fn();
  addNetworkStateListener.mockImplementation((listener) => {
    nativeListener = listener;
    return { remove };
  });
  const listener = jest.fn();

  const subscription = observeConnectivity(listener);
  nativeListener?.({
    type: Network.NetworkStateType.NONE,
    isConnected: false,
    isInternetReachable: false,
  });
  nativeListener?.({
    type: Network.NetworkStateType.WIFI,
    isConnected: true,
    isInternetReachable: true,
  });
  subscription.remove();

  expect(listener).toHaveBeenNthCalledWith(1, {
    status: 'offline',
    connectionType: 'none',
  });
  expect(listener).toHaveBeenNthCalledWith(2, {
    status: 'online',
    connectionType: 'wifi',
  });
  expect(remove).toHaveBeenCalledTimes(1);
});
