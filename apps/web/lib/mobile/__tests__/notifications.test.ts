import { describe, expect, it } from 'vitest';

import type { FeedItem, NotificationKind } from '@/lib/notifications/feed';
import {
  buildMobileNotificationDetail,
  buildMobileNotifications,
  mobileNotificationTargets,
} from '@/lib/mobile/notifications';

const REQUEST_ID = '11111111-1111-4111-8111-111111111111';

function notification(
  id: string,
  kind: NotificationKind,
  href: string,
  overrides: Partial<FeedItem> = {},
): FeedItem {
  return {
    id,
    kind,
    title: `${kind} notice`,
    context: 'Clinic · Main',
    href,
    createdAt: '2026-08-01T12:00:00.000Z',
    readAt: null,
    ...overrides,
  };
}

describe('buildMobileNotifications', () => {
  it.each([
    ['request_asked', '/requests', { kind: 'native', destination: { screen: 'requests' } }],
    ['request_answered', '/requests', { kind: 'native', destination: { screen: 'requests' } }],
    [
      'low_stock',
      '/inventory',
      { kind: 'native', destination: { screen: 'track', filter: 'inventory' } },
    ],
    // The live low-stock notice links one product's cart (owners and managers who can
    // use Restock) or its item (everyone else), or the lists; the phone opens Buy or
    // Track, never the stored href.
    [
      'low_stock',
      '/buy?q=Listerine&cart=name%3Alisterine',
      { kind: 'native', destination: { screen: 'buy', filter: 'buy' } },
    ],
    [
      'low_stock',
      '/buy?filter=reorder',
      { kind: 'native', destination: { screen: 'buy', filter: 'buy' } },
    ],
    [
      'low_stock',
      `/inventory/${REQUEST_ID}`,
      { kind: 'native', destination: { screen: 'track', filter: 'inventory' } },
    ],
    [
      'low_stock',
      '/inventory?view=list&tab=low',
      { kind: 'native', destination: { screen: 'track', filter: 'inventory' } },
    ],
    [
      'needs_review',
      '/inventory/review',
      { kind: 'native', destination: { screen: 'track', filter: 'needs_review' } },
    ],
    [
      'needs_review',
      `/inventory/review#camera-review-${REQUEST_ID}`,
      { kind: 'native', destination: { screen: 'track', filter: 'needs_review' } },
    ],
    ['camera_offline', '/camera', { kind: 'web_handoff', destination: 'camera' }],
  ] as const)('maps %s %s to one exact action', (kind, href, action) => {
    const result = buildMobileNotifications([notification('notice-1', kind, href)], 1, {
      allowCameraHandoff: true,
    });

    expect(result.rows[0]).toMatchObject({
      type: 'item',
      item: { action },
    });
  });

  it.each([
    ['request_asked', 'https://evil.example/requests'],
    ['request_answered', '//evil.example/requests'],
    ['request_asked', `/requests/${REQUEST_ID}`],
    ['low_stock', '/inventory/review'],
    ['low_stock', `/inventory/${REQUEST_ID}/edit`],
    ['low_stock', '/inventory?view=list&tab=low&next=https://evil.example'],
    ['low_stock', '/buyer'],
    ['needs_review', '/inventory?tab=needs_review&next=https://evil.example'],
    ['needs_review', '/inventory/review#camera-review-not-a-card'],
    ['needs_review', `/inventory/review#camera-review-${REQUEST_ID}/../settings`],
    ['low_stock', `/inventory/review#camera-review-${REQUEST_ID}`],
    ['camera_offline', '/camera/../../settings'],
    ['request_asked', `/requests/${REQUEST_ID}%2fextra`],
    ['request_answered', '/activity'],
    ['request_asked', '__proto__'],
    ['request_asked', 'constructor'],
    ['request_asked', 'toString'],
  ] as const)('omits unsafe or mismatched %s href %s without exposing it', (kind, href) => {
    const result = buildMobileNotifications([notification('notice-1', kind, href)], 1, {
      allowCameraHandoff: true,
    });

    expect(result.rows).toEqual([]);
    expect(result.unreadIds).toEqual(['notice-1']);
    expect(JSON.stringify(result)).not.toContain(href);
  });

  it('omits a camera handoff when the authenticated role cannot open it', () => {
    const result = buildMobileNotifications(
      [notification('notice-1', 'camera_offline', '/camera')],
      1,
      { allowCameraHandoff: false },
    );

    expect(result.rows).toEqual([]);
    expect(result.unreadIds).toEqual(['notice-1']);
  });

  it('preserves folding while sending an ask fold to the Requests list', () => {
    const items = Array.from({ length: 6 }, (_, index) =>
      notification(`notice-${index}`, 'request_asked', '/requests', {
        collapseKey: 'ask:room-1',
        createdAt: `2026-08-01T${String(12 - index).padStart(2, '0')}:00:00.000Z`,
      }),
    );

    const result = buildMobileNotifications(items, 6, { allowCameraHandoff: true });

    expect(result.rows.filter((row) => row.type === 'item')).toHaveLength(3);
    expect(result.rows.find((row) => row.type === 'more')).toEqual({
      type: 'more',
      collapseKey: 'ask:room-1',
      count: 3,
      action: { kind: 'native', destination: { screen: 'requests' } },
    });
  });

  it('keeps the unread count authoritative across read rows and the display cap', () => {
    const items = Array.from({ length: 25 }, (_, index) =>
      notification(`notice-${index}`, 'low_stock', '/inventory', {
        collapseKey: undefined,
        createdAt: `2026-08-${String(index + 1).padStart(2, '0')}T12:00:00.000Z`,
        readAt: index < 4 ? '2026-08-01T13:00:00.000Z' : null,
      }),
    );

    const unreadIds = Array.from({ length: 52 }, (_, index) => `unread-${index}`);
    const result = buildMobileNotifications(items, 52, { allowCameraHandoff: true }, unreadIds);

    expect(result.rows).toHaveLength(25);
    expect(result.unread).toBe(52);
    expect(result.unreadIds).toEqual(unreadIds);
  });
});

