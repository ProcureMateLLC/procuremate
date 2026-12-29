import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadMobileInventory } from '../inventory-load';
import { encodeInventoryCursor } from '../inventory';

const loadItemVerdictsMock = vi.hoisted(() => vi.fn());
const loadPendingReviewCountsMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/buy/reorder-board-load', () => ({
  loadItemVerdicts: loadItemVerdictsMock,
}));

vi.mock('@/lib/mobile/pending-counts', () => ({
  loadPendingReviewCounts: loadPendingReviewCountsMock,
}));

interface QueryState {
  table: string;
  gt: string | null;
}

function makeClient(
  inventoryRows: Record<string, unknown>[],
  conflictRows: Record<string, unknown>[],
) {
  const calls: { table: string; method: string; args: unknown[] }[] = [];
  const from = vi.fn((table: string) => {
    const state: QueryState = { table, gt: null };
    const builder: Record<string, unknown> = {};
    for (const method of ['select', 'eq', 'is', 'order', 'limit'] as const) {
      builder[method] = vi.fn((...args: unknown[]) => {
        calls.push({ table, method, args });
        return builder;
      });
    }
    builder.gt = vi.fn((_column: string, value: string) => {
      state.gt = value;
      calls.push({ table, method: 'gt', args: [_column, value] });
      return builder;
    });
    builder.then = (onFulfilled: (value: unknown) => unknown) => {
      if (state.table === 'inventory_items') {
        const start = state.gt
          ? inventoryRows.findIndex((candidate) => candidate.id === state.gt) + 1
          : 0;
        return Promise.resolve({
          data: inventoryRows.slice(start, start + 500),
          error: null,
        }).then(onFulfilled);
      }
      const start = state.gt
        ? conflictRows.findIndex((candidate) => candidate.id === state.gt) + 1
        : 0;
      return Promise.resolve({
        data: conflictRows.slice(start, start + 500),
        error: null,
      }).then(onFulfilled);
    };
    return builder;
  });

  return { sb: { from } as never, from, calls };
}

function inventoryRow(index: number, overrides: Record<string, unknown> = {}) {
  const id = `item-${String(index).padStart(4, '0')}`;
  return {
    id,
    canonical_item_id: `canonical-${index}`,
    display_name: index === 500 ? 'Gloves final' : `Soap ${index}`,
    unit: 'case',
    category: 'Supplies',
    brand: null,
    quantity_on_hand: index === 500 ? 6 : 30,
    reorder_point: index === 500 ? 8 : 5,
    room_id: 'room-1',
    last_updated_at: null,
    rooms: {
      id: 'room-1',
      name: 'Supply',
      location_id: 'building-1',
      building: { id: 'building-1', name: 'Main' },
    },
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  loadItemVerdictsMock.mockResolvedValue(new Map());
  loadPendingReviewCountsMock.mockResolvedValue(new Map());
});

