import { describe, expect, it, vi } from 'vitest';
import { ScanCommitError } from '@/lib/inventory/scan-commit-command';
import {
  ITEM_COUNT_NOT_FOUND_MESSAGE,
  ItemCountError,
  countItem,
  itemCountBodySchema,
  itemCountRequestId,
} from '../item-count';
import { countedItemOf } from '../stock-discrepancies';

const ORG = '11111111-1111-4111-8111-111111111111';
const ROOM = '22222222-2222-4222-8222-222222222222';
const ITEM = '33333333-3333-4333-8333-333333333333';
const REQUEST = '44444444-4444-4444-8444-444444444444';

type Row = Record<string, unknown> | null;
interface RpcAnswer {
  data?: unknown;
  error: { message: string } | null;
}

/** A session client: inventory_items answers from a queue; the rpc is recorded. */
function client(rows: Row[], answer?: RpcAnswer) {
  const queue = [...rows];
  const filters: [string, unknown][] = [];
  const from = vi.fn(() => {
    const node = {
      select: () => node,
      eq: (column: string, value: unknown) => {
        filters.push([column, value]);
        return node;
      },
      maybeSingle: () => Promise.resolve({ data: queue.shift() ?? null, error: null }),
    };
    return node;
  });
  const rpc = vi.fn(() =>
    Promise.resolve(
      answer ?? {
        data: { room_id: ROOM, line_count: 1, applied: [], replayed: false },
        error: null,
      },
    ),
  );
  return { sb: { from, rpc } as never, rpc, filters };
}

const LIVE = { room_id: ROOM, quantity_on_hand: 4, removed_at: null };
const INPUT = { organizationId: ORG, itemId: ITEM, countedQuantity: 4, requestId: REQUEST };

describe('countItem', () => {
  it('counts the item as a one-line count of its room, under a request id that names it', async () => {
    const { sb, rpc, filters } = client([LIVE]);
    await expect(countItem(sb, INPUT)).resolves.toEqual({ quantityOnHand: 4, replayed: false });
    expect(filters).toContainEqual(['organization_id', ORG]);
    expect(rpc).toHaveBeenCalledWith('commit_scan_count', {
      p_room: ROOM,
      p_request_id: `item-count:${ITEM}:${REQUEST}`,
      p_lines: [{ inventory_item_id: ITEM, counted_quantity: 4 }],
    });
  });

  it('stores a count the flag reads as covering this item only', () => {
    expect(
      countedItemOf({
        room_id: ROOM,
        created_at: '2026-10-23T12:00:00.000Z',
        receipt: { request_id: itemCountRequestId(ITEM.toUpperCase(), REQUEST), applied: [] },
      }),
    ).toBe(ITEM);
  });

  it('answers a replay with the item’s count as it stands now', async () => {
    const { sb } = client([LIVE, { ...LIVE, quantity_on_hand: 2 }], {
      data: { room_id: ROOM, line_count: 1, applied: [], replayed: true },
      error: null,
    });
    await expect(countItem(sb, INPUT)).resolves.toEqual({ quantityOnHand: 2, replayed: true });
  });

  it('refuses a removed item, one with no room, or one in another workspace before writing', async () => {
    for (const row of [
      { ...LIVE, removed_at: '2026-10-01T00:00:00Z' },
      { ...LIVE, room_id: null },
      null,
    ]) {
      const { sb, rpc } = client([row]);
      await expect(countItem(sb, INPUT)).rejects.toEqual(
        new ItemCountError(404, 'not_found', ITEM_COUNT_NOT_FOUND_MESSAGE),
      );
      expect(rpc).not.toHaveBeenCalled();
    }
  });

  it('passes the database’s refusal through for the route to word', async () => {
    const { sb } = client([LIVE], { error: { message: 'forbidden: capability' } });
    await expect(countItem(sb, INPUT)).rejects.toBeInstanceOf(ScanCommitError);
  });
});

describe('itemCountBodySchema', () => {
  it('takes a whole count of zero or more and a request id, nothing else', () => {
    expect(itemCountBodySchema.parse({ counted_quantity: 0, request_id: REQUEST })).toEqual({
      counted_quantity: 0,
      request_id: REQUEST,
    });
    for (const body of [
      { counted_quantity: -1, request_id: REQUEST },
      { counted_quantity: 1.5, request_id: REQUEST },
      { counted_quantity: 1, request_id: 'x' },
      { counted_quantity: 1, request_id: REQUEST, inventory_item_id: ITEM },
    ]) {
      expect(itemCountBodySchema.safeParse(body).success).toBe(false);
    }
  });
});
