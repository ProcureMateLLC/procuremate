import { describe, it, expect } from 'vitest';
import { buildLowStock, LOW_STOCK_ITEM_CAP, type LowStockItem } from '../low-stock';
import { buildReorderBoard, summarizeReorderBoard } from '@/lib/buy/reorder-board';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';

function rec(over: Partial<ProductRoomRecord> & { itemId: string }): ProductRoomRecord {
  return {
    productKey: 'p-gloves',
    productName: 'Gloves',
    buildingId: 'b-1',
    buildingName: 'Main',
    roomId: 'r-1',
    roomName: 'Storage',
    onhand: 0,
    par: 5,
    parExplicit: true,
    ...over,
  };
}

/** A stock row with NO target set — par 0, the loader's `parFields(null)` shape. */
function noTargetRec(over: Partial<ProductRoomRecord> & { itemId: string }): ProductRoomRecord {
  return rec({ par: 0, parExplicit: false, ...over });
}

/** Narrow to a variant, failing loudly rather than returning undefined. */
function restock(item: LowStockItem | undefined): Extract<LowStockItem, { verdict: 'restock' }> {
  if (item?.verdict !== 'restock') throw new Error(`expected a restock line, got ${item?.verdict}`);
  return item;
}
function move(item: LowStockItem | undefined): Extract<LowStockItem, { verdict: 'move' }> {
  if (item?.verdict !== 'move') throw new Error(`expected a move line, got ${item?.verdict}`);
  return item;
}