describe('mobileNotificationTargets', () => {
  it('asks the database for every low-stock link shape the phone can open', () => {
    const targets = mobileNotificationTargets({ allowCameraHandoff: false }).filter(
      (target) => target.kind === 'low_stock',
    );
    expect(targets).toEqual([
      { kind: 'low_stock', href: '/buy?', prefix: true },
      { kind: 'low_stock', href: '/inventory' },
      { kind: 'low_stock', href: '/inventory?view=list&tab=low' },
      { kind: 'low_stock', href: '/inventory/', prefix: true },
    ]);
  });

  it('asks the database for the review notice with or without its card anchor', () => {
    expect(mobileNotificationTargets({ allowCameraHandoff: false })).toContainEqual({
      kind: 'needs_review',
      href: '/inventory/review',
      fragmentPrefix: 'camera-review-',
    });
  });
});

describe('buildMobileNotificationDetail', () => {
  it('projects one source-backed notification without exposing its href', () => {
    const detail = buildMobileNotificationDetail(
      notification('notice-1', 'low_stock', '/inventory'),
      { allowCameraHandoff: true },
    );

    expect(detail).toMatchObject({
      item: {
        id: 'notice-1',
        action: { kind: 'native', destination: { screen: 'track', filter: 'inventory' } },
      },
    });
    expect(JSON.stringify(detail)).not.toContain('/inventory');
  });

  it('rejects a source-backed record without a supported exact action', () => {
    expect(
      buildMobileNotificationDetail(notification('notice-1', 'low_stock', 'https://evil.example'), {
        allowCameraHandoff: true,
      }),
    ).toBeNull();
  });
});
