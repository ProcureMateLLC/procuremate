import { describe, it, expect, vi } from 'vitest';
import { loadOpenRequests, OPEN_REQUEST_LIMIT } from '../open-list-load';
import { OPEN_STATUSES } from '../hub-run-load';

const ROW = {
  id: 'req-1',
  canonical_item_id: 'prod-1',
  display_name: 'Nitrile Gloves',
  quantity: 4,
  requested_by_name: 'Alex Stone',
  status: 'requested',
  created_at: '2026-09-10T12:00:00.000Z',
  rooms: { name: 'Pantry', locations: { name: 'Harbor' } },
};

/** A `stock_requests` query answering `data`, recording every builder call in order. */
function sbWith(data: unknown[] | null, error: { message: string } | null = null) {
  const calls: { fn: string; args: unknown[] }[] = [];
  const builder: Record<string, unknown> = {};
  const record =
    (fn: string) =>
    (...args: unknown[]) => {
      calls.push({ fn, args });
      return builder;
    };
  for (const fn of ['select', 'eq', 'in', 'or', 'order', 'limit']) builder[fn] = record(fn);
  // Awaiting the builder resolves the query.
  builder.then = (resolve: (v: unknown) => unknown) => resolve({ data, error });
  return { sb: { from: vi.fn(() => builder) } as never, calls };
}

describe('loadOpenRequests', () => {
  it('reads open requests newest first, org-scoped, joined to their room and building names', async () => {
    const { sb, calls } = sbWith([ROW]);
    await expect(loadOpenRequests(sb, 'org-1')).resolves.toEqual({
      requests: [
        {
          id: 'req-1',
          itemName: 'Nitrile Gloves',
          quantity: 4,
          canonicalItemId: 'prod-1',
          requestedBy: 'Alex Stone',
          roomName: 'Pantry',
          buildingName: 'Harbor',
          status: 'requested',
          createdAt: '2026-09-10T12:00:00.000Z',
        },
      ],
    });
    expect(calls).toContainEqual({ fn: 'eq', args: ['organization_id', 'org-1'] });
    expect(calls).toContainEqual({ fn: 'in', args: ['status', OPEN_STATUSES] });
    expect(calls).toContainEqual({ fn: 'order', args: ['created_at', { ascending: false }] });
    expect(calls).toContainEqual({ fn: 'limit', args: [OPEN_REQUEST_LIMIT] });
    expect(String(calls.find((c) => c.fn === 'select')?.args[0])).toContain(
      'rooms(name, locations(name))',
    );
  });

  it('applies the inbox visibility filter when the viewer has a home building', async () => {
    const { sb, calls } = sbWith([]);
    await loadOpenRequests(sb, 'org-1', { userId: 'u1', homeLocationId: 'loc-1' });
    const or = calls.find((c) => c.fn === 'or');
    expect(String(or?.args[0])).toContain('recipient_user_id.eq.u1');
    expect(String(or?.args[0])).toContain('fulfilling_location_id.eq.loc-1');
  });

  it('narrows the read itself to one status, so the cap falls after the filter', async () => {
    const { sb, calls } = sbWith([]);
    await loadOpenRequests(sb, 'org-1', undefined, 'approved');
    expect(calls).toContainEqual({ fn: 'in', args: ['status', ['approved']] });
    expect(calls).toContainEqual({ fn: 'limit', args: [OPEN_REQUEST_LIMIT] });
  });

  it('does not narrow when the viewer has no home building', async () => {
    // A viewer without a home building sees the whole org — the hub loader's default.
    const { sb, calls } = sbWith([]);
    await loadOpenRequests(sb, 'org-1', { userId: 'u1', homeLocationId: null });
    expect(calls.some((c) => c.fn === 'or')).toBe(false);
  });

  it('unwraps an array-shaped embed and falls back to plain words for missing names', async () => {
    const { sb } = sbWith([
      { ...ROW, requested_by_name: null, rooms: [{ name: 'Closet', locations: [] }] },
      { ...ROW, id: 'req-2', canonical_item_id: null, rooms: null },
    ]);
    const { requests } = await loadOpenRequests(sb, 'org-1');
    expect(requests).toMatchObject([
      { id: 'req-1', requestedBy: 'Someone', roomName: 'Closet', buildingName: 'a building' },
      { id: 'req-2', canonicalItemId: null, roomName: 'a room', buildingName: 'a building' },
    ]);
  });

  it('returns no requests for an empty read', async () => {
    const { sb } = sbWith(null);
    await expect(loadOpenRequests(sb, 'org-1')).resolves.toEqual({ requests: [] });
  });

  it('throws on a read error rather than reporting an empty inbox', async () => {
    const { sb } = sbWith(null, { message: 'boom' });
    await expect(loadOpenRequests(sb, 'org-1')).rejects.toThrow('boom');
  });
});
