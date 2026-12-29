import { describe, it, expect } from 'vitest';
import { buildNotificationFeed, unreadCount, PER_SOURCE_LIMIT, type FeedItem } from '../feed';

const NOW = new Date('2026-07-15T12:00:00.000Z');
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000).toISOString();

const item = (o: Partial<FeedItem> & Pick<FeedItem, 'id'>): FeedItem => ({
  kind: 'request_asked',
  title: 'Alex Stone asked for Nitrile Gloves × 12',
  context: 'Harbor House',
  href: '/requests',
  createdAt: hoursAgo(1),
  readAt: null,
  collapseKey: 'request_asked:harbor',
  ...o,
});

describe('unreadCount', () => {
  it('counts what nobody has looked at', () => {
    expect(
      unreadCount([item({ id: 'a' }), item({ id: 'b', readAt: hoursAgo(0.5) }), item({ id: 'c' })]),
    ).toBe(2);
  });

  it('is zero when everything has been seen', () => {
    expect(unreadCount([item({ id: 'a', readAt: hoursAgo(1) })])).toBe(0);
  });

  it('is zero on an empty feed — nothing to shout about', () => {
    expect(unreadCount([])).toBe(0);
  });
});

describe('buildNotificationFeed', () => {
  it('puts the newest first', () => {
    const { rows } = buildNotificationFeed(
      [
        item({ id: 'old', createdAt: hoursAgo(9), collapseKey: 'a' }),
        item({ id: 'new', createdAt: hoursAgo(1), collapseKey: 'b' }),
      ],
      { now: NOW },
    );
    expect(rows.map((r) => (r.type === 'item' ? r.item.id : 'more'))).toEqual(['new', 'old']);
  });

  it('does not reorder around what you have read — moving things is disorienting', () => {
    // Read/unread is a style, not a sort. Otherwise opening the panel rearranges
    // itself under the reader's eyes.
    const { rows } = buildNotificationFeed(
      [
        item({
          id: 'read-recent',
          createdAt: hoursAgo(1),
          readAt: hoursAgo(0.5),
          collapseKey: 'a',
        }),
        item({ id: 'unread-old', createdAt: hoursAgo(9), collapseKey: 'b' }),
      ],
      { now: NOW },
    );
    expect(rows[0]?.type === 'item' && rows[0].item.id).toBe('read-recent');
  });

  it('names the person rather than counting tickets', () => {
    const { rows } = buildNotificationFeed([item({ id: 'a' })], { now: NOW });
    expect(rows[0]?.type === 'item' && rows[0].item.title).toContain('Alex Stone');
  });

  it('folds a pile from one place into a single line', () => {
    const many = Array.from({ length: 7 }, (_, i) =>
      item({ id: `r${i}`, createdAt: hoursAgo(i + 1), collapseKey: 'request_asked:harbor' }),
    );
    const { rows } = buildNotificationFeed(many, { now: NOW });

    const shown = rows.filter((r) => r.type === 'item');
    const more = rows.find((r) => r.type === 'more');
    expect(shown).toHaveLength(PER_SOURCE_LIMIT);
    expect(more?.type === 'more' && more.count).toBe(7 - PER_SOURCE_LIMIT);
  });

  it('sends the fold somewhere useful — a count you cannot act on is noise', () => {
    const many = Array.from({ length: 7 }, (_, i) =>
      item({ id: `r${i}`, createdAt: hoursAgo(i + 1), href: '/requests' }),
    );
    const { rows } = buildNotificationFeed(many, { now: NOW });
    const more = rows.find((r) => r.type === 'more');
    expect(more?.type === 'more' && more.href).toBe('/requests');
  });

  it('does not fold different places together', () => {
    const { rows } = buildNotificationFeed(
      [
        item({ id: 'h1', collapseKey: 'request_asked:harbor' }),
        item({ id: 'h2', collapseKey: 'request_asked:harbor' }),
        item({ id: 'd1', collapseKey: 'request_asked:maple' }),
      ],
      { now: NOW },
    );
    expect(rows.filter((r) => r.type === 'item')).toHaveLength(3);
    expect(rows.some((r) => r.type === 'more')).toBe(false);
  });

  it('does not fold what it cannot group', () => {
    const loose = Array.from({ length: 5 }, (_, i) =>
      item({ id: `x${i}`, createdAt: hoursAgo(i + 1), collapseKey: undefined }),
    );
    const { rows } = buildNotificationFeed(loose, { now: NOW });
    expect(rows.filter((r) => r.type === 'item')).toHaveLength(5);
  });

  it('caps the panel so it stays readable', () => {
    const many = Array.from({ length: 40 }, (_, i) =>
      item({ id: `x${i}`, createdAt: hoursAgo(i + 1), collapseKey: undefined }),
    );
    const { rows } = buildNotificationFeed(many, { now: NOW, max: 20 });
    expect(rows).toHaveLength(20);
  });

  it('reports unread across the whole feed, not just what fits', () => {
    // The badge must not lie because the panel is capped.
    const many = Array.from({ length: 30 }, (_, i) =>
      item({ id: `x${i}`, createdAt: hoursAgo(i + 1), collapseKey: undefined }),
    );
    const { unread } = buildNotificationFeed(many, { now: NOW, max: 5 });
    expect(unread).toBe(30);
  });

  it('is quiet when there is nothing', () => {
    const { rows, unread } = buildNotificationFeed([], { now: NOW });
    expect(rows).toEqual([]);
    expect(unread).toBe(0);
  });

  it('carries every kind, not just requests', () => {
    const { rows } = buildNotificationFeed(
      [
        item({ id: 'a', kind: 'low_stock', collapseKey: 'low' }),
        item({ id: 'b', kind: 'needs_review', collapseKey: 'rev' }),
        item({ id: 'c', kind: 'camera_offline', collapseKey: 'cam' }),
        item({ id: 'd', kind: 'request_asked', collapseKey: 'req' }),
      ],
      { now: NOW },
    );
    expect(rows).toHaveLength(4);
  });
});
