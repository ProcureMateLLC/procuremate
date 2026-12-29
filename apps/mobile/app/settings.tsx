import * as WebBrowser from 'expo-web-browser';
import { useRouter } from 'expo-router';
import { useQuery } from '@tanstack/react-query';

import { SettingsScreen } from '../src/features/settings/settings-screen';
import { signOut } from '../src/lib/auth/client';
import { goBackOrReplace } from '../src/lib/navigation/go-back-or-replace';
import { useMobileRuntime } from '../src/providers/app-providers';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';
import { loadBilling } from '../src/lib/api/billing';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../src/lib/query/query-key';

export default function SettingsRoute() {
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  const bootstrap = ready ? state.bootstrap : null;
  if (bootstrap?.organization === null || bootstrap?.organization === undefined) return null;
  return <ReadySettingsRoute bootstrap={bootstrap} online={state.status === 'ready'} />;
}

function ReadySettingsRoute({
  bootstrap,
  online,
}: Readonly<{ bootstrap: ReadyMobileBootstrap; online: boolean }>) {
  const router = useRouter();
  const runtime = useMobileRuntime();
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  const billing = useQuery({
    queryKey: mobileProductQueryKey(scope, 'billing'),
    queryFn: ({ signal }) => loadBilling({ signal }),
    enabled: online && bootstrap.role !== 'staff',
  });
  return (
    <SettingsScreen
      dataSource={online ? 'live' : 'offline_copy'}
      identity={bootstrap}
      billing={billing.data}
      billingStale={!online || billing.isError}
      onOpenBilling={() => router.push('/billing')}
      onOpenProfile={() => router.push('/profile')}
      onOpenUsage={() => router.push('/ai-usage')}
      onOpenTeam={() => router.push('/team')}
      lastSyncAt={bootstrap.serverTime}
      onBack={() => goBackOrReplace(router, '/more')}
      onClearCache={() =>
        runtime === null
          ? Promise.reject(new Error('Downloaded data is unavailable'))
          : runtime.clearLocalCache(scope)
      }
      onOpenHelp={() => router.push('/help')}
      onDeleteAccount={() => router.push('/account-deletion')}
      onOpenLegal={(url) => WebBrowser.openBrowserAsync(url).then(() => undefined)}
      onOpenNotificationRules={() => router.push('/notification-rules')}
      onOpenWorkspace={() => router.push('/workspace')}
      onSignOut={() =>
        runtime === null
          ? Promise.reject(new Error('Secure sign out is unavailable'))
          : signOut(
              runtime.createSignOutCleanup(scope, {
                pushEnabled: bootstrap.capabilities.push_ios,
              }),
            )
      }
      role={bootstrap.role}
    />
  );
}
