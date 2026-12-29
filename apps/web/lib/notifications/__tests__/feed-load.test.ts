import { describe, expect, it, vi } from 'vitest';

import {
  loadNotifications,
  loadNotificationById,
  loadUnreadNotificationCount,
  loadUnreadNotificationState,
  NOTIFICATION_KINDS,
} from '@/lib/notifications/feed-load';

function feedClient(rows: unknown[], error: { message: string } | null = null) {
  const calls: unknown[][] = [];
  const chain = {
    select: vi.fn((...args: unknown[]) => {
      calls.push(['select', ...args]);
      return chain;
    }),
    eq: vi.fn((...args: unknown[]) => {
      calls.push(['eq', ...args]);
      return chain;
    }),
    in: vi.fn((...args: unknown[]) => {
      calls.push(['in', ...args]);
      return chain;
    }),
    or: vi.fn((...args: unknown[]) => {
      calls.push(['or', ...args]);
      return chain;
    }),
    is: vi.fn((...args: unknown[]) => {
      calls.push(['is', ...args]);
      return chain;
    }),
    order: vi.fn((...args: unknown[]) => {
      calls.push(['order', ...args]);
      return chain;
    }),
    limit: vi.fn((...args: unknown[]) => {
      calls.push(['limit', ...args]);
      return Promise.resolve({ data: rows, error });
    }),
  };
  return { sb: { from: vi.fn(() => chain) }, calls };
}

function countClient(count: number | null, error: { message: string } | null = null) {
  const calls: unknown[][] = [];
  const result = Promise.resolve({ count, error });
  const chain = {
    select: vi.fn((...args: unknown[]) => {
      calls.push(['select', ...args]);
      return chain;
    }),
    eq: vi.fn((...args: unknown[]) => {
      calls.push(['eq', ...args]);
      return chain;
    }),
    in: vi.fn((...args: unknown[]) => {
      calls.push(['in', ...args]);
      return chain;
    }),
    or: vi.fn((...args: unknown[]) => {
      calls.push(['or', ...args]);
      return chain;
    }),
    is: vi.fn((...args: unknown[]) => {
      calls.push(['is', ...args]);
      return result;
    }),
  };
  return { sb: { from: vi.fn(() => chain) }, calls };
}

function detailClient(row: unknown, error: { message: string } | null = null) {
  const calls: unknown[][] = [];
  const chain: Record<string, unknown> = {};
  const record =
    (name: string) =>
    (...args: unknown[]) => {
      calls.push([name, ...args]);
      return chain;
    };
  chain.select = record('select');
  chain.eq = record('eq');
  chain.in = record('in');
  chain.maybeSingle = vi.fn(() => Promise.resolve({ data: row, error }));
  return { sb: { from: vi.fn(() => chain) }, calls };
}

