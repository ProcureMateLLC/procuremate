import type {
  MobileNotificationAction,
  MobileNotificationDetail,
  MobileNotificationFeedRow,
  MobileNotificationItem,
  MobileNotificationReadReceipt,
  MobileNotificationsPage,
  MobileNotificationSummary,
} from '@procuremate/shared-types';
import { z } from 'zod';

import { encodeRouteUuid } from '../navigation/route-id';
import { apiRequest, type ApiClient } from './client';
import { mobileDestinationSchema } from './mobile-destination-schema';
import type { MobileReadOptions } from './read-options';

type NotificationsClient = Pick<ApiClient, 'get' | 'request'>;
type NotificationOptions = Readonly<{
  client?: NotificationsClient;
  signal?: AbortSignal;
}>;
type NotificationReadOptions = MobileReadOptions &
  Readonly<{ cursor?: { createdAt: string; id: string } }>;

const unreadNotificationSourceSchema = z.object({
  unreadNotifications: z.number().int().nonnegative(),
});
const notificationKindSchema = z.enum([
  'request_asked',
  'request_answered',
  'low_stock',
  'needs_review',
  'camera_offline',
]);
const nativeActionSchema = z
  .object({ kind: z.literal('native'), destination: mobileDestinationSchema })
  .strict();
const webHandoffActionSchema = z
  .object({ kind: z.literal('web_handoff'), destination: z.literal('camera') })
  .strict();
const notificationActionSchema: z.ZodType<MobileNotificationAction> = z.discriminatedUnion('kind', [
  nativeActionSchema,
  webHandoffActionSchema,
]);

const mobileNotificationItemSchema: z.ZodType<MobileNotificationItem> = z
  .object({
    id: z.string().uuid(),
    kind: notificationKindSchema,
    title: z.string().trim().min(1),
    context: z.string().trim().min(1).nullable(),
    createdAt: z.string().datetime({ offset: true }),
    readAt: z.string().datetime({ offset: true }).nullable(),
    action: notificationActionSchema,
  })
  .strict();

const notificationFeedRowSchema: z.ZodType<MobileNotificationFeedRow> = z.discriminatedUnion(
  'type',
  [
    z.object({ type: z.literal('item'), item: mobileNotificationItemSchema }).strict(),
    z
      .object({
        type: z.literal('more'),
        collapseKey: z.string().min(1),
        count: z.number().int().positive(),
        action: notificationActionSchema,
      })
      .strict(),
  ],
);

const mobileNotificationsPageSchema: z.ZodType<MobileNotificationsPage> = z
  .object({
    rows: z.array(notificationFeedRowSchema),
    unread: z.number().int().nonnegative(),
    unreadIds: z.array(z.string().uuid()).max(200),
    nextCursor: z
      .object({ createdAt: z.string().datetime({ offset: true }), id: z.string().uuid() })
      .strict()
      .nullable(),
  })
  .strict();

const mobileNotificationDetailSchema: z.ZodType<MobileNotificationDetail> = z
  .object({ item: mobileNotificationItemSchema })
  .strict();

const readReceiptSchema: z.ZodType<MobileNotificationReadReceipt> = z
  .object({ updated: z.number().int().nonnegative() })
  .strict();
const notificationIdsSchema = z.array(z.string().uuid()).min(1).max(200);

export function loadNotifications({
  client = defaultNotificationsClient,
  cursor,
  signal,
}: NotificationReadOptions = {}): Promise<MobileNotificationsPage> {
  const search = new URLSearchParams();
  if (cursor !== undefined) {
    search.set('before', cursor.createdAt);
    search.set('beforeId', cursor.id);
  }
  const suffix = cursor === undefined ? '' : `?${search.toString()}`;
  return client.get(`/api/mobile/notifications${suffix}`, mobileNotificationsPageSchema, {
    signal,
  });
}

export function loadNotificationDetail(
  notificationId: string,
  { client = defaultNotificationsClient, signal }: MobileReadOptions = {},
): Promise<MobileNotificationDetail> {
  return client.get(
    `/api/mobile/notifications/${encodeRouteUuid(notificationId)}`,
    mobileNotificationDetailSchema,
    { signal },
  );
}

export function markNotificationsRead(
  ids: string[],
  { client = defaultNotificationsClient, signal }: NotificationOptions = {},
): Promise<MobileNotificationReadReceipt> {
  const validatedIds = notificationIdsSchema.parse(ids);
  const uniqueIds = [...new Set(validatedIds)];
  return client.request('/api/mobile/notifications/read', readReceiptSchema, {
    body: { ids: uniqueIds },
    method: 'POST',
    signal,
  });
}

export function loadNotificationSummary(source: {
  unreadNotifications: number;
}): MobileNotificationSummary {
  const { unreadNotifications } = unreadNotificationSourceSchema.parse(source);
  return { unreadCount: unreadNotifications };
}

const defaultNotificationsClient: NotificationsClient = {
  get: (path, schema, options) => apiRequest(path, schema, options),
  request: (path, schema, options) => apiRequest(path, schema, options),
};
