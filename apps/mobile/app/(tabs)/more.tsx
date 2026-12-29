import { useRouter } from 'expo-router';

import { LiveMoreScreen } from '../../src/features/more/live-more-screen';
import type { ReadyMobileBootstrap } from '../../src/lib/query/query-key';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function MoreRoute() {
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  const bootstrap = ready ? state.bootstrap : null;
  if (bootstrap?.organization === null || bootstrap?.organization === undefined) return null;

  return <ReadyMoreRoute bootstrap={bootstrap} />;
}

function ReadyMoreRoute({
  bootstrap,
}: Readonly<{
  bootstrap: ReadyMobileBootstrap;
}>) {
  const router = useRouter();
  return (
    <LiveMoreScreen
      bootstrap={bootstrap}
      onBillingPress={bootstrap.role !== 'staff' ? () => router.push('/billing') : undefined}
      onHelpPress={() => router.push('/help')}
      onNotificationsPress={() => router.push('/notifications')}
      onProfilePress={() => router.push('/profile')}
      onSettingsPress={() => router.push('/settings')}
      onActivityPress={() => router.push('/timeline')}
    />
  );
}
