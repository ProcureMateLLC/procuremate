import { describe, it, expect, vi } from 'vitest';
import { listRecentCountChanges, listRemovedInventoryItems } from '../reads';

/**
 * A PostgREST builder that records the filters applied and resolves to the next
 * canned result for its table. Queries against the same table are consumed in
 * call order, which is what lets one test drive both `inventory_changes` reads
 * (the ledger window, then the corrections lookup).
 */
interface Recorded {
  table: string;
  calls: [string, unknown[]][];
}
interface Result {
  data: unknown;
  error: { message: string } | null;
}

function makeSb(tables: Record<string, Result[]>) {
  const recorded: Recorded[] = [];
  const from = vi.fn((table: string) => {
    const rec: Recorded = { table, calls: [] };
    recorded.push(rec);
    const chain: Record<string, unknown> = {
      then: (resolve: (r: Result) => unknown) => {
        const queue = tables[table];
        const next = queue?.shift();
        if (!next) throw new Error(`no canned result left for ${table}`);
        return resolve(next);
      },
    };
    for (const fn of ['select', 'eq', 'is', 'not', 'in', 'ilike', 'order', 'limit'] as const) {
      chain[fn] = vi.fn((...args: unknown[]) => {
        rec.calls.push([fn, args]);
        return chain;
      });
    }
    return chain;
  });
  return { sb: { from } as never, recorded };
}

/** Every filter of one kind applied to the nth query against `table`. */
function filters(recorded: Recorded[], table: string, fn: string, nth = 0): unknown[][] {
  const rec = recorded.filter((r) => r.table === table)[nth];
  if (!rec) throw new Error(`no query #${nth} against ${table}`);
  return rec.calls.filter(([name]) => name === fn).map(([, args]) => args);
}

const ORG = 'org-1';
const GLOVES = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const WIPES = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const KITCHEN = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const PANTRY = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
const CHANGE_A = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CHANGE_B = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';

function removedRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: GLOVES,
    display_name: 'Nitrile Gloves',
    quantity_on_hand: 12,
    unit: 'box',
    canonical_item_id: 'canon-1',
    room_id: KITCHEN,
    removed_at: '2026-09-10T09:00:00.000Z',
    removed_by: 'u-1',
    removed_reason: 'expired',
    ...over,
  };
}

function changeRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: CHANGE_A,
    inventory_item_id: GLOVES,
    quantity_delta: -3,
    source: 'camera',
    created_at: '2026-09-11T10:00:00.000Z',
    created_by: 'u-1',
    transfer_id: null,
    ...over,
  };
}

