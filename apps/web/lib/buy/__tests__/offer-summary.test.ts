import { describe, it, expect } from 'vitest';
import { buildOfferSummary, quotesBefore, type CardOffer } from '../offer-summary';
import { buildStoreComparison } from '../compare-stores-model';

describe('buildOfferSummary', () => {
  it('dedups by vendor at its cheapest, selects the cheapest offer', () => {
    const s = buildOfferSummary([
      { vendorId: 'a', vendorName: 'Walmart', landedUnit: 3 },
      { vendorId: 'b', vendorName: 'Best Buy', landedUnit: 1 },
      { vendorId: 'a', vendorName: 'Walmart', landedUnit: 2 }, // cheaper dup for a
    ]);
    expect(s.hasVendors).toBe(true);
    expect(s.storeCount).toBe(2);
    expect(s.min).toBe(1);
    expect(s.bestVendor).toBe('Best Buy');
    expect(s.bestVendorId).toBe('b');
  });

  it('empty input yields no vendors', () => {
    const s = buildOfferSummary([]);
    expect(s.hasVendors).toBe(false);
    expect(s.storeCount).toBe(0);
    expect(s.bestUrl).toBeNull();
  });

  it('carries the cheapest vendor’s product URL as bestUrl', () => {
    const s = buildOfferSummary([
      { vendorId: 'a', vendorName: 'Walmart', landedUnit: 3, sourceUrl: 'https://wm.test/p' },
      { vendorId: 'b', vendorName: 'Best Buy', landedUnit: 1, sourceUrl: 'https://bb.test/p' },
    ]);
    expect(s.bestUrl).toBe('https://bb.test/p');
  });

  it('shows the quoted offer’s own photo first (PM-520)', () => {
    const s = buildOfferSummary([
      { vendorId: 'a', vendorName: 'Walmart', landedUnit: 3, imageUrl: 'https://wm.test/a.jpg' },
      { vendorId: 'b', vendorName: 'Target', landedUnit: 1, imageUrl: 'https://tg.test/b.jpg' },
    ]);
    expect(s.bestImageUrl).toBe('https://tg.test/b.jpg');
  });

  it('falls back to the cheapest other offer’s photo of the same product', () => {
    const s = buildOfferSummary([
      { vendorId: 'a', vendorName: 'Walmart', landedUnit: 3, imageUrl: 'https://wm.test/a.jpg' },
      { vendorId: 'c', vendorName: 'Amazon', landedUnit: 2, imageUrl: 'https://am.test/c.jpg' },
      { vendorId: 'b', vendorName: 'Best Buy', landedUnit: 1 },
    ]);
    expect(s.bestVendorId).toBe('b');
    expect(s.bestImageUrl).toBe('https://am.test/c.jpg');
  });

  it('has no photo when no offer carries one, so the card shows its icon', () => {
    expect(
      buildOfferSummary([{ vendorId: 'a', vendorName: 'W', landedUnit: 1 }]).bestImageUrl,
    ).toBeNull();
    expect(buildOfferSummary([]).bestImageUrl).toBeNull();
  });

  it('leaves bestUrl null when the cheapest offer has no URL (never borrows another’s)', () => {
    const s = buildOfferSummary([
      { vendorId: 'a', vendorName: 'Walmart', landedUnit: 3, sourceUrl: 'https://wm.test/p' },
      { vendorId: 'b', vendorName: 'Best Buy', landedUnit: 1 },
    ]);
    expect(s.bestVendorId).toBe('b');
    expect(s.bestUrl).toBeNull();
  });

  it('counts vendors on one product page as one store, as Compare stores lists them', () => {
    // "Amazon" and "amazon.com" are separate vendor rows for the same listing.
    const offers: CardOffer[] = [
      {
        vendorId: 'amazon-business',
        vendorName: 'Amazon',
        landedUnit: 3,
        sourceUrl: 'https://www.amazon.com/dp/B07JGBW826',
      },
      {
        vendorId: 'amazon-com',
        vendorName: 'amazon.com',
        landedUnit: 2,
        sourceUrl: 'https://www.amazon.com/dp/B07JGBW826?th=1',
      },
      { vendorId: 'uline', vendorName: 'Uline', landedUnit: 4, sourceUrl: 'https://uline.test/p' },
    ];
    const s = buildOfferSummary(offers);

    expect(s.storeCount).toBe(2);
    // The card's "Compare N stores" opens exactly N rows.
    const { rows } = buildStoreComparison({
      offers: offers.map((o) => ({
        ...o,
        packSize: 1,
        quotedAt: '2026-09-20T00:00:00.000Z',
        sourceUrl: o.sourceUrl ?? null,
        verifyBeforeOrdering: false,
      })),
      live: new Map(),
      connectedRetailers: new Set(),
      now: '2026-09-23T00:00:00.000Z',
    });
    expect(rows).toHaveLength(s.storeCount);
    // The cheaper listing is still the card's best.
    expect(s).toMatchObject({
      bestVendorId: 'amazon-com',
      bestUrl: 'https://www.amazon.com/dp/B07JGBW826?th=1',
      min: 2,
    });
  });

  it('never merges vendors that have no product page', () => {
    const s = buildOfferSummary([
      { vendorId: 'a', vendorName: 'Walmart', landedUnit: 3 },
      { vendorId: 'b', vendorName: 'Best Buy', landedUnit: 1, sourceUrl: null },
    ]);
    expect(s.storeCount).toBe(2);
  });
});

