import type { MobileNotificationAction } from '@procuremate/shared-types';
import { useLocalSearchParams, useRouter } from 'expo-router';

import { NotificationResolverScreen } from '../../src/features/notifications/notification-resolver-screen';
import { mobileWebHandoff } from '../../src/lib/api/web-handoff';
import { toRouterHref } from '../../src/lib/navigation/destination';
import { useSessionBootstrap } from '../../src/providers/session-bootstrap-provider';

export default function NotificationResolverRoute() {
  const router = useRouter();
  const { notificationId } = useLocalSearchParams<{
    notificationId?: string | string[];
  }>();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;
  const webHandoffAvailable = state.status === 'ready' && state.bootstrap.capabilities.web_handoff;

  const resolveAction = async (action: MobileNotificationAction) => {
    if (action.kind === 'native') {
      router.replace(toRouterHref(action.destination));
      return;
    }
    if (!webHandoffAvailable) return;
    await mobileWebHandoff.open(action.destination);
    router.replace('/notifications');
  };

  return (
    <NotificationResolverScreen
      bootstrap={state.bootstrap}
      mutationsEnabled={state.status === 'ready'}
      notificationId={notificationId}
      onBack={() => router.replace('/notifications')}
      onResolve={resolveAction}
      webHandoffAvailable={webHandoffAvailable}
    />
  );
}