describe('listRemovedInventoryItems', () => {
  it('returns the org’s removed rows newest-first with room, remover, and the quantity they come back with', async () => {
    const { sb, recorded } = makeSb({
      inventory_items: [
        {
          data: [
            removedRow(),
            removedRow({
              id: WIPES,
              display_name: 'Wipes',
              quantity_on_hand: 4,
              unit: null,
              room_id: null,
              removed_at: '2026-09-09T09:00:00.000Z',
              removed_by: null,
              removed_reason: null,
            }),
          ],
          error: null,
        },
        { data: [], error: null },
      ],
      canonical_redirects: [{ data: [], error: null }],
      rooms: [{ data: [{ id: KITCHEN, name: 'Kitchen' }], error: null }],
      users: [
        { data: [{ id: 'u-1', name: 'Maria Lopez', email: 'maria@acme.test' }], error: null },
      ],
    });

    const rows = await listRemovedInventoryItems(sb, ORG);

    expect(rows).toEqual([
      {
        id: GLOVES,
        name: 'Nitrile Gloves',
        roomName: 'Kitchen',
        quantity: 12,
        unit: 'box',
        canonicalItemId: 'canon-1',
        removedAt: '2026-09-10T09:00:00.000Z',
        removedBy: 'Maria Lopez',
        reason: 'expired',
        restorable: true,
        blockedReason: null,
      },
      {
        id: WIPES,
        name: 'Wipes',
        roomName: null,
        quantity: 4,
        unit: null,
        canonicalItemId: 'canon-1',
        removedAt: '2026-09-09T09:00:00.000Z',
        removedBy: null,
        reason: null,
        restorable: true,
        blockedReason: null,
      },
    ]);
    // Org-scoped, and the ONE read in the product that looks past removed_at.
    expect(filters(recorded, 'inventory_items', 'eq')).toContainEqual(['organization_id', ORG]);
    expect(filters(recorded, 'inventory_items', 'not')).toContainEqual(['removed_at', 'is', null]);
    expect(filters(recorded, 'inventory_items', 'order')).toContainEqual([
      'removed_at',
      { ascending: false },
    ]);
    expect(filters(recorded, 'rooms', 'eq')).toContainEqual(['organization_id', ORG]);
    expect(filters(recorded, 'users', 'eq')).toContainEqual(['organization_id', ORG]);
  });

  it('derives a remover name from the email when the user row has none', async () => {
    const { sb } = makeSb({
      inventory_items: [
        { data: [removedRow()], error: null },
        { data: [], error: null },
      ],
      canonical_redirects: [{ data: [], error: null }],
      rooms: [{ data: [{ id: KITCHEN, name: 'Kitchen' }], error: null }],
      users: [{ data: [{ id: 'u-1', name: '  ', email: 'alex.stone@acme.test' }], error: null }],
    });

    const rows = await listRemovedInventoryItems(sb, ORG);

    expect(rows[0]?.removedBy).toBe('Alex Stone');
  });

  it('narrows to the given ids, and asks nothing when the id list is empty', async () => {
    const { sb, recorded } = makeSb({
      inventory_items: [
        { data: [removedRow()], error: null },
        { data: [], error: null },
      ],
      canonical_redirects: [{ data: [], error: null }],
      rooms: [{ data: [], error: null }],
      users: [{ data: [], error: null }],
    });

    const rows = await listRemovedInventoryItems(sb, ORG, { ids: [GLOVES] });
    expect(rows).toHaveLength(1);
    expect(filters(recorded, 'inventory_items', 'in')).toContainEqual(['id', [GLOVES]]);

    const empty = makeSb({});
    await expect(listRemovedInventoryItems(empty.sb, ORG, { ids: [] })).resolves.toEqual([]);
    expect(empty.recorded).toHaveLength(0);
  });

  it('matches a search term against the name, and caps the page', async () => {
    const { sb, recorded } = makeSb({
      inventory_items: [{ data: [], error: null }],
    });

    await listRemovedInventoryItems(sb, ORG, { search: 'glove', limit: 9999 });

    expect(filters(recorded, 'inventory_items', 'ilike')).toContainEqual([
      'display_name',
      '%glove%',
    ]);
    const [limit] = filters(recorded, 'inventory_items', 'limit');
    expect(limit?.[0]).toBe(50);
    // No rows, so no room/user lookup was worth making.
    expect(recorded).toHaveLength(1);
  });

  it('will not offer back a row whose product was merged away, and names what it became', async () => {
    // Merging moves only LIVE rows, and restore does not follow the redirect:
    // this row would come back as the merged-away product and split Sunny D's
    // stock in two again.
    const { sb, recorded } = makeSb({
      inventory_items: [
        { data: [removedRow({ display_name: 'SunnyD' })], error: null },
        {
          data: [{ canonical_item_id: 'canon-2', room_id: PANTRY, display_name: 'Sunny D' }],
          error: null,
        },
      ],
      canonical_redirects: [
        {
          data: [{ from_canonical_item_id: 'canon-1', to_canonical_item_id: 'canon-2' }],
          error: null,
        },
      ],
      rooms: [{ data: [{ id: KITCHEN, name: 'Kitchen' }], error: null }],
      users: [{ data: [], error: null }],
    });

    const rows = await listRemovedInventoryItems(sb, ORG);

    expect(rows[0]?.restorable).toBe(false);
    expect(rows[0]?.blockedReason).toBe(
      'SunnyD was merged into Sunny D — add the stock to Sunny D instead',
    );
    expect(filters(recorded, 'canonical_redirects', 'eq')).toContainEqual(['organization_id', ORG]);
    expect(filters(recorded, 'canonical_redirects', 'in')).toContainEqual([
      'from_canonical_item_id',
      ['canon-1'],
    ]);
    // The live read is org-scoped, live-only, and covers the product it became.
    expect(filters(recorded, 'inventory_items', 'eq', 1)).toContainEqual(['organization_id', ORG]);
    expect(filters(recorded, 'inventory_items', 'is', 1)).toContainEqual(['removed_at', null]);
    expect(filters(recorded, 'inventory_items', 'in', 1)).toContainEqual([
      'canonical_item_id',
      ['canon-1', 'canon-2'],
    ]);
  });

  it('names a merged-into product from the catalog when no room stocks it any more', async () => {
    const { sb, recorded } = makeSb({
      inventory_items: [
        { data: [removedRow({ display_name: 'SunnyD' })], error: null },
        { data: [], error: null },
      ],
      canonical_redirects: [
        {
          data: [{ from_canonical_item_id: 'canon-1', to_canonical_item_id: 'canon-2' }],
          error: null,
        },
      ],
      canonical_items: [{ data: [{ id: 'canon-2', canonical_name: 'Sunny D' }], error: null }],
      rooms: [{ data: [], error: null }],
      users: [{ data: [], error: null }],
    });

    const rows = await listRemovedInventoryItems(sb, ORG);

    expect(rows[0]?.blockedReason).toBe(
      'SunnyD was merged into Sunny D — add the stock to Sunny D instead',
    );
    expect(filters(recorded, 'canonical_items', 'in')).toContainEqual(['id', ['canon-2']]);
  });

  it('will not offer back a row whose room already stocks that product again', async () => {
    // Moved back in, re-added by scan, or the row a room deletion merged into:
    // one live row per product per room is a unique index, so this restore
    // could only ever fail. The same product removed from Pantry can still come back.
    const { sb } = makeSb({
      inventory_items: [
        {
          data: [removedRow(), removedRow({ id: WIPES, room_id: PANTRY })],
          error: null,
        },
        {
          data: [
            { canonical_item_id: 'canon-1', room_id: KITCHEN, display_name: 'Nitrile Gloves' },
          ],
          error: null,
        },
      ],
      canonical_redirects: [{ data: [], error: null }],
      rooms: [
        {
          data: [
            { id: KITCHEN, name: 'Kitchen' },
            { id: PANTRY, name: 'Pantry' },
          ],
          error: null,
        },
      ],
      users: [{ data: [], error: null }],
    });

    const rows = await listRemovedInventoryItems(sb, ORG);

    expect(rows.map((r) => [r.id, r.restorable, r.blockedReason])).toEqual([
      [GLOVES, false, 'Nitrile Gloves is already stocked in Kitchen — adjust that count instead'],
      [WIPES, true, null],
    ]);
  });

  it('offers back only the most recent of two removals of one product from one room', async () => {
    // Emptying a room by transfer twice leaves two removed rows and no live one.
    // Only one live row per product per room can exist, so offering both would
    // stage a card whose second restore can only fail.
    const { sb } = makeSb({
      inventory_items: [
        {
          data: [
            removedRow({ id: WIPES, quantity_on_hand: 0, removed_at: '2026-09-12T09:00:00.000Z' }),
            removedRow({ removed_at: '2026-09-10T09:00:00.000Z' }),
          ],
          error: null,
        },
        { data: [], error: null },
      ],
      canonical_redirects: [{ data: [], error: null }],
      rooms: [{ data: [{ id: KITCHEN, name: 'Kitchen' }], error: null }],
      users: [{ data: [], error: null }],
    });

    const rows = await listRemovedInventoryItems(sb, ORG);

    expect(rows.map((r) => [r.id, r.restorable, r.blockedReason])).toEqual([
      [WIPES, true, null],
      [
        GLOVES,
        false,
        'Nitrile Gloves was removed from Kitchen more than once, and only the most recent removal can be put back',
      ],
    ]);
  });

  it('asks nothing more about a row with no product key — nothing can collide with it', async () => {
    const { sb, recorded } = makeSb({
      inventory_items: [{ data: [removedRow({ canonical_item_id: null })], error: null }],
      rooms: [{ data: [], error: null }],
      users: [{ data: [], error: null }],
    });

    const rows = await listRemovedInventoryItems(sb, ORG);

    expect(rows[0]?.restorable).toBe(true);
    expect(recorded.map((r) => r.table)).toEqual(['inventory_items', 'rooms', 'users']);
  });

  it('throws the query error rather than reporting an empty removed list', async () => {
    const { sb } = makeSb({
      inventory_items: [{ data: null, error: { message: 'permission denied' } }],
    });

    await expect(listRemovedInventoryItems(sb, ORG)).rejects.toThrow('permission denied');
  });
});