describe('loadMobileInventory', () => {
  it('keyset-pages the complete org set, then filters derived values before slicing', async () => {
    const rows = Array.from({ length: 501 }, (_, index) => inventoryRow(index));
    const { sb, calls } = makeClient(rows, []);
    loadItemVerdictsMock.mockResolvedValue(new Map([['item-0500', 'move']]));
    loadPendingReviewCountsMock.mockResolvedValue(new Map([['item-0500', 2]]));

    const result = await loadMobileInventory(sb, 'org-1', {
      q: 'gloves',
      status: 'getting_low',
      verdict: 'move',
      limit: 50,
    });

    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id: 'item-0500',
      status: 'getting_low',
      verdict: 'move',
      pendingReviewCount: 2,
    });
    expect(result.total).toBe(1);
    expect(loadItemVerdictsMock).toHaveBeenCalledWith(sb, 'org-1');
    expect(loadPendingReviewCountsMock).toHaveBeenCalledWith(sb, 'org-1');
    expect(calls).toContainEqual({
      table: 'inventory_items',
      method: 'eq',
      args: ['organization_id', 'org-1'],
    });
    expect(calls).toContainEqual({
      table: 'inventory_items',
      method: 'gt',
      args: ['id', 'item-0499'],
    });
    expect(calls.some((call) => call.method === 'range')).toBe(false);
  });

  it('keyset-pages every open conflict and chooses the newest still-open row per item', async () => {
    const rows = [inventoryRow(0)];
    const fillerConflicts = Array.from({ length: 499 }, (_, index) => ({
      id: `conflict-${String(index + 1).padStart(4, '0')}`,
      inventory_item_id: `unrelated-${index}`,
      opened_at: '2026-07-28T11:00:00.000Z',
      resolved_at: null,
    }));
    const { sb, calls } = makeClient(rows, [
      {
        id: 'conflict-0000',
        inventory_item_id: 'item-0000',
        opened_at: '2026-07-28T12:00:00.000Z',
        resolved_at: null,
      },
      ...fillerConflicts,
      {
        id: 'conflict-0500',
        inventory_item_id: 'item-0000',
        opened_at: '2026-07-28T14:00:00.000Z',
        resolved_at: '2026-07-28T15:00:00.000Z',
      },
      {
        id: 'conflict-0501',
        inventory_item_id: 'item-0000',
        opened_at: '2026-07-28T13:00:00.000Z',
        resolved_at: null,
      },
    ]);

    const result = await loadMobileInventory(sb, 'org-1', { q: 'soap 0', limit: 1 });

    expect(result.items[0]?.conflictOpenId).toBe('conflict-0501');
    expect(calls).toContainEqual({
      table: 'inventory_conflicts',
      method: 'gt',
      args: ['id', 'conflict-0499'],
    });
    expect(
      calls.filter(
        (call) =>
          call.table === 'inventory_conflicts' &&
          call.method === 'eq' &&
          call.args[0] === 'organization_id' &&
          call.args[1] === 'org-1',
      ),
    ).toHaveLength(2);
    expect(
      calls.filter(
        (call) =>
          call.table === 'inventory_conflicts' &&
          call.method === 'is' &&
          call.args[0] === 'resolved_at' &&
          call.args[1] === null,
      ),
    ).toHaveLength(2);
  });

  it('continues after a cursor anchor that was removed between requests', async () => {
    const { sb } = makeClient([inventoryRow(1)], []);
    const cursor = encodeInventoryCursor('item-0000', {});

    await expect(loadMobileInventory(sb, 'org-1', { cursor, limit: 50 })).resolves.toMatchObject({
      items: [{ id: 'item-0001' }],
      nextCursor: null,
    });
  });

  it('threads both live review filters through pagination and binds cursors to the filter', async () => {
    const rows = [inventoryRow(0), inventoryRow(1), inventoryRow(2)];
    const { sb } = makeClient(rows, [
      {
        id: 'conflict-0001',
        inventory_item_id: 'item-0002',
        opened_at: '2026-07-31T12:00:00.000Z',
        resolved_at: null,
      },
    ]);
    loadPendingReviewCountsMock.mockResolvedValue(
      new Map([
        ['item-0000', 1],
        ['item-0001', 2],
      ]),
    );

    const firstNeedsReview = await loadMobileInventory(sb, 'org-1', {
      review: 'needs_review',
      limit: 1,
    });
    expect(firstNeedsReview.items.map(({ id }) => id)).toEqual(['item-0000']);
    expect(firstNeedsReview.total).toBe(2);
    expect(firstNeedsReview.nextCursor).not.toBeNull();
    if (firstNeedsReview.nextCursor === null) throw new Error('Expected review cursor');

    await expect(
      loadMobileInventory(sb, 'org-1', {
        review: 'needs_review',
        cursor: firstNeedsReview.nextCursor,
        limit: 1,
      }),
    ).resolves.toMatchObject({ items: [{ id: 'item-0001' }], nextCursor: null, total: 2 });

    await expect(
      loadMobileInventory(sb, 'org-1', { review: 'conflict', limit: 50 }),
    ).resolves.toMatchObject({ items: [{ id: 'item-0002' }], nextCursor: null, total: 1 });

    await expect(
      loadMobileInventory(sb, 'org-1', {
        review: 'conflict',
        cursor: firstNeedsReview.nextCursor,
        limit: 1,
      }),
    ).rejects.toThrow();
  });
});