describe('buildOfferSummary — sellers that must be verified first', () => {
  it('quotes the cheapest seller the ordering rail accepts, not a cheaper flagged one', () => {
    const s = buildOfferSummary([
      { vendorId: 'amz', vendorName: 'Amazon', landedUnit: 1, verifyBeforeOrdering: true },
      { vendorId: 'wm', vendorName: 'Walmart', landedUnit: 2, sourceUrl: 'https://wm.test/p' },
    ]);
    expect(s).toMatchObject({
      bestVendorId: 'wm',
      bestVendor: 'Walmart',
      bestUrl: 'https://wm.test/p',
      min: 2,
      bestNeedsVerification: false,
      bestIsLowest: false,
    });
  });

  it('falls back to the cheapest flagged seller, and says it needs verifying', () => {
    const s = buildOfferSummary([
      { vendorId: 'amz', vendorName: 'Amazon', landedUnit: 1, verifyBeforeOrdering: true },
      { vendorId: 'ebay', vendorName: 'eBay', landedUnit: 3, verifyBeforeOrdering: true },
    ]);
    expect(s).toMatchObject({
      bestVendorId: 'amz',
      min: 1,
      bestNeedsVerification: true,
      bestIsLowest: true,
    });
  });

  it('calls the quote the lowest when the accepted seller is also the cheapest', () => {
    const s = buildOfferSummary([
      { vendorId: 'wm', vendorName: 'Walmart', landedUnit: 1 },
      { vendorId: 'amz', vendorName: 'Amazon', landedUnit: 2, verifyBeforeOrdering: true },
    ]);
    expect(s).toMatchObject({
      bestVendorId: 'wm',
      bestNeedsVerification: false,
      bestIsLowest: true,
    });
  });
});

describe('quotesBefore', () => {
  it('puts a seller the rail accepts first, then the cheaper', () => {
    expect(quotesBefore({ cost: 5, flagged: false }, { cost: 1, flagged: true })).toBe(true);
    expect(quotesBefore({ cost: 1, flagged: true }, { cost: 5, flagged: false })).toBe(false);
    expect(quotesBefore({ cost: 1, flagged: false }, { cost: 2, flagged: false })).toBe(true);
    expect(quotesBefore({ cost: 2, flagged: true }, { cost: 1, flagged: true })).toBe(false);
    expect(quotesBefore({ cost: 1, flagged: false }, { cost: 1, flagged: false })).toBe(false);
  });
});
