import { describe, expect, it } from 'vitest';
import type { BuyLine, ReorderBoard } from '@/lib/buy/reorder-board';
import {
  buildLowStockNotice,
  LOW_STOCK_ITEM_LIST_HREF,
  LOW_STOCK_RESTOCK_LIST_HREF,
  lowStockHrefFor,
  suggestedAlertLevel,
} from '../low-stock-notice';

function buy(over: Partial<BuyLine> & Pick<BuyLine, 'productKey' | 'productName'>): BuyLine {
  return {
    buildingId: 'b-main',
    buildingName: 'Main building',
    locOnhand: 2,
    locPar: 3,
    buyQty: 1,
    rooms: [
      {
        roomId: 'r-1',
        roomName: 'Room 1',
        itemId: `item-${over.productKey}`,
        onhand: 2,
        par: 3,
        short: 1,
      },
    ],
    putaway: [{ roomName: 'Room 1', qty: 1 }],
    sources: [],
    coverableByMove: 0,
    ...over,
  };
}

const board = (buys: BuyLine[], rebalances: ReorderBoard['rebalances'] = []): ReorderBoard => ({
  buys,
  rebalances,
});

describe('buildLowStockNotice', () => {
  it('says nothing when the engine has nothing to buy', () => {
    expect(buildLowStockNotice(board([]))).toBeNull();
  });

  it('never counts a move: a product a sibling room covers stays on Buy › Move', () => {
    const notice = buildLowStockNotice(
      board(
        [],
        [
          {
            productKey: 'name:soap',
            productName: 'Soap',
            buildingId: 'b-main',
            buildingName: 'Main building',
            moves: [],
            rooms: [],
          },
        ],
      ),
    );
    expect(notice).toBeNull();
  });

  it('names one product and its building, with a cart link and an item link', () => {
    const notice = buildLowStockNotice(
      board([buy({ productKey: 'item:listerine-1', productName: 'Listerine Cool Mint' })]),
    )!;
    expect(notice.title).toBe('Listerine Cool Mint is running low in Main building');
    expect(notice.context).toBeNull();
    expect(notice.productKeys).toEqual(['item:listerine-1']);
    expect(notice.restockHref).toBe('/buy?q=Listerine%20Cool%20Mint&cart=item%3Alisterine-1');
    expect(notice.itemHref).toBe('/inventory/item-item:listerine-1');
    expect(lowStockHrefFor(notice, true)).toBe(notice.restockHref);
    expect(lowStockHrefFor(notice, false)).toBe(notice.itemHref);
  });

  it('says how many buildings when one product is short in several', () => {
    const notice = buildLowStockNotice(
      board([
        buy({ productKey: 'name:gloves', productName: 'Gloves' }),
        buy({
          productKey: 'name:gloves',
          productName: 'Gloves',
          buildingId: 'b-annex',
          buildingName: 'Annex',
          buyQty: 4,
        }),
      ]),
    )!;
    expect(notice.title).toBe('Gloves is running low in 2 buildings');
    expect(notice.products[0]).toMatchObject({
      buyQty: 5,
      onHand: 4,
      target: 6,
      buildingNames: ['Main building', 'Annex'],
    });
  });

  it('leaves the building out when the building has no name', () => {
    const notice = buildLowStockNotice(
      board([buy({ productKey: 'name:tea', productName: 'Tea', buildingName: null })]),
    )!;
    expect(notice.title).toBe('Tea is running low');
  });

  it('opens the neediest short room’s item', () => {
    const notice = buildLowStockNotice(
      board([
        buy({
          productKey: 'name:gauze',
          productName: 'Gauze',
          rooms: [
            { roomId: 'r-1', roomName: 'Room 1', itemId: 'gauze-1', onhand: 2, par: 3, short: 1 },
            { roomId: 'r-2', roomName: 'Room 2', itemId: 'gauze-2', onhand: 0, par: 4, short: 4 },
          ],
        }),
      ]),
    )!;
    expect(notice.itemHref).toBe('/inventory/gauze-2');
  });

  it('falls back to Inventory’s Low tab when no short room has a record', () => {
    const notice = buildLowStockNotice(
      board([
        buy({
          productKey: 'name:gauze',
          productName: 'Gauze',
          rooms: [{ roomId: 'none', roomName: 'Unassigned', onhand: 0, par: 2, short: 2 }],
        }),
      ]),
    )!;
    expect(notice.itemHref).toBe(LOW_STOCK_ITEM_LIST_HREF);
  });

  it('counts several products, names the first few, and links to the lists', () => {
    const notice = buildLowStockNotice(
      board([
        buy({ productKey: 'name:wipes', productName: 'Wipes' }),
        buy({ productKey: 'name:band-aid', productName: 'Band-Aid' }),
        buy({ productKey: 'name:soap', productName: 'Soap' }),
        buy({ productKey: 'name:gauze', productName: 'Gauze' }),
      ]),
    )!;
    expect(notice.title).toBe('4 items are running low');
    expect(notice.context).toBe('Band-Aid, Gauze, Soap and 1 more');
    expect(notice.productKeys).toEqual(['name:band-aid', 'name:gauze', 'name:soap', 'name:wipes']);
    expect(notice.restockHref).toBe(LOW_STOCK_RESTOCK_LIST_HREF);
    expect(notice.itemHref).toBe(LOW_STOCK_ITEM_LIST_HREF);
  });

  it('names both of two products without "more"', () => {
    const notice = buildLowStockNotice(
      board([
        buy({ productKey: 'name:wipes', productName: 'Wipes' }),
        buy({ productKey: 'name:soap', productName: 'Soap' }),
      ]),
    )!;
    expect(notice.context).toBe('Soap and Wipes');
  });

  it('ignores a line with nothing to buy', () => {
    expect(
      buildLowStockNotice(board([buy({ productKey: 'name:x', productName: 'X', buyQty: 0 })])),
    ).toBeNull();
  });

  it('keeps a very long name to a readable title', () => {
    const notice = buildLowStockNotice(
      board([buy({ productKey: 'name:long', productName: 'A'.repeat(120) })]),
    )!;
    expect(notice.title.length).toBeLessThanOrEqual(200);
    expect(notice.title).toMatch(/^A{59}… is running low in Main building$/);
  });
});

describe('suggestedAlertLevel', () => {
  it.each([
    [0, 1],
    [1, 1],
    [2, 1],
    [3, 2],
    [4, 2],
    [24, 12],
    [-3, 1],
    [Number.NaN, 1],
  ])('suggests %s → %s', (count, level) => {
    expect(suggestedAlertLevel(count)).toBe(level);
  });
});
