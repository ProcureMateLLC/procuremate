import { useLocalSearchParams, useRouter } from 'expo-router';

import { CompareStoresScreen } from '../../src/features/buy/compare-stores-screen';
import { restockCart } from '../../src/features/buy/restock-cart';
import { UnavailableRouteScreen } from '../../src/features/track/unavailable-route-screen';
import { toRouterHref } from '../../src/lib/navigation/destination';
import { goBackOrReplace } from '../../src/lib/navigation/go-back-or-replace';
import { parseRouteUuid } from '../../src/lib/navigation/route-id';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function CompareStoresRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const { itemId } = useLocalSearchParams<{ itemId?: string | string[] }>();
  const validItemId = parseRouteUuid(itemId);
  const ready = state.status === 'ready' || state.status === 'offline_cached';

  if (!ready || state.bootstrap.organization === null) return null;
  if (validItemId === null) {
    return (
      <UnavailableRouteScreen
        description="This item link is invalid. Return to Inventory and choose the item again."
        onBack={() => goBackOrReplace(router, { pathname: '/track', params: { tab: 'inventory' } })}
        title="Item unavailable"
      />
    );
  }
  const scope = {
    userId: state.bootstrap.user.id,
    organizationId: state.bootstrap.organization.id,
  };
  return (
    <CompareStoresScreen
      bootstrap={state.bootstrap}
      itemId={validItemId}
      onBack={() => goBackOrReplace(router, toRouterHref({ screen: 'item', itemId: validItemId }))}
      onUse={async (line) => {
        await restockCart.use(scope, line);
        router.push('/checkout');
      }}
    />
  );
}
