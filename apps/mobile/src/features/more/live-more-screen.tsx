import { useQuery } from '@tanstack/react-query';
import type { ComponentProps } from 'react';

import { loadNotifications } from '../../lib/api/notifications';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';
import { MoreScreen } from './more-screen';

type LiveMoreScreenProps = Omit<ComponentProps<typeof MoreScreen>, 'notificationUnreadCount'> &
  Readonly<{ bootstrap: ReadyMobileBootstrap }>;

export function LiveMoreScreen({ bootstrap, ...props }: LiveMoreScreenProps) {
  const notificationsQuery = useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'notifications',
    ),
    queryFn: ({ signal }) => loadNotifications({ signal }),
    refetchOnWindowFocus: 'always',
  });

  return (
    <MoreScreen
      {...props}
      identity={bootstrap}
      displayName={bootstrap.user.displayName ?? bootstrap.user.email}
      notificationUnreadCount={notificationsQuery.data?.unread ?? bootstrap.unreadNotifications}
    />
  );
}
