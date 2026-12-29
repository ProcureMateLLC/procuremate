import { useLocalSearchParams, useRouter } from 'expo-router';

import { ReceivingDetailScreen } from '../../src/features/receiving/receiving-detail-screen';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function ReceivingDetailRoute() {
  const router = useRouter();
  const params = useLocalSearchParams<{ receivingId?: string | string[] }>();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;

  return (
    <ReceivingDetailScreen
      bootstrap={state.bootstrap}
      mutationsEnabled={state.status === 'ready'}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/receiving');
      }}
      receivingId={params.receivingId}
    />
  );
}