describe('listRecentCountChanges', () => {
  it('joins item, room, and actor and works out what an undo would leave on hand', async () => {
    const { sb, recorded } = makeSb({
      inventory_changes: [
        { data: [changeRow()], error: null },
        { data: [], error: null },
      ],
      inventory_items: [
        {
          data: [
            { id: GLOVES, display_name: 'Nitrile Gloves', quantity_on_hand: 9, room_id: KITCHEN },
          ],
          error: null,
        },
      ],
      users: [
        { data: [{ id: 'u-1', name: 'Maria Lopez', email: 'maria@acme.test' }], error: null },
      ],
      rooms: [{ data: [{ id: KITCHEN, name: 'Kitchen' }], error: null }],
    });

    const rows = await listRecentCountChanges(sb, ORG);

    expect(rows).toEqual([
      {
        id: CHANGE_A,
        itemId: GLOVES,
        itemName: 'Nitrile Gloves',
        roomName: 'Kitchen',
        delta: -3,
        quantityOnHand: 9,
        quantityAfterUndo: 12,
        source: 'camera',
        sourceLabel: 'Camera',
        at: '2026-09-11T10:00:00.000Z',
        who: 'Maria Lopez',
        undoable: true,
        blockedReason: null,
      },
    ]);
    expect(filters(recorded, 'inventory_changes', 'eq')).toContainEqual(['organization_id', ORG]);
    expect(filters(recorded, 'inventory_changes', 'order')).toContainEqual([
      'created_at',
      { ascending: false },
    ]);
  });

  it.each([
    [
      { source: 'correction' },
      'a correction cannot be undone — fix it with a plain count adjustment instead',
    ],
    [{ transfer_id: 'tr-1' }, 'a transfer leg cannot be undone — move the stock back instead'],
  ])('refuses %o the way the RPC would', async (over, reason) => {
    const { sb } = makeSb({
      inventory_changes: [
        { data: [changeRow(over)], error: null },
        { data: [], error: null },
      ],
      inventory_items: [
        {
          data: [
            { id: GLOVES, display_name: 'Nitrile Gloves', quantity_on_hand: 9, room_id: null },
          ],
          error: null,
        },
      ],
      users: [{ data: [], error: null }],
      rooms: [{ data: [], error: null }],
    });

    const rows = await listRecentCountChanges(sb, ORG);

    expect(rows[0]?.undoable).toBe(false);
    expect(rows[0]?.blockedReason).toBe(reason);
  });

  it('marks a change a later correction already reversed', async () => {
    const { sb, recorded } = makeSb({
      inventory_changes: [
        { data: [changeRow()], error: null },
        { data: [{ undo_of_change_id: CHANGE_A }], error: null },
      ],
      inventory_items: [
        {
          data: [
            { id: GLOVES, display_name: 'Nitrile Gloves', quantity_on_hand: 9, room_id: null },
          ],
          error: null,
        },
      ],
      users: [{ data: [], error: null }],
      rooms: [{ data: [], error: null }],
    });

    const rows = await listRecentCountChanges(sb, ORG);

    expect(rows[0]?.undoable).toBe(false);
    expect(rows[0]?.blockedReason).toBe('that change has already been undone');
    // The correction lookup is exact, not inferred from the window.
    expect(filters(recorded, 'inventory_changes', 'in', 1)).toContainEqual([
      'undo_of_change_id',
      [CHANGE_A],
    ]);
  });

  it('refuses to reverse an addition the room has since used up', async () => {
    const { sb } = makeSb({
      inventory_changes: [
        { data: [changeRow({ quantity_delta: 8 })], error: null },
        { data: [], error: null },
      ],
      inventory_items: [
        {
          data: [
            { id: GLOVES, display_name: 'Nitrile Gloves', quantity_on_hand: 5, room_id: null },
          ],
          error: null,
        },
      ],
      users: [{ data: [], error: null }],
      rooms: [{ data: [], error: null }],
    });

    const rows = await listRecentCountChanges(sb, ORG);

    expect(rows[0]?.undoable).toBe(false);
    expect(rows[0]?.blockedReason).toBe(
      'undoing it would take the count below zero — 5 on hand, 8 to take back',
    );
  });

  it('does not offer to undo a merge marker, which changed no count', async () => {
    // merge_inventory_skus writes a zero-delta History row; reversing it asks
    // apply_inventory_change for a zero change, which it always refuses.
    const { sb } = makeSb({
      inventory_changes: [
        { data: [changeRow({ quantity_delta: 0, source: 'manual' })], error: null },
        { data: [], error: null },
      ],
      inventory_items: [
        {
          data: [
            { id: GLOVES, display_name: 'Nitrile Gloves', quantity_on_hand: 32, room_id: null },
          ],
          error: null,
        },
      ],
      users: [{ data: [], error: null }],
      rooms: [{ data: [], error: null }],
    });

    const rows = await listRecentCountChanges(sb, ORG);

    expect(rows[0]?.undoable).toBe(false);
    expect(rows[0]?.blockedReason).toBe(
      'that entry records a merge and changed no count — there is nothing to undo',
    );
  });

  it('narrows to one change id or one item, and caps the window', async () => {
    const { sb, recorded } = makeSb({
      inventory_changes: [{ data: [], error: null }],
    });

    await listRecentCountChanges(sb, ORG, { changeId: CHANGE_B, itemId: GLOVES, limit: 9999 });

    expect(filters(recorded, 'inventory_changes', 'eq')).toContainEqual(['id', CHANGE_B]);
    expect(filters(recorded, 'inventory_changes', 'eq')).toContainEqual([
      'inventory_item_id',
      GLOVES,
    ]);
    const [limit] = filters(recorded, 'inventory_changes', 'limit');
    expect(limit?.[0]).toBe(100);
    // Nothing came back, so none of the join reads ran.
    expect(recorded).toHaveLength(1);
  });

  it('throws the query error rather than reporting an empty ledger', async () => {
    const { sb } = makeSb({
      inventory_changes: [{ data: null, error: { message: 'schema cache miss' } }],
    });

    await expect(listRecentCountChanges(sb, ORG)).rejects.toThrow('schema cache miss');
  });
});
