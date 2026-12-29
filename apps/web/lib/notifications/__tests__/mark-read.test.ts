import { describe, expect, it, vi } from 'vitest';

import { markNotificationsRead } from '@/lib/notifications/mark-read';

const ID_A = '11111111-1111-4111-8111-111111111111';
const ID_B = '22222222-2222-4222-8222-222222222222';
const NOW = '2026-08-01T14:00:00.000Z';

function updateClient(data: { id: string }[], error: { message: string } | null = null) {
  const calls: unknown[][] = [];
  const chain = {
    update: vi.fn((...args: unknown[]) => {
      calls.push(['update', ...args]);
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
    is: vi.fn((...args: unknown[]) => {
      calls.push(['is', ...args]);
      return chain;
    }),
    select: vi.fn((...args: unknown[]) => {
      calls.push(['select', ...args]);
      return Promise.resolve({ data, error });
    }),
  };
  return { sb: { from: vi.fn(() => chain) }, calls };
}

describe('markNotificationsRead', () => {
  it('updates only own unread rows, deduplicates ids, and returns the exact receipt', async () => {
    const { sb, calls } = updateClient([{ id: ID_A }]);

    await expect(
      markNotificationsRead(sb as never, {
        organizationId: 'org-1',
        userId: 'user-1',
        ids: [ID_A, ID_A, ID_B],
        readAt: NOW,
      }),
    ).resolves.toEqual({ updated: 1 });
    expect(calls).toEqual([
      ['update', { read_at: NOW }],
      ['eq', 'organization_id', 'org-1'],
      ['eq', 'user_id', 'user-1'],
      ['in', 'id', [ID_A, ID_B]],
      ['is', 'read_at', null],
      ['select', 'id'],
    ]);
  });

  it('treats foreign, missing, and replayed ids as a zero update', async () => {
    const { sb } = updateClient([]);

    await expect(
      markNotificationsRead(sb as never, {
        organizationId: 'org-1',
        userId: 'user-1',
        ids: [ID_A],
        readAt: NOW,
      }),
    ).resolves.toEqual({ updated: 0 });
  });

  it('does not query for an empty internal batch and fails closed on database errors', async () => {
    const empty = updateClient([]);
    await expect(
      markNotificationsRead(empty.sb as never, {
        organizationId: 'org-1',
        userId: 'user-1',
        ids: [],
        readAt: NOW,
      }),
    ).resolves.toEqual({ updated: 0 });
    expect(empty.sb.from).not.toHaveBeenCalled();

    const failed = updateClient([], { message: 'update failed' });
    await expect(
      markNotificationsRead(failed.sb as never, {
        organizationId: 'org-1',
        userId: 'user-1',
        ids: [ID_A],
        readAt: NOW,
      }),
    ).rejects.toThrow('update failed');
  });
});
