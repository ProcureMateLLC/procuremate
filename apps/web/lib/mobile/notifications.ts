import type {
  MobileNotificationAction,
  MobileNotificationDetail,
  MobileNotificationFeedRow,
  MobileNotificationItem,
  MobileNotificationsPage,
} from '@procuremate/shared-types';

import {
  buildNotificationFeed,
  type FeedItem,
  type NotificationKind,
} from '@/lib/notifications/feed';
import type { NotificationQueryTarget } from '@/lib/notifications/feed-load';
import { LOW_STOCK_ITEM_LIST_HREF } from '@/lib/inventory/low-stock-notice';
import {
  REVIEW_CARD_ANCHOR_PREFIX,
  REVIEW_QUEUE_HREF,
  isReviewQueueHref,
} from '@/lib/notifications/review-notice';

type ProjectionOptions = Readonly<{ allowCameraHandoff: boolean }>;

/** One item's page, the low-stock notice's link for people who cannot use Restock. */
const INVENTORY_ITEM_HREF =
  /^\/inventory\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const MOBILE_NOTIFICATION_ACTIONS: readonly Readonly<{
  kind: NotificationKind;
  href: string;
  /** The review notice may link to one card (`/inventory/review#camera-review-<id>`);
   *  the phone opens its review list either way. */
  cardAnchors?: true;
  /** Any href starting with `href` and, when given, matching `shape`: the low-stock
   *  notice links one product's cart or item, so its exact value varies; the phone
   *  opens the same screen for all of them. */
  prefix?: true;
  shape?: RegExp;
  action: MobileNotificationAction;
}>[] = [
  {
    kind: 'request_asked',
    href: '/requests',
    action: { kind: 'native', destination: { screen: 'requests' } },
  },
  {
    kind: 'request_answered',
    href: '/requests',
    action: { kind: 'native', destination: { screen: 'requests' } },
  },
  // The live low-stock notice (refreshLowStockNotice): owners and managers who can use
  // Restock get `/buy?…` (one product's cart line, or the list), everyone else an item
  // or Inventory's Low tab (`/inventory…`). The phone's Buy and Track screens.
  {
    kind: 'low_stock',
    href: '/buy?',
    prefix: true,
    action: { kind: 'native', destination: { screen: 'buy', filter: 'buy' } },
  },
  ...['/inventory', LOW_STOCK_ITEM_LIST_HREF].map((href) => ({
    kind: 'low_stock' as const,
    href,
    action: {
      kind: 'native' as const,
      destination: { screen: 'track' as const, filter: 'inventory' as const },
    },
  })),
  {
    kind: 'low_stock',
    href: '/inventory/',
    prefix: true,
    shape: INVENTORY_ITEM_HREF,
    action: {
      kind: 'native',
      destination: { screen: 'track', filter: 'inventory' },
    },
  },
  {
    kind: 'needs_review',
    href: REVIEW_QUEUE_HREF,
    cardAnchors: true,
    action: {
      kind: 'native',
      destination: { screen: 'track', filter: 'needs_review' },
    },
  },
  {
    kind: 'camera_offline',
    href: '/camera',
    action: { kind: 'web_handoff', destination: 'camera' },
  },
];

export function mobileNotificationTargets(options: ProjectionOptions): NotificationQueryTarget[] {
  return MOBILE_NOTIFICATION_ACTIONS.filter(
    (entry) => entry.kind !== 'camera_offline' || options.allowCameraHandoff,
  ).map(({ href, kind, cardAnchors, prefix }) =>
    cardAnchors
      ? { href, kind, fragmentPrefix: REVIEW_CARD_ANCHOR_PREFIX }
      : prefix
        ? { href, kind, prefix }
        : { href, kind },
  );
}

/** Maps only exact server-owned kind/path pairs. Stored hrefs never cross the mobile boundary. */
function mobileNotificationAction(
  kind: NotificationKind,
  href: string,
  options: ProjectionOptions,
): MobileNotificationAction | null {
  return (
    MOBILE_NOTIFICATION_ACTIONS.find(
      (entry) =>
        entry.kind === kind &&
        (entry.href === href ||
          (entry.prefix === true &&
            href.startsWith(entry.href) &&
            (entry.shape === undefined || entry.shape.test(href))) ||
          (entry.cardAnchors === true && isReviewQueueHref(href))) &&
        (kind !== 'camera_offline' || options.allowCameraHandoff),
    )?.action ?? null
  );
}

export function buildMobileNotifications(
  sourceItems: FeedItem[],
  exactUnread: number,
  options: ProjectionOptions,
  unreadIds = sourceItems.filter((item) => item.readAt === null).map((item) => item.id),
  nextCursor: MobileNotificationsPage['nextCursor'] = null,
): MobileNotificationsPage {
  const actionById = new Map<string, MobileNotificationAction>();
  const supported = sourceItems.filter((item) => {
    const action = mobileNotificationAction(item.kind, item.href, options);
    if (action === null) return false;
    actionById.set(item.id, action);
    return true;
  });
  const feed = buildNotificationFeed(supported, { max: supported.length });
  const items = [...supported]
    .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
    .map((item) => toMobileItem(item, requiredAction(actionById, item.id)));
  const itemById = new Map(items.map((item) => [item.id, item]));
  const rows: MobileNotificationFeedRow[] = feed.rows.map((row) => {
    if (row.type === 'item') {
      return { type: 'item', item: requiredItem(itemById, row.item.id) };
    }

    const source = supported.find(
      (item) => item.collapseKey === row.collapseKey && item.href === row.href,
    );
    if (source === undefined) {
      throw new Error(`Notification fold ${row.collapseKey} has no source item`);
    }
    return {
      type: 'more',
      collapseKey: row.collapseKey,
      count: row.count,
      action: requiredAction(actionById, source.id),
    };
  });

  return {
    rows,
    unread: exactUnread,
    unreadIds,
    nextCursor,
  };
}

export function buildMobileNotificationDetail(
  source: FeedItem,
  options: ProjectionOptions,
): MobileNotificationDetail | null {
  const action = mobileNotificationAction(source.kind, source.href, options);
  return action === null ? null : { item: toMobileItem(source, action) };
}

function toMobileItem(item: FeedItem, action: MobileNotificationAction): MobileNotificationItem {
  return {
    id: item.id,
    kind: item.kind,
    title: item.title,
    context: item.context ?? null,
    createdAt: item.createdAt,
    readAt: item.readAt,
    action,
  };
}

function requiredAction(
  actions: ReadonlyMap<string, MobileNotificationAction>,
  id: string,
): MobileNotificationAction {
  const action = actions.get(id);
  if (action === undefined) throw new Error(`Notification ${id} has no mobile action`);
  return action;
}

function requiredItem(
  items: ReadonlyMap<string, MobileNotificationItem>,
  id: string,
): MobileNotificationItem {
  const item = items.get(id);
  if (item === undefined) throw new Error(`Notification ${id} has no mobile item`);
  return item;
}