describe('buildLowStock', () => {
  // ── PM-432: par-less rows are unmeasured, never "low stock" ───────────────
  it('excludes no-target rows from the lines and counts them separately', () => {
    const records = [
      noTargetRec({ itemId: 'i-unset', productKey: 'p-unset', productName: 'Unset', onhand: 0 }),
      rec({ itemId: 'i-real', productKey: 'p-real', productName: 'Real', onhand: 1, par: 5 }),
    ];

    const result = buildLowStock(records);

    // The par-less row — empty though it is — is not a line or a summary count.
    expect(result.items.map((i) => i.productName)).toEqual(['Real']);
    expect(result.summary).toMatchObject({ buy: 1, move: 0, attention: 1 });
    // …but it is disclosed, so Argus can say "1 item has no target set".
    expect(result.noTargetRows).toBe(1);
    expect(result.stockRowsWithPar).toBe(1);
    expect(result.stockRowsTotal).toBe(2);
  });

  it('is empty (with the no-target count) when NOTHING has a target set', () => {
    const result = buildLowStock([
      noTargetRec({ itemId: 'i-1', productKey: 'p-a', onhand: 0 }),
      noTargetRec({ itemId: 'i-2', productKey: 'p-b', onhand: 40 }),
    ]);

    expect(result.items).toEqual([]);
    expect(result.summary.attention).toBe(0);
    expect(result.noTargetRows).toBe(2);
    expect(result.stockRowsWithPar).toBe(0);
  });

  it('returns a move (not a buy) when a sibling room covers the shortage', () => {
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'i-short', roomId: 'r-1', roomName: 'Break Room', onhand: 0, par: 5 }),
      rec({ itemId: 'i-full', roomId: 'r-2', roomName: 'Storage', onhand: 20, par: 5 }),
    ];

    const item = move(buildLowStock(records).items[0]);

    expect(item.moves).toEqual([{ from: 'Storage', to: 'Break Room', quantity: 5 }]);
    expect(item.moveQty).toBe(5);
    // Grounded on the GIVING room — the source a move-stock card transfers from.
    expect(item.fromItemId).toBe('i-full');
    expect(buildLowStock(records).summary).toMatchObject({ buy: 0, move: 1 });
  });

  it('never offers a no-target room as the giver of a move', () => {
    // A par-less room holding plenty is unmeasured, not surplus: the short room
    // is a BUY, and the par-less room's stock stays put (PM-432).
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'i-short', roomId: 'r-1', roomName: 'Break Room', onhand: 0, par: 5 }),
      noTargetRec({ itemId: 'i-unmeasured', roomId: 'r-2', roomName: 'Storage', onhand: 50 }),
    ];

    const result = buildLowStock(records);

    expect(result.items).toHaveLength(1);
    expect(restock(result.items[0]).buyQty).toBe(5);
    expect(result.summary).toMatchObject({ buy: 1, move: 0 });
  });

  it('grounds a restock on the neediest short room so a quantity edit lands there', () => {
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'i-a', roomId: 'r-1', roomName: 'Closet A', onhand: 4, par: 5 }),
      rec({ itemId: 'i-b', roomId: 'r-2', roomName: 'Closet B', onhand: 0, par: 20 }),
    ];

    const item = restock(buildLowStock(records).items[0]);

    expect(item.itemId).toBe('i-b');
    expect(item.buyQty).toBe(21);
    expect(item.rooms).toEqual([
      { roomName: 'Closet B', onhand: 0, par: 20, short: 20 },
      { roomName: 'Closet A', onhand: 4, par: 5, short: 1 },
    ]);
  });

  it('grounds unassigned stock on the right row despite the shared sentinel roomId', () => {
    // Every unplaced row collapses to roomId 'none' (reorder-board-load), so
    // grounding by roomId would return whichever came first — here the FULL one.
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'i-full', roomId: 'none', roomName: 'Unassigned', onhand: 4, par: 5 }),
      rec({ itemId: 'i-empty', roomId: 'none', roomName: 'Unassigned', onhand: 0, par: 20 }),
    ];

    expect(restock(buildLowStock(records).items[0]).itemId).toBe('i-empty');
  });

  it('grounds a multi-source move on the LARGEST giver, not merely the first', () => {
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'i-need', roomId: 'r-1', roomName: 'A', onhand: 0, par: 10 }),
      rec({ itemId: 'i-small', roomId: 'r-2', roomName: 'B', onhand: 7, par: 5 }),
      rec({ itemId: 'i-big', roomId: 'r-3', roomName: 'C', onhand: 13, par: 5 }),
    ];

    const item = move(buildLowStock(records).items[0]);

    expect(item.moves).toHaveLength(2);
    expect(item.moveQty).toBe(10);
    expect(item.fromItemId).toBe('i-big');
  });

  it('reports par coverage in stock ROWS, distinct from the per-product summary', () => {
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'i-1', productKey: 'p-a', onhand: 0, par: 8 }),
      noTargetRec({ itemId: 'i-2', productKey: 'p-b', onhand: 0 }),
      noTargetRec({ itemId: 'i-3', productKey: 'p-c', onhand: 0 }),
    ];

    const result = buildLowStock(records);

    expect(result.stockRowsWithPar).toBe(1);
    expect(result.stockRowsTotal).toBe(3);
    expect(result.noTargetRows).toBe(2);
  });

  it('is empty and calm when every room is at or above par', () => {
    const result = buildLowStock([rec({ itemId: 'i-1', onhand: 50, par: 5 })]);

    expect(result.items).toEqual([]);
    expect(result.summary.attention).toBe(0);
    expect(result.truncated).toBe(false);
    expect(result.noTargetRows).toBe(0);
  });

  it('lists buys before moves, each worst-first', () => {
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'm-1', productKey: 'p-move', productName: 'Movable', roomId: 'r-1', roomName: 'A', onhand: 0, par: 5 }), // prettier-ignore
      rec({ itemId: 'm-2', productKey: 'p-move', productName: 'Movable', roomId: 'r-2', roomName: 'B', onhand: 30, par: 5 }), // prettier-ignore
      rec({ itemId: 's-1', productKey: 'p-small', productName: 'Small', onhand: 4, par: 5 }),
      rec({ itemId: 'b-1', productKey: 'p-big', productName: 'Big', onhand: 0, par: 40 }),
    ];

    const result = buildLowStock(records);

    expect(result.items.map((i) => i.productName)).toEqual(['Big', 'Small', 'Movable']);
    expect(result.items.map((i) => i.verdict)).toEqual(['restock', 'restock', 'move']);
  });

  it('keeps buildings separate — surplus is never pulled across them', () => {
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'i-1', buildingId: 'b-1', buildingName: 'North', onhand: 0, par: 5 }),
      rec({ itemId: 'i-2', buildingId: 'b-2', buildingName: 'South', onhand: 50, par: 5 }),
    ];

    const result = buildLowStock(records);

    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.verdict).toBe('restock');
    expect(result.items[0]?.buildingName).toBe('North');
  });

  // ── The contract that Argus's headline depends on ────────────────────────
  it('emits one line PER BUILDING while the summary counts distinct PRODUCTS', () => {
    // One product short in two buildings: two actionable lines, but the
    // dashboard counts it once. Argus must lead with summary.buy, never
    // items.length, or it will claim two criticals where the card shows one.
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'i-1', buildingId: 'b-1', buildingName: 'North', onhand: 0, par: 5 }),
      rec({ itemId: 'i-2', buildingId: 'b-2', buildingName: 'South', onhand: 0, par: 5 }),
    ];

    const result = buildLowStock(records);

    expect(result.items).toHaveLength(2);
    expect(result.summary.buy).toBe(1);
    expect(result.summary.attention).toBe(1);
  });

  it('counts a product that is a buy in one building and a move in another once', () => {
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'i-short', buildingId: 'b-1', buildingName: 'North', onhand: 0, par: 5 }),
      rec({ itemId: 'm-need', buildingId: 'b-2', buildingName: 'South', roomId: 'r-a', roomName: 'A', onhand: 0, par: 5 }), // prettier-ignore
      rec({ itemId: 'm-give', buildingId: 'b-2', buildingName: 'South', roomId: 'r-b', roomName: 'B', onhand: 30, par: 5 }), // prettier-ignore
    ];

    const result = buildLowStock(records);

    expect(result.items.map((i) => i.verdict)).toEqual(['restock', 'move']);
    // restock > move: the product is counted once, as a buy.
    expect(result.summary).toMatchObject({ buy: 1, move: 0, attention: 1 });
  });

  it('caps the payload but keeps the summary totals exact', () => {
    const records = Array.from({ length: LOW_STOCK_ITEM_CAP + 10 }, (_, i) =>
      rec({ itemId: `i-${i}`, productKey: `p-${i}`, productName: `P${i}`, onhand: 0, par: 5 }),
    );

    const result = buildLowStock(records);

    expect(result.items).toHaveLength(LOW_STOCK_ITEM_CAP);
    expect(result.truncated).toBe(true);
    expect(result.linesTotal).toBe(LOW_STOCK_ITEM_CAP + 10);
    expect(result.summary.buy).toBe(LOW_STOCK_ITEM_CAP + 10);
  });

  it('matches the dashboard summary over a mixed multi-building set', () => {
    // Not a tautology guard (both call summarizeReorderBoard); this pins that
    // buildLowStock reports the FACILITY-WIDE, product-deduped summary rather
    // than something derived from its own per-building line list.
    const records: ProductRoomRecord[] = [
      rec({ itemId: 'a1', productKey: 'p-a', buildingId: 'b-1', onhand: 0, par: 5 }),
      rec({ itemId: 'a2', productKey: 'p-a', buildingId: 'b-2', onhand: 0, par: 5 }),
      rec({ itemId: 'b1', productKey: 'p-b', buildingId: 'b-1', roomId: 'x', roomName: 'X', onhand: 0, par: 5 }), // prettier-ignore
      rec({ itemId: 'b2', productKey: 'p-b', buildingId: 'b-1', roomId: 'y', roomName: 'Y', onhand: 40, par: 5 }), // prettier-ignore
      rec({ itemId: 'c1', productKey: 'p-c', buildingId: 'b-1', onhand: 99, par: 5 }),
    ];

    const result = buildLowStock(records);

    expect(result.summary).toEqual(summarizeReorderBoard(buildReorderBoard(records), null));
    expect(result.summary).toMatchObject({ buy: 1, move: 1, attention: 2 });
    expect(result.items).toHaveLength(3); // p-a twice (two buildings) + p-b once
  });
});
