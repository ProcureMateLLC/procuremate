import { useLocalSearchParams, useRouter } from 'expo-router';
import { useCallback, useEffect } from 'react';

import { parseBuyParams, replaceBuyParams } from '../../src/features/buy/buy-params';
import { BuyScreen } from '../../src/features/buy/buy-screen';
import { useRestockCart } from '../../src/features/buy/restock-cart';
import { toRouterHref } from '../../src/lib/navigation/destination';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function BuyRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const searchParams: Record<string, string | string[] | undefined> = useLocalSearchParams();
  const params = parseBuyParams(searchParams);
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  const cartLines = useRestockCart(
    ready && state.bootstrap.organization !== null
      ? { userId: state.bootstrap.user.id, organizationId: state.bootstrap.organization.id }
      : null,
  );
  const changeTab = useCallback(
    (tab: 'buy' | 'move' | 'orders') => replaceBuyParams(router, tab),
    [router],
  );

  useEffect(() => {
    if (ready && state.bootstrap.organization !== null && params === null) {
      router.replace('/home');
    }
  }, [params, ready, router, state]);

  if (!ready || state.bootstrap.organization === null || params === null) return null;
  // Only owners and managers place orders, so only they see the order being put together.
  const canOrder = state.bootstrap.role !== 'staff';
  return (
    <BuyScreen
      bootstrap={state.bootstrap}
      cartCount={canOrder ? cartLines.length : 0}
      initialTab={params.tab}
      key={params.tab ?? 'explore'}
      mutationsEnabled={state.status === 'ready'}
      onCartPress={canOrder ? () => router.push('/checkout') : undefined}
      onItemPress={(itemId) => router.push(toRouterHref({ screen: 'item', itemId }))}
      onExplore={() => router.replace('/buy')}
      onTabChange={changeTab}
    />
  );
}
