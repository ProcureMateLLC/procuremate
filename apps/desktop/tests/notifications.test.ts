import { describe, expect, it } from 'vitest';
import { DesktopNotificationFeed } from '../src/notification-feed';

const origin = 'https://www.procuremateai.com';
const item = (id: string, readAt: string | null = null) => ({
  id,
  title: `Request ${id}`,
  href: '/requests',
  readAt,
});

describe('desktop notification delivery', () => {
  it('silently seeds history, delivers new unread alerts once, and folds bursts', () => {
    const feed = new DesktopNotificationFeed(origin);
    expect(feed.update('org:user', [item('old')])).toBeNull();
    expect(feed.update('org:user', [item('new'), item('old')])).toEqual({
      title: 'Request new',
      href: `${origin}/requests`,
    });
    expect(feed.update('org:user', [item('new'), item('old')])).toBeNull();
    expect(feed.update('org:user', [item('a'), item('b'), item('read', 'today')])).toEqual({
      title: '2 new notifications',
      href: `${origin}/requests`,
    });
  });

  it('alerts once for the camera review notice, folds in-place updates, and re-alerts on a new id', () => {
    // The web's one review-queue notice (lib/notifications/review-notice.ts): a
    // one-card link, then new words on the same row, then a re-issue.
    const feed = new DesktopNotificationFeed(origin);
    feed.update('org:user', []);
    const card = '/inventory/review#camera-review-0f0e0d0c-0b0a-4908-8706-050403020100';
    const notice = { id: 'n-1', title: 'New item on the shelf in Supply room', href: card };
    expect(feed.update('org:user', [{ ...notice, readAt: null }])).toEqual({
      title: 'New item on the shelf in Supply room',
      href: `${origin}${card}`,
    });
    expect(
      feed.update('org:user', [
        {
          id: 'n-1',
          title: 'Camera: 3 changes to review',
          href: '/inventory/review',
          readAt: null,
        },
      ]),
    ).toBeNull();
    expect(
      feed.update('org:user', [
        {
          id: 'n-2',
          title: 'Camera: 4 changes to review',
          href: '/inventory/review',
          readAt: null,
        },
      ]),
    ).toEqual({ title: 'Camera: 4 changes to review', href: `${origin}/inventory/review` });
  });

  it('resets when the signed-in account changes and does not revive a previous account alert', () => {
    const feed = new DesktopNotificationFeed(origin);
    feed.update('a', []);
    feed.update('a', [item('new')]);
    expect(feed.update('b', [item('old')])).toBeNull();
    expect(feed.isCurrent('a')).toBe(false);
    feed.clear();
    expect(feed.isCurrent('b')).toBe(false);
  });

  it('rejects malformed batches and unsafe destinations before changing the baseline', () => {
    const feed = new DesktopNotificationFeed(origin);
    expect(() => feed.update('a', [{ ...item('bad'), href: '//evil.test' }])).toThrow();
    expect(() => feed.update('a', [{ ...item('bad'), href: '/api/admin' }])).toThrow();
    expect(() =>
      feed.update(
        'a',
        Array.from({ length: 41 }, () => item('x')),
      ),
    ).toThrow();
    expect(() => feed.update('', [])).toThrow();
    expect(feed.update('a', [item('old')])).toBeNull();
  });
});
