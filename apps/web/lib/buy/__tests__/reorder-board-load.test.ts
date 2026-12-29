import { describe, it, expect, vi } from 'vitest';
import { effectivePar, parFields, loadProductRoomRecords } from '../reorder-board-load';
import { buildReorderBoard } from '../reorder-board';

describe('effectivePar', () => {
  it('uses the configured reorder point when one is set', () => {
    expect(effectivePar(12)).toBe(12);
  });

  it('returns 0 ("no target") when none is set (null or 0)', () => {
    // PM-432 superseded the PM-160 assumed-threshold fallback: an unset par
    // means unmeasured — no shortfall, no surplus — never an invented target.
    expect(effectivePar(null)).toBe(0);
    expect(effectivePar(0)).toBe(0);
  });

  it('parFields pairs the no-target sentinel with parExplicit: false', () => {
    expect(parFields(null)).toEqual({ par: 0, parExplicit: false });
    expect(parFields(0)).toEqual({ par: 0, parExplicit: false });
    expect(parFields(7)).toEqual({ par: 7, parExplicit: true });
  });
});

describe('no-target rows on the board', () => {
  it('produces no shortfall for a par-less row — even at quantity 0', () => {
    const records = [
      {
        productKey: 'p-gloves',
        productName: 'Gloves',
        itemId: 'i-1',
        buildingId: 'b-1',
        roomId: 'r-1',
        roomName: 'Storage',
        onhand: 0,
        ...parFields(null),
      },
    ];
    const board = buildReorderBoard(records);
    expect(board.buys).toEqual([]);
    expect(board.rebalances).toEqual([]);
  });
});

// A minimal Supabase-like builder: the terminal await resolves to {data,error}.
// `from` is the constructor seam — each call builds a FRESH query, so counting
// `from` invocations proves whether withTransientRetry rebuilt the query (it
// MUST, because a real Supabase builder executes once) rather than re-awaiting a
// spent builder — the exact regression the retry contract guards against.
function makeSb(results: { data: unknown; error: unknown }[]) {
  let build = 0;
  const from = vi.fn(() => {
    const result = results[Math.min(build, results.length - 1)];
    build += 1;
    const builder: Record<string, unknown> = {
      select: () => builder,
      eq: () => builder,
      is: () => builder,
      order: () => builder,
      limit: () => builder,
      gt: () => builder,
      then: (onF: (v: unknown) => unknown) => Promise.resolve(result).then(onF),
    };
    return builder;
  });
  return { sb: { from } as never, from };
}

const schemaCacheError = {
  code: 'PGRST200',
  message:
    "Could not find a relationship between 'inventory_items' and 'rooms' in the schema cache",
};

describe('loadProductRoomRecords — schema-cache retry wiring', () => {
  it('rebuilds the query and retries on a schema-cache error, then returns data', async () => {
    const { sb, from } = makeSb([
      { data: null, error: schemaCacheError }, // first build: transient reload window
      { data: [], error: null }, // second build: recovered
    ]);

    const records = await loadProductRoomRecords(sb, 'org-1');

    // Two builds = the retry thunk reconstructed the query (not a reused builder).
    expect(from).toHaveBeenCalledTimes(2);
    expect(records).toEqual([]);
  });

  it('does not retry a non-schema-cache error (throws immediately)', async () => {
    const { sb, from } = makeSb([{ data: null, error: { code: 'PGRST116', message: 'no rows' } }]);
    await expect(loadProductRoomRecords(sb, 'org-1')).rejects.toThrow(/no rows/);
    expect(from).toHaveBeenCalledTimes(1);
  });
});

describe('loadProductRoomRecords — complete keyset read', () => {
  it('continues past one internal batch in stable id order', async () => {
    const rows = Array.from({ length: 501 }, (_, index) => ({
      id: `item-${String(index).padStart(4, '0')}`,
      display_name: `Item ${index}`,
      canonical_item_id: `canonical-${index}`,
      quantity_on_hand: index,
      reorder_point: 5,
      room_id: 'room-1',
      rooms: {
        id: 'room-1',
        name: 'Supply',
        location_id: 'building-1',
        building: { name: 'Main' },
      },
    }));
    const observedCursors: (string | null)[] = [];
    const from = vi.fn(() => {
      let cursor: string | null = null;
      const builder: Record<string, unknown> = {
        select: () => builder,
        eq: () => builder,
        is: () => builder,
        order: () => builder,
        limit: () => builder,
        gt: (_column: string, value: string) => {
          cursor = value;
          return builder;
        },
        then: (onF: (value: unknown) => unknown) => {
          observedCursors.push(cursor);
          const start = cursor ? rows.findIndex((candidate) => candidate.id === cursor) + 1 : 0;
          return Promise.resolve({
            data: rows.slice(start, start + 500),
            error: null,
          }).then(onF);
        },
      };
      return builder;
    });

    const records = await loadProductRoomRecords({ from } as never, 'org-1');

    expect(records).toHaveLength(501);
    expect(records.at(-1)).toMatchObject({
      itemId: 'item-0500',
      productName: 'Item 500',
    });
    expect(observedCursors).toEqual([null, 'item-0499']);
    expect(from).toHaveBeenCalledTimes(2);
  });
});

