import { useLocalSearchParams, useRouter } from 'expo-router';

import { isRequestListStatus } from '../src/features/requests/presentation';
import { RequestsScreen } from '../src/features/requests/requests-screen';
import { toRouterHref } from '../src/lib/navigation/destination';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function RequestsRoute() {
  const router = useRouter();
  const params = useLocalSearchParams<{ query?: string | string[]; status?: string | string[] }>();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;

  const query = typeof params.query === 'string' ? params.query : '';
  const status = isRequestListStatus(params.status) ? params.status : 'all';

  return (
    <RequestsScreen
      bootstrap={state.bootstrap}
      filters={{ query, status }}
      mutationsEnabled={state.status === 'ready'}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/more');
      }}
      onFiltersChange={(filters) =>
        router.setParams({
          query: filters.query.trim().length === 0 ? undefined : filters.query,
          status: filters.status === 'all' ? undefined : filters.status,
        })
      }
      onRequestPress={(requestId) => router.push(toRouterHref({ screen: 'request', requestId }))}
    />
  );
}
