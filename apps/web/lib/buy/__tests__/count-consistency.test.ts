import { describe, it, expect } from 'vitest';
import { buildUnifiedFeed } from '../unified-board';
import { summarizeReorderBoard } from '../reorder-board';
import { matchesFilter } from '../shop-filter';
import type { BuyCard } from '../board';
import type { BuyLine, ReorderBoard } from '../reorder-board';
import type { ActiveRecRow } from '@/lib/recommendations/reads';

/**
 * PM-430 (third occurrence of this bug class; PM-251 and PM-252 were the
 * first two): Home, the Shop tab badge, and Restock's headline + filter row
 * must all quote ONE number for "products the facility must buy". These tests
 * pin the invariant at the pure layer — every published count derives from
 * `summarizeReorderBoard(board).buy` via `buildUnifiedFeed`, so two screens
 * reading the same board CANNOT disagree.
 */

function card(over: Partial<BuyCard> & Pick<BuyCard, 'state'>): BuyCard {
  return {
    canonicalKey: 'C1',
    itemId: 'i1',
    displayName: 'Nitrile Gloves',
    category: 'supplies',
    locationCount: 1,
    urgency: 'low',
    estAnnualSavings: null,
    recId: null,
    rec: null,
    found: null,
    ...over,
  };
}

function buyLine(over: Partial<BuyLine> = {}): BuyLine {
  return {
    productKey: 'C1',
    productName: 'Nitrile Gloves',
    buildingId: 'b1',
    buildingName: 'West Bldg',
    locOnhand: 12,
    locPar: 52,
    buyQty: 40,
    rooms: [],
    putaway: [],
    sources: [],
    coverableByMove: 0,
    ...over,
  };
}

const NO_RECS = new Map<string, ActiveRecRow>();

function assertOneNumber(cards: BuyCard[], board: ReorderBoard) {
  const engineBuy = summarizeReorderBoard(board).buy;
  const feed = buildUnifiedFeed({ cards, recsById: NO_RECS, reorder: board });
  const chipRestock = feed.cards.filter((u) => matchesFilter(u, 'reorder')).length;
  // Home's card, the Shop tab badge, Restock's headline, and the "To restock"
  // chip — all four published numbers, one value.
  expect(feed.restockCount).toBe(engineBuy);
  expect(chipRestock).toBe(engineBuy);
  return feed;
}

describe('one buy count across every surface (PM-430)', () => {
  it('agrees on a plain joined board', () => {
    assertOneNumber(
      [card({ state: 'none' }), card({ state: 'none', canonicalKey: 'C2', displayName: 'Wipes' })],
      {
        buys: [buyLine(), buyLine({ productKey: 'C2', productName: 'Wipes' })],
        rebalances: [],
      },
    );
  });

  it('agrees even when an engine buy joins NO buy-board card (the 17-vs-18 bug)', () => {
    // 'C-orphan' has no card — pre-PM-430 it silently vanished from the feed,
    // so the tab said one more than the grid and chips could ever show.
    const feed = assertOneNumber([card({ state: 'none' })], {
      buys: [buyLine(), buyLine({ productKey: 'C-orphan', productName: 'Saline' })],
      rebalances: [],
    });
    const synthesized = feed.cards.find((u) => u.card.canonicalKey === 'C-orphan');
    expect(synthesized).toBeDefined();
    expect(synthesized!.card.displayName).toBe('Saline');
    expect(synthesized!.restock!.totalBuyQty).toBe(40);
  });

  it('agrees when the same product spans multiple buildings (one product, two lines)', () => {
    assertOneNumber([card({ state: 'none' })], {
      buys: [buyLine(), buyLine({ buildingId: 'b2', buildingName: 'East Bldg', buyQty: 5 })],
      rebalances: [],
    });
  });

  it('savings-only cards never inflate the buy count', () => {
    const feed = assertOneNumber(
      [
        card({ state: 'none' }),
        card({
          state: 'savings',
          canonicalKey: 'C9',
          displayName: 'Copy Paper',
          urgency: 'critical',
        }),
      ],
      { buys: [buyLine()], rebalances: [] },
    );
    // The urgency-critical savings card is not a stockout and publishes nowhere.
    expect(feed.stockoutCount).toBe(0);
  });

  it('the Out of stock chip is always a subset of To restock', () => {
    const feed = buildUnifiedFeed({
      cards: [card({ state: 'none' })],
      recsById: NO_RECS,
      reorder: {
        buys: [
          buyLine({ locOnhand: 0, rooms: [] }),
          buyLine({ productKey: 'C2', productName: 'Wipes', locOnhand: 3 }),
        ],
        rebalances: [],
      },
    });
    const out = feed.cards.filter((u) => matchesFilter(u, 'critical'));
    const restock = feed.cards.filter((u) => matchesFilter(u, 'reorder'));
    expect(out.length).toBeLessThanOrEqual(restock.length);
    for (const u of out) expect(restock).toContain(u);
    expect(feed.stockoutCount).toBe(out.length);
  });
});