describe('loadProductRoomRecords — relation normalization', () => {
  it('resolves singleton room/building arrays and fails closed for empty arrays', async () => {
    const { sb } = makeSb([
      {
        data: [
          {
            id: 'empty-room',
            display_name: 'Empty room embed',
            canonical_item_id: 'canonical-empty-room',
            quantity_on_hand: 4,
            reorder_point: 8,
            room_id: 'room-fk',
            rooms: [],
          },
          {
            id: 'single-room',
            display_name: 'Single room embed',
            canonical_item_id: 'canonical-single-room',
            quantity_on_hand: 4,
            reorder_point: 8,
            room_id: 'room-single',
            rooms: [
              {
                id: 'room-single',
                name: 'Supply',
                location_id: 'building-single',
                building: { name: 'Main' },
              },
            ],
          },
          {
            id: 'empty-building',
            display_name: 'Empty building embed',
            canonical_item_id: 'canonical-empty-building',
            quantity_on_hand: 4,
            reorder_point: 8,
            room_id: 'room-empty-building',
            rooms: {
              id: 'room-empty-building',
              name: 'Closet',
              location_id: 'building-fk',
              building: [],
            },
          },
          {
            id: 'single-building',
            display_name: 'Single building embed',
            canonical_item_id: 'canonical-single-building',
            quantity_on_hand: 4,
            reorder_point: 8,
            room_id: 'room-single-building',
            rooms: {
              id: 'room-single-building',
              name: 'Pantry',
              location_id: 'building-array',
              building: [{ name: 'Annex' }],
            },
          },
        ],
        error: null,
      },
    ]);

    const records = await loadProductRoomRecords(sb, 'org-1');

    expect(records[0]).toMatchObject({
      itemId: 'empty-room',
      buildingId: 'unresolved-room:room-fk',
      roomId: 'room-fk',
      roomName: 'Unassigned',
    });
    expect(records[0]?.buildingName).toBeUndefined();
    expect(records[0]?.buildingResolved).toBe(false);
    expect(records[1]).toMatchObject({
      itemId: 'single-room',
      buildingId: 'building-single',
      buildingName: 'Main',
      roomId: 'room-single',
      roomName: 'Supply',
    });
    expect(records[1]?.buildingResolved).toBeUndefined();
    expect(records[2]).toMatchObject({
      itemId: 'empty-building',
      buildingId: 'building-fk',
      roomId: 'room-empty-building',
      roomName: 'Closet',
    });
    expect(records[2]?.buildingName).toBeUndefined();
    expect(records[2]?.buildingResolved).toBeUndefined();
    expect(records[3]).toMatchObject({
      itemId: 'single-building',
      buildingId: 'building-array',
      buildingName: 'Annex',
      roomId: 'room-single-building',
      roomName: 'Pantry',
    });
    expect(records[3]?.buildingResolved).toBeUndefined();
  });

  it('fails closed for plural room and building embeds instead of trusting array order', async () => {
    const { sb } = makeSb([
      {
        data: [
          {
            id: 'multi-room',
            display_name: 'Gloves',
            canonical_item_id: 'canonical-gloves',
            quantity_on_hand: 4,
            reorder_point: 8,
            room_id: 'room-fk',
            rooms: [
              {
                id: 'room-first',
                name: 'First',
                location_id: 'building-first',
                building: { name: 'First building' },
              },
              {
                id: 'room-second',
                name: 'Second',
                location_id: 'building-second',
                building: { name: 'Second building' },
              },
            ],
          },
          {
            id: 'multi-building',
            display_name: 'Soap',
            canonical_item_id: 'canonical-soap',
            quantity_on_hand: 4,
            reorder_point: 8,
            room_id: 'room-one',
            rooms: {
              id: 'room-one',
              name: 'Supply',
              location_id: 'building-fk',
              building: [{ name: 'First building' }, { name: 'Second building' }],
            },
          },
        ],
        error: null,
      },
    ]);

    const records = await loadProductRoomRecords(sb, 'org-1');

    expect(records[0]).toMatchObject({
      itemId: 'multi-room',
      buildingId: 'unresolved-room:room-fk',
      roomId: 'room-fk',
      roomName: 'Unassigned',
    });
    expect(records[0]?.buildingName).toBeUndefined();
    expect(records[0]?.buildingResolved).toBe(false);
    expect(records[1]).toMatchObject({
      itemId: 'multi-building',
      buildingId: 'building-fk',
      roomId: 'room-one',
      roomName: 'Supply',
    });
    expect(records[1]?.buildingName).toBeUndefined();
    expect(records[1]?.buildingResolved).toBeUndefined();
  });

  it('isolates unresolved buildings so same-product rows cannot create a false move', async () => {
    const { sb } = makeSb([
      {
        data: [
          {
            id: 'short-row',
            display_name: 'Gloves',
            canonical_item_id: 'canonical-gloves',
            quantity_on_hand: 0,
            reorder_point: 5,
            room_id: 'short-room',
            rooms: [],
          },
          {
            id: 'surplus-row',
            display_name: 'Gloves',
            canonical_item_id: 'canonical-gloves',
            quantity_on_hand: 10,
            reorder_point: 5,
            room_id: null,
            rooms: null,
          },
        ],
        error: null,
      },
    ]);

    const records = await loadProductRoomRecords(sb, 'org-1');
    expect(records.map(({ itemId, buildingId }) => [itemId, buildingId])).toEqual([
      ['short-row', 'unresolved-room:short-room'],
      ['surplus-row', 'unresolved-item:surplus-row'],
    ]);
    const board = buildReorderBoard(records);

    expect(board.rebalances).toEqual([]);
    expect(board.buys).toHaveLength(1);
    expect(board.buys[0]).toMatchObject({
      buildingId: 'unresolved-room:short-room',
      productKey: 'canonical-gloves',
      buyQty: 5,
      sources: [],
      coverableByMove: 0,
    });
  });
});
