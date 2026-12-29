import { useRouter } from 'expo-router';

import { ReviewScreen } from '../../../../src/features/review/review-screen';
import { toRouterHref } from '../../../../src/lib/navigation/destination';
import { goBackOrReplace } from '../../../../src/lib/navigation/go-back-or-replace';
import { useSessionBootstrap } from '../../../../src/providers/session-bootstrap-provider';

export default function ReviewRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';

  if (!ready || state.bootstrap.organization === null) return null;
  return (
    <ReviewScreen
      bootstrap={state.bootstrap}
      onBack={() => goBackOrReplace(router, { pathname: '/track', params: { tab: 'inventory' } })}
      onOpenItem={(itemId) => router.push(toRouterHref({ screen: 'item', itemId }))}
    />
  );
}
