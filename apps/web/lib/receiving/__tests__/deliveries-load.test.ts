import { describe, it, expect, vi } from 'vitest';
import { loadReceivingData } from '../deliveries-load';

const ORG = 'org-1';

/**
 * A stub that answers per table and records how each was queried, so a test can
 * assert what we asked the database for — the whole point of this loader's fix is
 * that it stops pulling the entire org's inventory to render one room.
 */
function stubSb(data: {
  recommendations?: unknown[];
  rooms?: unknown[];
  locations?: unknown[];
  inventory_items?: unknown[];
  errors?: Partial<Record<'recommendations' | 'rooms' | 'locations' | 'inventory_items', string>>;
}) {
  const calls: {
    table: string;
    select: string;
    filters: [string, unknown][];
  }[] = [];

  const from = vi.fn((table: string) => {
    const record = { table, select: '', filters: [] as [string, unknown][] };
    calls.push(record);
    const rows = (data as Record<string, unknown[]>)[table] ?? [];
    const result = {
      data: rows,
      error: data.errors?.[table as keyof NonNullable<typeof data.errors>]
        ? { message: data.errors[table as keyof NonNullable<typeof data.errors>]! }
        : null,
    };

    // Every builder method returns the same thenable chain and logs its filter,
    // so the test can inspect the shape regardless of call order.
    const chain: Record<string, unknown> = {
      then: (resolve: (r: typeof result) => unknown) => resolve(result),
    };
    for (const method of ['eq', 'is', 'gt', 'order', 'limit', 'ilike'] as const) {
      chain[method] = vi.fn((...args: unknown[]) => {
        record.filters.push([method, args]);
        return chain;
      });
    }
    chain.select = vi.fn((sel: string) => {
      record.select = sel;
      return chain;
    });
    return chain;
  });

  return { sb: { from } as unknown as Parameters<typeof loadReceivingData>[0], calls };
}

