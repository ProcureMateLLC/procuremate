/**
 * IO shell for the bell (PM-350): read a user's own notifications and shape them
 * into the FeedItem[] the pure feed builder already knows how to fold.
 *
 * RLS is authoritative; explicit user and org filters are defense in depth and make
 * the tenant boundary visible at this IO seam.
 */
import type { Database } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { FeedItem, NotificationKind } from '@/lib/notifications/feed';

type Sb = Pick<SupabaseClient<Database>, 'from'>;

export interface NotificationQueryTarget {
  kind: NotificationKind;
  href: string;
  /**
   * Also match `href#<fragmentPrefix>…` — the review notice links to one card that
   * way. The projection still checks the whole value before mapping it.
   */
  fragmentPrefix?: string;
  /**
   * Match every href that starts with `href` — the low-stock notice links one
   * product's cart or item, so its exact value varies. The projection still maps
   * only hrefs it recognises.
   */
  prefix?: true;
}

interface NotificationQueryOptions {
  cursor?: { createdAt: string; id: string };
  limit?: number;
  targets?: readonly NotificationQueryTarget[];
}

export interface UnreadNotificationState {
  count: number;
  ids: string[];
}

export const NOTIFICATION_KINDS: readonly NotificationKind[] = [
  'request_asked',
  'request_answered',
  'low_stock',
  'needs_review',
  'camera_offline',
];

/** How many rows to pull. The feed caps display at 20; a little headroom keeps the
 *  fold projection useful. The authoritative unread count is loaded separately. */
const READ_LIMIT = 40;
const UNREAD_ID_LIMIT = 200;

export async function loadNotifications(
  sb: Sb,
  organizationId: string,
  userId: string,
  options: NotificationQueryOptions = {},
): Promise<FeedItem[]> {
  const { cursor, limit = READ_LIMIT, targets } = options;
  let query = sb
    .from('notifications')
    .select('id, kind, title, context, href, created_at, read_at, collapse_key')
    .eq('organization_id', organizationId)
    .eq('user_id', userId)
    .in('kind', NOTIFICATION_KINDS);
  if (targets !== undefined) query = query.or(exactTargetFilter(targets));
  if (cursor !== undefined) {
    query = query.or(
      `created_at.lt.${cursor.createdAt},and(created_at.eq.${cursor.createdAt},id.lt.${cursor.id})`,
    );
  }
  const { data, error } = await query
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit);
  if (error) throw new Error(error.message);
  return (data ?? []).map(toFeedItem);
}

export async function loadNotificationById(
  sb: Sb,
  organizationId: string,
  userId: string,
  notificationId: string,
): Promise<FeedItem | null> {
  const { data, error } = await sb
    .from('notifications')
    .select('id, kind, title, context, href, created_at, read_at, collapse_key')
    .eq('organization_id', organizationId)
    .eq('user_id', userId)
    .eq('id', notificationId)
    .in('kind', NOTIFICATION_KINDS)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data === null ? null : toFeedItem(data);
}

export async function loadUnreadNotificationCount(
  sb: Sb,
  organizationId: string,
  userId: string,
  targets?: readonly NotificationQueryTarget[],
): Promise<number> {
  let query = sb
    .from('notifications')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', organizationId)
    .eq('user_id', userId)
    .in('kind', NOTIFICATION_KINDS)
    .is('read_at', null);
  if (targets !== undefined) query = query.or(exactTargetFilter(targets));
  const { count, error } = await query;
  if (error) throw new Error(error.message);
  return count ?? 0;
}

export async function loadUnreadNotificationState(
  sb: Sb,
  organizationId: string,
  userId: string,
  targets: readonly NotificationQueryTarget[],
): Promise<UnreadNotificationState> {
  const { count, data, error } = await sb
    .from('notifications')
    .select('id', { count: 'exact' })
    .eq('organization_id', organizationId)
    .eq('user_id', userId)
    .in('kind', NOTIFICATION_KINDS)
    .is('read_at', null)
    .or(exactTargetFilter(targets))
    .order('created_at', { ascending: false })
    .limit(UNREAD_ID_LIMIT);
  if (error) throw new Error(error.message);
  return { count: count ?? 0, ids: (data ?? []).map((row) => row.id) };
}

function exactTargetFilter(targets: readonly NotificationQueryTarget[]): string {
  if (targets.length === 0) throw new Error('At least one notification target is required');
  return targets
    .map(({ href, kind, fragmentPrefix, prefix }) =>
      prefix
        ? `and(kind.eq.${kind},href.like.${href}*)`
        : fragmentPrefix === undefined
          ? `and(kind.eq.${kind},href.eq.${href})`
          : `and(kind.eq.${kind},or(href.eq.${href},href.like.${href}#${fragmentPrefix}*))`,
    )
    .join(',');
}

function toFeedItem(row: {
  id: string;
  kind: string;
  title: string;
  context: string | null;
  href: string;
  created_at: string;
  read_at: string | null;
  collapse_key: string | null;
}): FeedItem {
  return {
    id: row.id,
    // The database query allowlists this value before this mapper runs.
    kind: row.kind as NotificationKind,
    title: row.title,
    context: row.context ?? undefined,
    href: row.href,
    createdAt: row.created_at,
    readAt: row.read_at,
    collapseKey: row.collapse_key ?? undefined,
  };
}
