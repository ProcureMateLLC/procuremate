import { describe, it, expect } from 'vitest';
import type { UnifiedCard } from '@/lib/buy/unified-board';
import type { PriceMetrics } from '@/lib/buy-agent/price-metrics';
import type { Urgency } from '@/lib/buy/unified-board';
import { buildDealsBoard, type DealCandidate } from '../deals';

function card(name: string, urgency: Urgency = 'low', totalBuyQty = 0): UnifiedCard {
  return {
    card: { displayName: name },
    restock: totalBuyQty > 0 ? { totalBuyQty } : null,
    effectiveUrgency: urgency,
  } as unknown as UnifiedCard;
}

/** The board's clock; every price below is one day old unless a test says otherwise. */
const NOW = '2026-09-23T15:00:00.000Z';
const daysAgo = (days: number): string =>
  new Date(Date.parse(NOW) - days * 86_400_000).toISOString();

function metrics(over: Partial<PriceMetrics>): PriceMetrics {
  return {
    sampleSize: 6,
    current: null,
    currentObservedAt: daysAgo(1),
    low: null,
    high: null,
    average: null,
    median: null,
    trend30: null,
    trend60: null,
    trend90: null,
    volatility: null,
    lastChange: null,
    pctFromBaseline: null,
    ...over,
  };
}

function candidate(
  name: string,
  m: Partial<PriceMetrics>,
  urgency: Urgency = 'low',
  qty = 0,
): DealCandidate {
  return { card: card(name, urgency, qty), productKey: name, metrics: metrics(m) };
}

const NONE = { candidates: [], consider: [], now: NOW };

describe('buildDealsBoard — the honesty rule', () => {
  it('never shows an item that is already Critical, Low or Reorder', () => {
    // If an item is urgent it belongs in the queue with its price. This is what
    // went wrong with the old deals row that repeated the same items three times.
    const board = buildDealsBoard({
      ...NONE,
      candidates: [
        candidate('Critical thing', { current: 1, low: 1, average: 5 }, 'critical'),
        candidate('High thing', { current: 1, low: 1, average: 5 }, 'high'),
        candidate('Medium thing', { current: 1, low: 1, average: 5 }, 'medium'),
        candidate('Below par thing', { current: 1, low: 1, average: 5 }, 'low', 4),
      ],
    });
    expect(board.count).toBe(0);
    expect(board.groups).toEqual([]);
  });
});

describe('buildDealsBoard — lowest price we have seen', () => {
  it('states what you usually pay and when the last record was', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [candidate('Gloves', { current: 40, low: 40, average: 48, sampleSize: 9 })],
      previousLowAt: new Map([['Gloves', '2026-02-11T00:00:00Z']]),
    });
    const item = board.groups[0]?.items[0];
    expect(board.groups[0]?.key).toBe('lowest');
    expect(item?.reason).toBe('You usually pay $48, lowest since February 2026');
  });

  it('tolerates a rounding-level miss so a cent does not demote a record', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [candidate('Gloves', { current: 40.2, low: 40, average: 48 })],
    });
    expect(board.groups[0]?.key).toBe('lowest');
  });

  it('will not call a single observation a record', () => {
    // With one data point the price is not low, it is simply the only thing known.
    const board = buildDealsBoard({
      ...NONE,
      candidates: [candidate('Gloves', { current: 40, low: 40, average: 40, sampleSize: 1 })],
    });
    expect(board.count).toBe(0);
  });

  it('falls back to a plain claim when there is no earlier low to date', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [candidate('Gloves', { current: 40, low: 40, average: 48 })],
    });
    expect(board.groups[0]?.items[0]?.reason).toContain('the lowest we have recorded');
  });
});

describe('buildDealsBoard — good price right now', () => {
  it('is honest about being ordinary-good rather than manufacturing urgency', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [candidate('Wipes', { current: 42, low: 30, average: 50 })],
    });
    const item = board.groups[0]?.items[0];
    expect(board.groups[0]?.key).toBe('good');
    expect(item?.reason).toBe('16% below your average of $50 — a good price, not a record');
  });

  it('ignores a price that is barely under the average', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [candidate('Wipes', { current: 49, low: 30, average: 50 })],
    });
    expect(board.count).toBe(0);
  });

  it('ignores a price at or above the average', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [candidate('Wipes', { current: 55, low: 30, average: 50 })],
    });
    expect(board.count).toBe(0);
  });

  it('skips a product with no price at all rather than guessing', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [candidate('Mystery', { current: null, average: 50 })],
    });
    expect(board.count).toBe(0);
  });
});

describe('buildDealsBoard — every price says when it is from', () => {
  // An old price is still a deal worth a look, but never passed off as today's:
  // each row carries its date, worked out on the server from the board's clock.
  it('dates a recent price in days', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [
        candidate('Wipes', { current: 42, low: 30, average: 50, currentObservedAt: daysAgo(3) }),
      ],
    });
    expect(board.groups[0]?.items[0]?.priceDateLabel).toBe('Price from 3 days ago');
  });

  it('keeps an old price, with its calendar date', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [
        candidate('Wipes', {
          current: 42,
          low: 30,
          average: 50,
          currentObservedAt: '2026-08-24T09:00:00.000Z',
        }),
      ],
    });
    expect(board.groups[0]?.key).toBe('good');
    expect(board.groups[0]?.items[0]?.priceDateLabel).toBe('Price from Aug 24');
  });

  it('shows no date rather than inventing one when the price has none', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [
        candidate('Gloves', { current: 40, low: 40, average: 48, currentObservedAt: null }),
      ],
    });
    expect(board.groups[0]?.items[0]?.priceDateLabel).toBeNull();
  });
});

describe('buildDealsBoard — worth considering', () => {
  it('carries each suggestion’s stated reason through, and marks it not-stocked', () => {
    const board = buildDealsBoard({
      ...NONE,
      consider: [
        {
          productKey: 'sharps-bin',
          displayName: 'Sharps disposal container',
          reason: 'Clinic A stocks needles but has no disposal container',
          currentPrice: 24,
        },
      ],
    });
    const group = board.groups.find((g) => g.key === 'consider');
    expect(group?.items[0]?.reason).toBe('Clinic A stocks needles but has no disposal container');
    // Null card is what marks it "Not stocked" at the render layer.
    expect(group?.items[0]?.card).toBeNull();
    // A suggestion carries no observation date, so none is shown.
    expect(group?.items[0]?.priceDateLabel).toBeNull();
  });
});

describe('buildDealsBoard — shape', () => {
  it('drops empty groups instead of rendering empty headings', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [candidate('Wipes', { current: 42, low: 30, average: 50 })],
    });
    expect(board.groups.map((g) => g.key)).toEqual(['good']);
  });

  it('counts every item across groups for the chip badge', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [
        candidate('Gloves', { current: 40, low: 40, average: 48 }),
        candidate('Wipes', { current: 42, low: 30, average: 50 }),
      ],
      consider: [
        { productKey: 'x', displayName: 'Sharps bin', reason: 'because', currentPrice: 9 },
      ],
    });
    expect(board.count).toBe(3);
    expect(board.groups.map((g) => g.key)).toEqual(['lowest', 'good', 'consider']);
  });

  it('puts the biggest-ticket item first, where the money is', () => {
    const board = buildDealsBoard({
      ...NONE,
      candidates: [
        candidate('Cheap', { current: 4, low: 10, average: 20 }),
        candidate('Pricey', { current: 90, low: 200, average: 300 }),
      ],
    });
    expect(board.groups[0]?.items.map((i) => i.displayName)).toEqual(['Pricey', 'Cheap']);
  });
});
