import type { MobileNotificationsPage } from '@procuremate/shared-types';

export function markNotificationPageRead(
  page: MobileNotificationsPage,
  ids: string[],
  readAt: string,
): MobileNotificationsPage {
  const target = new Set(ids);
  const markItem = (
    item: Extract<MobileNotificationsPage['rows'][number], { type: 'item' }>['item'],
  ) => (target.has(item.id) && item.readAt === null ? { ...item, readAt } : item);
  return {
    ...page,
    rows: page.rows.map((row) =>
      row.type === 'item' ? { ...row, item: markItem(row.item) } : row,
    ),
    unread: Math.max(0, page.unread - target.size),
    unreadIds: page.unreadIds.filter((id) => !target.has(id)),
  };
}
