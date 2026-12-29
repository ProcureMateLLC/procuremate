import { useRouter } from 'expo-router';

import { ReceivingScreen } from '../src/features/receiving/receiving-screen';
import { toRouterHref } from '../src/lib/navigation/destination';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function ReceivingRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;

  return (
    <ReceivingScreen
      bootstrap={state.bootstrap}
      online={state.status === 'ready'}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/home');
      }}
      onDeliveryPress={(receivingId) =>
        router.push(toRouterHref({ screen: 'receiving-detail', receivingId }))
      }
      onStockPress={(receivingId) =>
        router.push(toRouterHref({ screen: 'receiving-detail', receivingId }))
      }
    />
  );
}
