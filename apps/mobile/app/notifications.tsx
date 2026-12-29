import type { MobileNotificationAction } from '@procuremate/shared-types';
import { useRouter } from 'expo-router';

import { NotificationsScreen } from '../src/features/notifications/notifications-screen';
import { mobileWebHandoff } from '../src/lib/api/web-handoff';
import { toRouterHref } from '../src/lib/navigation/destination';
import { useSessionBootstrap } from '../src/providers/session-bootstrap-provider';

export default function NotificationsRoute() {
  const router = useRouter();
  const { state } = useSessionBootstrap();
  const ready = state.status === 'ready' || state.status === 'offline_cached';
  if (!ready || state.bootstrap.organization === null) return null;
  const webHandoffAvailable = state.status === 'ready' && state.bootstrap.capabilities.web_handoff;

  const openAction = (action: MobileNotificationAction) => {
    if (action.kind === 'native') {
      router.push(toRouterHref(action.destination));
      return;
    }
    if (!webHandoffAvailable) return;
    return mobileWebHandoff.open(action.destination);
  };

  return (
    <NotificationsScreen
      bootstrap={state.bootstrap}
      mutationsEnabled={state.status === 'ready'}
      onAction={openAction}
      onBack={() => {
        if (router.canGoBack()) router.back();
        else router.replace('/home');
      }}
      webHandoffAvailable={webHandoffAvailable}
    />
  );
}
