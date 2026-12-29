'use client';

import { usePathname } from 'next/navigation';
import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { MateSearchBar } from '@/components/design/mate-search-bar';
import { NotificationBell } from '@/components/design/notification-bell';
import type { FeedItem } from '@/lib/notifications/feed';

/** Keep the last successful feed during an outage; failures are not an empty inbox. */
async function fetchNotifications(): Promise<FeedItem[]> {
  const res = await fetch('/api/notifications');
  if (!res.ok) throw new Error('Notifications unavailable');
  const body = (await res.json().catch(() => null)) as { data?: { items?: FeedItem[] } } | null;
  if (!Array.isArray(body?.data?.items)) throw new Error('Invalid notification response');
  return body.data.items;
}

/**
 * The strip above the page content: the global "Ask Argus" bar (centered) and
 * the notification bell (right).
 *
 * On the Home dashboard the Argus bar is presented as a centered hero inside the
 * page itself (see `HomeHero`), so the strip's own copy would be a second, live
 * instance of the same bar — two `pm:mate-ask` listeners, two chat hooks. We drop
 * it here on `/dashboard` and keep only the bell, so there's exactly one bar per
 * page. Every other route keeps the strip bar as before.
 */
export function AppTopstrip({ notificationScope }: { notificationScope: string }) {
  const pathname = usePathname();
  const heroBarPage = pathname === '/dashboard';
  const queryClient = useQueryClient();
  const notificationsKey = ['notifications', notificationScope] as const;

  // The bell reads the per-user notifications table (PM-350). Server state, so it goes
  // through TanStack Query rather than a prop from the shared layout — the layout is
  // one render for every route and marking-read needs a round trip either way.
  const { data: notifications } = useQuery({
    queryKey: notificationsKey,
    queryFn: fetchNotifications,
    refetchInterval: 30_000,
    refetchIntervalInBackground: true,
  });

  useEffect(() => {
    if (!notifications || !window.electronAPI?.syncNotifications) return;
    void window.electronAPI.syncNotifications(notificationScope, notifications).catch(() => {
      // The bell remains usable when system notifications are unavailable.
    });
  }, [notificationScope, notifications]);

  // Opening the bell marks the unread ones read. Optimistic so the badge clears at
  // once; reconciled on settle. A failure just leaves them unread to try again.
  const markRead = useMutation({
    mutationFn: async (ids: string[]) => {
      const response = await fetch('/api/notifications/read', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids }),
      });
      if (!response.ok) throw new Error('Could not mark notifications read');
    },
    onMutate: async (ids: string[]) => {
      await queryClient.cancelQueries({ queryKey: notificationsKey });
      const previous = queryClient.getQueryData<FeedItem[]>(notificationsKey);
      const at = new Date().toISOString();
      const set = new Set(ids);
      queryClient.setQueryData<FeedItem[]>(notificationsKey, (old = []) =>
        old.map((n) => (set.has(n.id) && n.readAt === null ? { ...n, readAt: at } : n)),
      );
      return { previous, queryKey: notificationsKey };
    },
    onError: (_error, _ids, context) => {
      if (context?.previous) queryClient.setQueryData(context.queryKey, context.previous);
    },
    onSettled: (_data, _error, _ids, context) =>
      queryClient.invalidateQueries({ queryKey: context?.queryKey ?? notificationsKey }),
  });

  return (
    <div className={`pm-topstrip ${heroBarPage ? 'is-bare' : ''}`}>
      {!heroBarPage && (
        <>
          {/* The spacer matches the bell's width so the bar stays dead-centre and
              can still stretch to full width on hover without hitting anything. */}
          <span className="pm-topstrip-spacer" aria-hidden />
          <MateSearchBar />
        </>
      )}
      <NotificationBell
        notifications={notifications ?? []}
        onOpen={(ids) => {
          if (ids.length > 0) markRead.mutate(ids);
        }}
      />
    </div>
  );
}