describe('loadReceivingData', () => {
  it('keeps the ordered variant and customer label after the inventory name changes', async () => {
    const { sb } = stubSb({
      recommendations: [
        {
          id: 'rec',
          inventory_item_id: 'item',
          expected_qty: 24,
          selected_product: {
            title: 'Blue USB-C cable 2m',
            displayName: 'Front desk cables',
            packSize: 12,
            unit: 'each',
          },
          inventory_items: { display_name: 'Renamed stock', category: 'cables' },
        },
      ],
    });
    expect((await loadReceivingData(sb, ORG)).deliveries).toEqual([
      {
        recId: 'rec',
        inventoryItemId: 'item',
        expectedQty: 24,
        name: 'Front desk cables',
        category: 'cables',
        selectedDescription: 'Blue USB-C cable 2m · 12 each per listing',
      },
    ]);
  });
  it('does not pull inventory when listing rooms — that was the whole cost', async () => {
    const { sb, calls } = stubSb({
      rooms: [{ id: 'r1', name: 'Ward B', location_id: 'b1' }],
      locations: [{ id: 'b1', name: 'Harbor House' }],
    });

    await loadReceivingData(sb, ORG);

    const roomsQuery = calls.find((c) => c.table === 'rooms');
    expect(roomsQuery?.select).not.toContain('inventory_items');
    expect(roomsQuery?.select).toBe('id, name, location_id');
  });

  it('reads only the Receiving room’s stock, filtered in the query', async () => {
    const { sb, calls } = stubSb({
      rooms: [
        { id: 'recv', name: 'Receiving', location_id: 'b1' },
        { id: 'ward', name: 'Ward B', location_id: 'b1' },
      ],
      locations: [{ id: 'b1', name: 'Harbor House' }],
      inventory_items: [
        {
          id: 'i1',
          display_name: 'Gloves',
          quantity_on_hand: 5,
          category: 'PPE',
          canonical_item_id: 'canonical-1',
        },
      ],
    });

    const out = await loadReceivingData(sb, ORG);

    const itemsQuery = calls.find((c) => c.table === 'inventory_items');
    expect(itemsQuery).toBeDefined();
    // Defense in depth: both tenant and receiving-room predicates are explicit.
    expect(itemsQuery?.filters).toContainEqual(['eq', ['organization_id', ORG]]);
    expect(itemsQuery?.filters).toContainEqual(['eq', ['room_id', 'recv']]);
    // Removed + zero-quantity are dropped in SQL, not fetched then filtered in JS.
    expect(itemsQuery?.filters).toContainEqual(['is', ['removed_at', null]]);
    expect(itemsQuery?.filters).toContainEqual(['gt', ['quantity_on_hand', 0]]);
    expect(itemsQuery?.select).toContain('canonical_item_id');
    expect(out.receivingStock).toEqual([
      { id: 'i1', name: 'Gloves', quantityOnHand: 5, category: 'PPE', canPlace: true },
    ]);
  });

  it('does not go looking for stock when there is no Receiving room', async () => {
    const { sb, calls } = stubSb({
      rooms: [{ id: 'ward', name: 'Ward B', location_id: 'b1' }],
      locations: [{ id: 'b1', name: 'Harbor House' }],
    });

    const out = await loadReceivingData(sb, ORG);

    expect(calls.some((c) => c.table === 'inventory_items')).toBe(false);
    expect(out.receivingStock).toEqual([]);
    expect(out.receivingRoom).toBeNull();
  });

  it('lists placeable rooms with their building, Receiving excluded, sorted', async () => {
    const { sb } = stubSb({
      rooms: [
        { id: 'recv', name: 'Receiving', location_id: 'b1' },
        { id: 'unassigned', name: 'Unassigned', location_id: 'b1' },
        { id: 'ward', name: 'Ward B', location_id: 'b1' },
        { id: 'closet', name: 'Closet', location_id: 'b2' },
      ],
      locations: [
        { id: 'b1', name: 'Harbor House' },
        { id: 'b2', name: 'Cedar Park' },
      ],
    });

    const out = await loadReceivingData(sb, ORG);

    expect(out.rooms).toEqual([
      { id: 'closet', name: 'Closet', buildingName: 'Cedar Park' },
      { id: 'ward', name: 'Ward B', buildingName: 'Harbor House' },
    ]);
  });

  it('maps awaiting-receipt orders to check in', async () => {
    const { sb } = stubSb({
      recommendations: [
        {
          id: 'rec1',
          inventory_item_id: 'i1',
          expected_qty: 10,
          inventory_items: { display_name: 'Gloves', category: 'PPE' },
        },
      ],
      rooms: [],
      locations: [],
    });

    const out = await loadReceivingData(sb, ORG);

    expect(out.deliveries).toEqual([
      { recId: 'rec1', inventoryItemId: 'i1', name: 'Gloves', expectedQty: 10, category: 'PPE' },
    ]);
  });

  it('keeps noncanonical Receiving stock visible but marks it unplaceable', async () => {
    const { sb } = stubSb({
      rooms: [{ id: 'recv', name: 'Receiving', location_id: 'b1' }],
      locations: [{ id: 'b1', name: 'Harbor House' }],
      inventory_items: [
        {
          id: 'i1',
          display_name: 'Unmatched donation',
          quantity_on_hand: 2,
          category: null,
          canonical_item_id: null,
        },
      ],
    });

    const out = await loadReceivingData(sb, ORG);

    expect(out.receivingStock).toEqual([
      {
        id: 'i1',
        name: 'Unmatched donation',
        quantityOnHand: 2,
        category: null,
        canPlace: false,
      },
    ]);
  });

  it.each(['recommendations', 'rooms', 'locations'] as const)(
    'surfaces a failed %s read instead of returning a false healthy state',
    async (table) => {
      const { sb } = stubSb({ errors: { [table]: `${table} unavailable` } });

      await expect(loadReceivingData(sb, ORG)).rejects.toThrow(`${table} unavailable`);
    },
  );

  it('surfaces a failed Receiving stock read', async () => {
    const { sb } = stubSb({
      rooms: [{ id: 'recv', name: 'Receiving', location_id: 'b1' }],
      errors: { inventory_items: 'stock unavailable' },
    });

    await expect(loadReceivingData(sb, ORG)).rejects.toThrow('stock unavailable');
  });
});
