import { describe, it, expect } from 'vitest';
import { buildUnifiedFeed, type UnifiedCard } from '../unified-board';
import type { BuyCard } from '../board';
import type { BuyLine, ReorderBoard } from '../reorder-board';
import type { ActiveRecRow } from '@/lib/recommendations/reads';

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

// ActiveRecRow is large; the builder only reads a handful of fields. Cast a
// partial so the fixtures stay legible.
function rec(over: Partial<ActiveRecRow> = {}): ActiveRecRow {
  return {
    id: 'rec-1',
    inventory_item_id: 'i1',
    status: 'active',
    urgency_level: 'low',
    verdict: 'BUY_SOON',
    price_context: null,
    inventory_items: {
      display_name: 'Nitrile Gloves',
      category: 'supplies',
      quantity_on_hand: 5,
      reorder_point: 10,
    },
    ...over,
  } as unknown as ActiveRecRow;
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

const emptyReorder: ReorderBoard = { buys: [], rebalances: [] };

function find(feed: ReturnType<typeof buildUnifiedFeed>, itemKey: string): UnifiedCard | undefined {
  return feed.cards.find((c) => c.card.canonicalKey === itemKey);
}

describe('buildUnifiedFeed', () => {
  it('returns one flat list with every product — unpriced items included', () => {
    const feed = buildUnifiedFeed({
      cards: [
        card({ state: 'savings', recId: 'rec-1', urgency: 'low', estAnnualSavings: 200 }),
        card({ state: 'none', canonicalKey: 'C2', itemId: 'i2', displayName: 'Paper Towels' }),
        card({ state: 'found', canonicalKey: 'C3', itemId: 'i3', displayName: 'Bleach' }),
      ],
      recsById: new Map([['rec-1', rec()]]),
      reorder: emptyReorder,
    });
    expect(feed.cards).toHaveLength(3);
  });

  it('attaches the restock shortfall to a savings card and escalates an empty building to critical', () => {
    const feed = buildUnifiedFeed({
      cards: [card({ state: 'savings', recId: 'rec-1', urgency: 'high', estAnnualSavings: 420 })],
      recsById: new Map([['rec-1', rec({ verdict: 'BUY_NOW', urgency_level: 'high' })]]),
      reorder: { buys: [buyLine({ locOnhand: 0 })], rebalances: [] },
    });
    const u = find(feed, 'C1')!;
    expect(u.restock?.totalBuyQty).toBe(40);
    expect(u.effectiveUrgency).toBe('critical');
    expect(feed.restockCount).toBe(1);
  });

  it('orders the list by urgency, then savings, then name', () => {
    const feed = buildUnifiedFeed({
      cards: [
        card({
          state: 'savings',
          recId: 'r-low',
          canonicalKey: 'LOW',
          urgency: 'low',
          estAnnualSavings: 50,
        }),
        card({
          state: 'savings',
          recId: 'r-crit',
          canonicalKey: 'CRIT',
          urgency: 'critical',
          estAnnualSavings: 10,
        }),
        card({
          state: 'savings',
          recId: 'r-low2',
          canonicalKey: 'LOW2',
          urgency: 'low',
          estAnnualSavings: 900,
        }),
      ],
      recsById: new Map([
        ['r-low', rec({ id: 'r-low' })],
        ['r-crit', rec({ id: 'r-crit', urgency_level: 'critical' })],
        ['r-low2', rec({ id: 'r-low2' })],
      ]),
      reorder: emptyReorder,
    });
    expect(feed.cards.map((c) => c.card.canonicalKey)).toEqual(['CRIT', 'LOW2', 'LOW']);
  });

  it('escalates to critical when a single short room is empty even if the building has stock', () => {
    const feed = buildUnifiedFeed({
      cards: [
        card({
          state: 'found',
          found: {
            vendorName: 'ULINE',
            unitPrice: 80,
            shipping: 9,
            landedCost: 89,
            sourceUrl: null,
          },
        }),
      ],
      recsById: new Map(),
      reorder: {
        buys: [
          buyLine({
            locOnhand: 5,
            rooms: [
              { roomId: 'rA', roomName: 'A', onhand: 0, par: 10, short: 10 },
              { roomId: 'rB', roomName: 'B', onhand: 5, par: 5, short: 0 },
            ],
          }),
        ],
        rebalances: [],
      },
    });
    expect(find(feed, 'C1')!.effectiveUrgency).toBe('critical');
    expect(feed.stockoutCount).toBe(1);
  });

  it('joins restock to a canonical-null card via the name fallback, claimed once', () => {
    const feed = buildUnifiedFeed({
      cards: [
        card({ state: 'none', canonicalKey: 'item:i1', displayName: 'Baby Wipes' }),
        card({ state: 'none', canonicalKey: 'item:i2', displayName: 'Baby Wipes' }),
      ],
      recsById: new Map(),
      reorder: {
        buys: [buyLine({ productKey: 'name:baby wipes', productName: 'Baby Wipes' })],
        rebalances: [],
      },
    });
    expect(feed.restockCount).toBe(1);
  });

  it('counts a restock-only stockout (no savings rec) in stockoutCount', () => {
    const feed = buildUnifiedFeed({
      cards: [card({ state: 'none' })],
      recsById: new Map(),
      reorder: { buys: [buyLine({ locOnhand: 0 })], rebalances: [] },
    });
    expect(feed.stockoutCount).toBe(1);
    expect(feed.totalSavings).toBe(0);
  });

  it('filters by effective urgency', () => {
    const feed = buildUnifiedFeed({
      cards: [
        card({ state: 'savings', recId: 'rec-1', urgency: 'critical', estAnnualSavings: 100 }),
        card({ state: 'none', canonicalKey: 'C2', itemId: 'i2', displayName: 'Paper' }),
      ],
      recsById: new Map([['rec-1', rec({ verdict: 'BUY_NOW', urgency_level: 'critical' })]]),
      reorder: emptyReorder,
      urgencyFilter: 'critical',
    });
    expect(feed.cards).toHaveLength(1);
    expect(feed.cards[0]!.card.canonicalKey).toBe('C1');
  });

  it('sums savings and counts criticals from the unfiltered set', () => {
    const feed = buildUnifiedFeed({
      cards: [
        card({ state: 'savings', recId: 'rec-1', urgency: 'critical', estAnnualSavings: 300 }),
        card({
          state: 'savings',
          recId: 'rec-2',
          canonicalKey: 'C2',
          itemId: 'i2',
          urgency: 'low',
          estAnnualSavings: 120,
        }),
      ],
      recsById: new Map([
        ['rec-1', rec({ id: 'rec-1', verdict: 'BUY_NOW', urgency_level: 'critical' })],
        ['rec-2', rec({ id: 'rec-2', verdict: 'SUBSTITUTE_RECOMMENDED', urgency_level: 'low' })],
      ]),
      reorder: emptyReorder,
    });
    expect(feed.totalSavings).toBe(420);
    // A critical-urgency savings rec is NOT a stockout — urgency no longer
    // publishes as "critical" anywhere (PM-430).
    expect(feed.stockoutCount).toBe(0);
    expect(feed.actionableCount).toBe(2);
  });
});
