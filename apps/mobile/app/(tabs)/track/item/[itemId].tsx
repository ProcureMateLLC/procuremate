import { useLocalSearchParams, useRouter } from 'expo-router';

import { ItemDetailScreen } from '../../../../src/features/inventory/item-detail-screen';
import { UnavailableRouteScreen } from '../../../../src/features/track/unavailable-route-screen';
import { toRouterHref } from '../../../../src/lib/navigation/destination';
import { goBackOrReplace } from '../../../../src/lib/navigation/go-back-or-replace';
import { encodeRouteUuid, parseRouteUuid } from '../../../../src/lib/navigation/route-id';
import { useSessionBootstrap } from '../../../../src/providers/session-bootstrap-provider';

export default function ItemRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const { itemId } = useLocalSearchParams<{ itemId?: string | string[] }>();
  const validItemId = parseRouteUuid(itemId);
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  const onBack = () =>
    goBackOrReplace(router, { pathname: '/track', params: { tab: 'inventory' } });

  if (!ready || state.bootstrap.organization === null) return null;
  if (validItemId === null) {
    return (
      <UnavailableRouteScreen
        description="This item link is invalid. Return to Inventory and choose the item again."
        onBack={onBack}
        title="Item unavailable"
      />
    );
  }
  return (
    <ItemDetailScreen
      bootstrap={state.bootstrap}
      itemId={validItemId}
      // A pre-filled draft the person can edit before tapping Send (PM-542).
      onAskArgus={(query) => router.push({ pathname: '/argus', params: { query } })}
      onBack={onBack}
      onBuyPress={() => router.push(toRouterHref({ screen: 'buy', filter: 'buy' }))}
      onComparePress={() => router.push({ pathname: `/compare/${encodeRouteUuid(validItemId)}` })}
      onMovePress={() => router.push(toRouterHref({ screen: 'buy', filter: 'move' }))}
      onTimelinePress={() => router.push(toRouterHref({ screen: 'timeline' }))}
    />
  );
}
