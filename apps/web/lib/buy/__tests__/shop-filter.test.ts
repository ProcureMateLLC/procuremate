import { describe, it, expect } from 'vitest';
import type { UnifiedCard } from '@/lib/buy/unified-board';
import type { Urgency } from '@/lib/buy/unified-board';
import {
  isAlreadyQueued,
  isBelowPar,
  isFeedFilter,
  matchesFilter,
  SHOP_FILTERS,
} from '../shop-filter';

function card(urgency: Urgency, totalBuyQty = 0, worstOnhand = 1): UnifiedCard {
  return {
    card: { displayName: 'Gauze pads' },
    restock: totalBuyQty > 0 ? { totalBuyQty, worstOnhand } : null,
    effectiveUrgency: urgency,
  } as unknown as UnifiedCard;
}

describe('matchesFilter', () => {
  it('lets everything through on `all`', () => {
    expect(matchesFilter(card('low'), 'all')).toBe(true);
  });

  it('treats Critical as the out-of-stock subset of the restock set (PM-430)', () => {
    // card(urgency, buyQty, worstOnhand?) — see the helper below.
    expect(matchesFilter(card('critical', 4, 0), 'critical')).toBe(true);
    expect(matchesFilter(card('high', 4, 2), 'critical')).toBe(false); // short but stocked
    expect(matchesFilter(card('critical', 0), 'critical')).toBe(false); // urgency alone never counts
  });

  it('treats Reorder as short of par, regardless of urgency', () => {
    expect(matchesFilter(card('low', 4), 'reorder')).toBe(true);
    expect(matchesFilter(card('critical', 0), 'reorder')).toBe(false);
  });

  it('is a set of facets, not a partition — one card can match several', () => {
    const c = card('critical', 6, 0); // short of par AND a room at zero
    expect(matchesFilter(c, 'critical')).toBe(true);
    expect(matchesFilter(c, 'reorder')).toBe(true);
  });
});

describe('isBelowPar', () => {
  it('is false when there is no restock context at all', () => {
    expect(isBelowPar(card('low'))).toBe(false);
  });
  it('is true only for a positive buy quantity', () => {
    expect(isBelowPar(card('low', 1))).toBe(true);
    expect(isBelowPar(card('low', 0))).toBe(false);
  });
});

describe('isAlreadyQueued — the rule that keeps Deals honest', () => {
  const queued: [string, Urgency, number][] = [
    ['critical', 'critical', 0],
    ['high', 'high', 0],
    // The label map renders `medium` as "Low" — this IS the user's Low state.
    ['medium (rendered as "Low")', 'medium', 0],
    ['below par', 'low', 3],
  ];
  it.each(queued)('excludes a card that is %s', (_label, urgency, qty) => {
    expect(isAlreadyQueued(card(urgency, qty))).toBe(true);
  });

  it('allows a healthy at-par item through — the only state Deals may show', () => {
    // `low` renders as "Healthy", and is also the default urgency for any card
    // with no savings rec and no shortfall. Excluding it would empty the board.
    expect(isAlreadyQueued(card('low', 0))).toBe(false);
  });
});

describe('filter vocabulary', () => {
  it('separates urgency facets from feed swaps', () => {
    expect(isFeedFilter('deals')).toBe(true);
    expect(isFeedFilter('again')).toBe(true);
    expect(isFeedFilter('critical')).toBe(false);
    expect(isFeedFilter('all')).toBe(false);
  });

  it('exposes every chip exactly once', () => {
    expect(SHOP_FILTERS).toEqual(['all', 'critical', 'reorder', 'again', 'deals']);
    expect(new Set(SHOP_FILTERS).size).toBe(SHOP_FILTERS.length);
  });
});
