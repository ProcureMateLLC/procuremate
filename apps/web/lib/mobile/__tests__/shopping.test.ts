import { describe, expect, it } from 'vitest';
import type { BuyAgainLine } from '@/lib/buy/buy-again';
import type { DealItem, DealsBoard } from '@/lib/buy/deals';
import type { UnifiedCard } from '@/lib/buy/unified-board';
import { buildMobileShopping } from '../shopping';

const againLine = (over: Partial<BuyAgainLine> = {}): BuyAgainLine => ({
  sourceOrderId: 'rec-1',
  productId: '11111111-1111-4111-8111-111111111111',
  unit: 'each',
  lastPurchase: { currency: 'USD', exponent: 2, amountMinor: '4000' },
  intervalDays: null,
  pinned: false,
  hidden: false,
  scope: 'team',
  evidenceIds: [],
  need: 0,
  qualification: 'Usual purchase; check current need',
  rankingVersion: 'repeat-purchases-v1',
  inventoryItemId: 'item-1',
  displayName: 'Nitrile gloves',
  vendorName: 'Amazon',
  vendorWebsite: 'amazon.com',
  sourceUrl: 'https://www.amazon.com/dp/B000000001',
  unitPrice: 0.18,
  quantity: '200',
  lastOrderedAt: '2026-03-14T10:00:00.000Z',
  timesOrdered: 5,
  ...over,
});

const unified = (itemId: string, sourceUrl: string | null): UnifiedCard => ({
  card: {
    state: sourceUrl ? 'found' : 'none',
    canonicalKey: `canon-${itemId}`,
    itemId,
    displayName: 'Wipes',
    category: null,
    locationCount: 1,
    urgency: 'low',
    estAnnualSavings: null,
    recId: null,
    rec: null,
    found: sourceUrl
      ? { vendorName: 'Walmart', unitPrice: 4, shipping: 0, landedCost: 4, sourceUrl }
      : null,
  },
  restock: null,
  effectiveUrgency: 'low',
});

const deal = (over: Partial<DealItem> = {}): DealItem => ({
  productKey: 'canon-item-2',
  displayName: 'Wipes',
  reason: 'You usually pay $5, lowest since March 2026',
  currentPrice: 4,
  priceDateLabel: 'Price from 3 days ago',
  card: unified('item-2', 'https://www.walmart.com/ip/123456'),
  ...over,
});

const board = (groups: DealsBoard['groups']): DealsBoard => ({
  groups,
  count: groups.reduce((n, g) => n + g.items.length, 0),
});

describe('buildMobileShopping', () => {
  it('turns each "Buy again" line into its row with the reason it is there', () => {
    expect(buildMobileShopping({ buyAgain: [againLine()], deals: board([]) }).buyAgain).toEqual([
      {
        inventoryItemId: 'item-1',
        productName: 'Nitrile gloves',
        vendorName: 'Amazon',
        reason: 'Team verified purchases: 5 · last 2026-03-14 · Usual purchase; check current need',
        unitPrice: 0.18,
      },
    ]);
  });

  it('keeps each deal’s reason and price date, pointing at the tracked item', () => {
    const { deals } = buildMobileShopping({
      buyAgain: [],
      deals: board([
        {
          key: 'lowest',
          title: "Lowest price we've seen",
          blurb: 'Below anything you have paid before.',
          items: [deal()],
        },
      ]),
    });
    expect(deals).toEqual([
      {
        title: "Lowest price we've seen",
        blurb: 'Below anything you have paid before.',
        items: [
          {
            inventoryItemId: 'item-2',
            productName: 'Wipes',
            reason: 'You usually pay $5, lowest since March 2026',
            currentPrice: 4,
            priceDateLabel: 'Price from 3 days ago',
          },
        ],
      },
    ]);
  });

  it('leaves out a deal on something not stocked, and a group left with nothing', () => {
    const { deals } = buildMobileShopping({
      buyAgain: [],
      deals: board([
        {
          key: 'good',
          title: 'Good price right now',
          blurb: 'Below your running average, but not a record.',
          items: [deal({ card: unified('item-3', null) })],
        },
        {
          key: 'consider',
          title: 'Worth considering',
          blurb: 'Relevant to your rooms, and not something you already track.',
          items: [deal({ card: null, priceDateLabel: null })],
        },
      ]),
    });
    expect(deals).toEqual([
      {
        title: 'Good price right now',
        blurb: 'Below your running average, but not a record.',
        items: [expect.objectContaining({ inventoryItemId: 'item-3' })],
      },
    ]);
  });
});
