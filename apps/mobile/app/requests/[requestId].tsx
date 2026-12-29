import { useLocalSearchParams, useRouter } from 'expo-router';

import { RequestDetailScreen } from '../../src/features/requests/request-detail-screen';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function RequestDetailRoute() {
  const router = useRouter();
  const { requestId } = useLocalSearchParams<{ requestId?: string | string[] }>();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;

  return (
    <RequestDetailScreen
      bootstrap={state.bootstrap}
      mutationsEnabled={state.status === 'ready'}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/requests');
      }}
      requestId={requestId}
    />
  );
}
