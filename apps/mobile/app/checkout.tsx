import { useRouter } from 'expo-router';

import { CheckoutScreen } from '../src/features/buy/checkout-screen';
import { restockCart, useRestockCart } from '../src/features/buy/restock-cart';
import { toRouterHref } from '../src/lib/navigation/destination';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function CheckoutRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  const scope =
    ready && state.bootstrap.organization !== null
      ? { userId: state.bootstrap.user.id, organizationId: state.bootstrap.organization.id }
      : null;
  const lines = useRestockCart(scope);

  if (!ready || state.bootstrap.organization === null || scope === null) return null;
  return (
    <CheckoutScreen
      bootstrap={state.bootstrap}
      lines={lines}
      onBack={() => goBackOrReplace(router, { pathname: '/buy' })}
      onRemove={(itemIds) => restockCart.remove(scope, itemIds)}
      onSetPacks={(itemId, packs) => restockCart.setPacks(scope, itemId, packs)}
      onViewOrders={() => router.push(toRouterHref({ screen: 'buy', filter: 'orders' }))}
    />
  );
}