describe('notification reads', () => {
  it('loads only the authenticated user and organization notification kinds', async () => {
    const { sb, calls } = feedClient([
      {
        id: 'notice-1',
        kind: 'low_stock',
        title: 'Low',
        context: null,
        href: '/inventory',
        created_at: '2026-08-01T12:00:00.000Z',
        read_at: null,
        collapse_key: 'low_stock',
      },
    ]);

    await expect(loadNotifications(sb as never, 'org-1', 'user-1')).resolves.toHaveLength(1);
    expect(calls).toContainEqual(['eq', 'organization_id', 'org-1']);
    expect(calls).toContainEqual(['eq', 'user_id', 'user-1']);
    expect(calls).toContainEqual(['in', 'kind', NOTIFICATION_KINDS]);
    expect(calls).toContainEqual(['limit', 40]);
  });

  it('matches a target’s exact path or that path with one of its anchors, nothing looser', async () => {
    const { sb, calls } = feedClient([]);

    await loadNotifications(sb as never, 'org-1', 'user-1', {
      targets: [
        { kind: 'low_stock', href: '/inventory' },
        { kind: 'needs_review', href: '/inventory/review', fragmentPrefix: 'camera-review-' },
      ],
    });
    expect(calls).toContainEqual([
      'or',
      'and(kind.eq.low_stock,href.eq./inventory),' +
        'and(kind.eq.needs_review,or(href.eq./inventory/review,href.like./inventory/review#camera-review-*))',
    ]);
  });

  it('matches a prefix target by its start, for the low-stock notice’s per-product links', async () => {
    const { sb, calls } = feedClient([]);

    await loadNotifications(sb as never, 'org-1', 'user-1', {
      targets: [{ kind: 'low_stock', href: '/buy?', prefix: true }],
    });
    expect(calls).toContainEqual(['or', 'and(kind.eq.low_stock,href.like./buy?*)']);
  });

  it('loads an exact supported unread total independently of the display limit', async () => {
    const { sb, calls } = countClient(52);

    await expect(loadUnreadNotificationCount(sb as never, 'org-1', 'user-1')).resolves.toBe(52);
    expect(calls).toEqual(
      expect.arrayContaining([
        ['select', 'id', { count: 'exact', head: true }],
        ['eq', 'organization_id', 'org-1'],
        ['eq', 'user_id', 'user-1'],
        ['in', 'kind', NOTIFICATION_KINDS],
        ['is', 'read_at', null],
      ]),
    );
  });

  it('loads exact unread count and newest ids from one scoped statement', async () => {
    const calls: unknown[][] = [];
    const chain: Record<string, unknown> = {};
    const record =
      (name: string) =>
      (...args: unknown[]) => {
        calls.push([name, ...args]);
        return chain;
      };
    chain.select = record('select');
    chain.eq = record('eq');
    chain.in = record('in');
    chain.is = record('is');
    chain.or = record('or');
    chain.order = record('order');
    chain.limit = vi.fn(() =>
      Promise.resolve({ data: [{ id: 'notice-1' }], count: 240, error: null }),
    );
    const sb = { from: vi.fn(() => chain) };

    await expect(
      loadUnreadNotificationState(sb as never, 'org-1', 'user-1', [
        { kind: 'low_stock', href: '/inventory' },
      ]),
    ).resolves.toEqual({ count: 240, ids: ['notice-1'] });
    expect(calls).toEqual(
      expect.arrayContaining([
        ['select', 'id', { count: 'exact' }],
        ['eq', 'organization_id', 'org-1'],
        ['eq', 'user_id', 'user-1'],
        ['is', 'read_at', null],
        ['or', 'and(kind.eq.low_stock,href.eq./inventory)'],
      ]),
    );
  });

  it('filters exact actionable pairs before limiting so unsupported rows cannot mask valid rows', async () => {
    const calls: unknown[][] = [];
    const valid = {
      id: 'visible',
      kind: 'low_stock',
      title: 'Low',
      context: null,
      href: '/inventory',
      created_at: '2026-07-01T12:00:00.000Z',
      read_at: null,
      collapse_key: null,
    };
    const rows = [
      ...Array.from({ length: 40 }, (_, index) => ({
        ...valid,
        id: `unsafe-${index}`,
        href: 'https://evil.example/inventory',
        created_at: `2026-08-${String(index + 1).padStart(2, '0')}T12:00:00.000Z`,
      })),
      valid,
    ];
    let exactFilter = '';
    const chain = {
      select: vi.fn(() => chain),
      eq: vi.fn(() => chain),
      in: vi.fn(() => chain),
      or: vi.fn((filter: string) => {
        calls.push(['or', filter]);
        exactFilter = filter;
        return chain;
      }),
      order: vi.fn(() => chain),
      limit: vi.fn((limit: number) => {
        calls.push(['limit', limit]);
        const data = rows
          .filter((row) => exactFilter.includes(`and(kind.eq.${row.kind},href.eq.${row.href})`))
          .slice(0, limit);
        return Promise.resolve({ data, error: null });
      }),
    };
    const sb = { from: vi.fn(() => chain) };

    await expect(
      loadNotifications(sb as never, 'org-1', 'user-1', {
        targets: [{ kind: 'low_stock', href: '/inventory' }],
      }),
    ).resolves.toMatchObject([{ id: 'visible' }]);
    expect(calls).toEqual([
      ['or', 'and(kind.eq.low_stock,href.eq./inventory)'],
      ['limit', 40],
    ]);
  });

  it('loads one source-backed record with the same explicit tenant scope', async () => {
    const row = {
      id: 'notice-1',
      kind: 'request_asked',
      title: 'Alex asked for soap',
      context: 'Clinic',
      href: '/requests',
      created_at: '2026-08-01T12:00:00.000Z',
      read_at: null,
      collapse_key: 'ask:room-1',
    };
    const { sb, calls } = detailClient(row);

    await expect(
      loadNotificationById(sb as never, 'org-1', 'user-1', 'notice-1'),
    ).resolves.toMatchObject({
      id: 'notice-1',
      kind: 'request_asked',
      href: '/requests',
    });
    expect(calls).toEqual(
      expect.arrayContaining([
        ['eq', 'organization_id', 'org-1'],
        ['eq', 'user_id', 'user-1'],
        ['eq', 'id', 'notice-1'],
        ['in', 'kind', NOTIFICATION_KINDS],
      ]),
    );
  });

  it('fails closed when either scoped query fails', async () => {
    const feed = feedClient([], { message: 'feed failed' });
    const count = countClient(null, { message: 'count failed' });
    const detail = detailClient(null, { message: 'detail failed' });

    await expect(loadNotifications(feed.sb as never, 'org-1', 'user-1')).rejects.toThrow(
      'feed failed',
    );
    await expect(loadUnreadNotificationCount(count.sb as never, 'org-1', 'user-1')).rejects.toThrow(
      'count failed',
    );
    await expect(
      loadNotificationById(detail.sb as never, 'org-1', 'user-1', 'notice-1'),
    ).rejects.toThrow('detail failed');
  });
});
