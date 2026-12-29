import * as Network from 'expo-network';

export type Connectivity = {
  status: 'online' | 'offline' | 'unknown';
  connectionType: string;
};

function normalizeConnectivity(state: Network.NetworkState): Connectivity {
  const status =
    state.isConnected === false || state.isInternetReachable === false
      ? 'offline'
      : state.isConnected === true && state.isInternetReachable === true
        ? 'online'
        : 'unknown';

  return {
    status,
    connectionType: (state.type ?? Network.NetworkStateType.UNKNOWN).toLowerCase(),
  };
}

export async function getConnectivity(): Promise<Connectivity> {
  return normalizeConnectivity(await Network.getNetworkStateAsync());
}

export function observeConnectivity(listener: (connectivity: Connectivity) => void): {
  remove(): void;
} {
  return Network.addNetworkStateListener((state) => listener(normalizeConnectivity(state)));
}
