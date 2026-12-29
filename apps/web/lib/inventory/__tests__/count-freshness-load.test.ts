import type { Mock } from 'vitest';
import { describe, expect, it, vi } from 'vitest';
import { loadRoomCountFreshness } from '../count-freshness-load';

const NOW = '2026-09-02T12:00:00.000Z';
const ORG = 'org-1';
const COUNTED_ROOM = '11111111-1111-4111-8111-111111111111';
const QUIET_ROOM = '22222222-2222-4222-8222-222222222222';
const ODD_ROOM = '33333333-3333-4333-8333-333333333333';

interface FakeQuery {
  select: Mock;
  eq: Mock;
  order: Mock;
  limit: Mock;
}

interface Result {
  data?: unknown;
  error: unknown;
}

/** A PostgREST-like builder: chainable, awaitable, recording every call. */
function query(result: Result): FakeQuery {
  const q: Record<string, unknown> = {};
  for (const method of ['select', 'eq', 'order', 'limit']) q[method] = vi.fn(() => q);
  q.then = (res: (v: unknown) => unknown, rej: (e: unknown) => unknown) =>
    Promise.resolve(result).then(res, rej);
  return q as unknown as FakeQuery;
}

function makeSb(result: Result) {
  const rooms = query(result);
  const from = vi.fn((table: string) => {
    if (table !== 'rooms') throw new Error('unexpected table read: ' + table);
    return rooms;
  });
  return { sb: { from } as never, from, rooms };
}

/** Three whole days before NOW, with a matched four-line count. */
const countedRow = {
  id: COUNTED_ROOM,
  scan_commits: [
    {
      created_at: '2026-08-30T09:00:00.000Z',
      line_count: 4,
      receipt: { applied: [{ inventory_item_id: 'i1' }, { inventory_item_id: 'i2' }] },
    },
  ],
};

describe('loadRoomCountFreshness', () => {
  it('reads every room of the org with its latest commit embedded, in one query', async () => {
    const { sb, from, rooms } = makeSb({ data: [countedRow], error: null });

    await loadRoomCountFreshness(sb, ORG, NOW);

    expect(from).toHaveBeenCalledTimes(1);
    expect(from).toHaveBeenCalledWith('rooms');
    expect(rooms.select).toHaveBeenCalledWith('id, scan_commits(created_at, line_count, receipt)');
    expect(rooms.eq).toHaveBeenCalledWith('organization_id', ORG);
    // Only the newest commit per room travels: ordered newest-first inside the
    // embed, and capped to one there — not on the rooms list.
    expect(rooms.order).toHaveBeenCalledWith('created_at', {
      referencedTable: 'scan_commits',
      ascending: false,
    });
    expect(rooms.limit).toHaveBeenCalledWith(1, { referencedTable: 'scan_commits' });
  });

  it('derives freshness from the embedded commit, counting applied lines as drift', async () => {
    const { sb } = makeSb({ data: [countedRow], error: null });

    const byRoom = await loadRoomCountFreshness(sb, ORG, NOW);

    expect(byRoom[COUNTED_ROOM]).toEqual({
      tier: 'fresh',
      label: 'Counted 3 days ago',
      sublabel: 'Last count found 2 differences',
      lastCountedAt: '2026-08-30T09:00:00.000Z',
      lastCountDrift: { differed: 2, lines: 4 },
    });
  });

  it('keeps a room with no commit in the map as never counted', async () => {
    const { sb } = makeSb({
      data: [countedRow, { id: QUIET_ROOM, scan_commits: [] }],
      error: null,
    });

    const byRoom = await loadRoomCountFreshness(sb, ORG, NOW);

    expect(Object.keys(byRoom).sort()).toEqual([COUNTED_ROOM, QUIET_ROOM].sort());
    expect(byRoom[QUIET_ROOM]).toEqual({
      tier: 'never',
      label: 'Never counted',
      sublabel: null,
      lastCountedAt: null,
      lastCountDrift: null,
    });
  });

  it('treats a receipt whose applied is not an array as a matched count', async () => {
    const { sb } = makeSb({
      data: [
        {
          id: ODD_ROOM,
          scan_commits: [
            { created_at: '2026-09-01T09:00:00.000Z', line_count: 6, receipt: { applied: null } },
          ],
        },
      ],
      error: null,
    });

    const byRoom = await loadRoomCountFreshness(sb, ORG, NOW);

    expect(byRoom[ODD_ROOM]).toMatchObject({
      tier: 'fresh',
      label: 'Counted yesterday',
      sublabel: 'Last count matched',
      lastCountDrift: { differed: 0, lines: 6 },
    });
  });

  it('returns an empty map for an org with no rooms', async () => {
    const { sb } = makeSb({ data: [], error: null });
    await expect(loadRoomCountFreshness(sb, ORG, NOW)).resolves.toEqual({});
  });

  it('throws on a query error', async () => {
    const { sb } = makeSb({ data: null, error: { message: 'permission denied' } });
    await expect(loadRoomCountFreshness(sb, ORG, NOW)).rejects.toThrow('permission denied');
  });
});
