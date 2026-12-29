import { describe, expect, it, vi } from 'vitest';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import type { ZincOffer } from '@/lib/ordering/providers/zinc/catalog';
import * as retailerCapabilities from '@/lib/ordering/retailer';
import { buildVerifiedOffers } from '../verified-offer';
import {
  compareListing,
  confirmedConversion,
  confirmedListingFrom,
  deliveredRequestFor,
  planListingQuotes,
  quoteListingFor,
  type ConfirmedListing,
} from '../verified-comparison';

vi.mock('server-only', () => ({}));

const ASOF = '2026-10-27T12:00:00.000Z';

const selected = (over: Record<string, unknown> = {}) => ({
  identity: {
    version: 'selected-listing-v1',
    productUrl: 'https://www.amazon.com/dp/B0B5Y7KCS8',
    title: 'Scott 1000 Sheets Per Roll, 12 Toilet Paper Rolls',
    brand: 'Scott',
    packSize: 12,
    unit: 'roll',
    ...over,
  },
  confirmedBy: 'user-1',
  confirmedAt: '2026-10-27T10:00:00.000Z',
});

const listing = (over: Partial<ConfirmedListing> = {}): ConfirmedListing => ({
  identifierId: 'ident-1',
  productUrl: 'https://www.amazon.com/dp/B0B5Y7KCS8',
  packSize: 12,
  unit: 'roll',
  confirmedAt: '2026-10-27T10:00:00.000Z',
  ...over,
});

/** Only the fields the request and comparison read; the rest of P11 is not under test. */
const plan = (units: number | null) =>
  ({
    status: 'insufficient_history',
    productKey: 'canon-scott',
    buildingId: 'building-1',
    suggested: units === null ? null : { units, packs: Math.ceil(units / 12), packSize: 12 },
    evidence: {},
  }) as unknown as ReorderByPlan;

const zincOffer = (over: Partial<ZincOffer> = {}): ZincOffer => ({
  price: 2399,
  condition: 'New',
  available: true,
  seller: { id: 'ATVPDKIKX0DER', first_party: true },
  shipping_options: [{ price: 0, delivery_days: { min: 2, max: 4 } }],
  ...over,
});

describe('confirmedListingFrom', () => {
  it('reads the listing, units and counting unit a person confirmed (PM-629)', () => {
    expect(confirmedListingFrom({ id: 'ident-1', selected_listing: selected() })).toEqual(
      listing(),
    );
  });

  it.each([
    ['no selection', null],
    ['another version', selected({ version: 'selected-listing-v0' })],
    ['an unknown pack', selected({ packSize: null })],
    ['a fractional pack', selected({ packSize: 1.5 })],
    ['no counting unit', selected({ unit: '  ' })],
    ['a page that is not a URL', selected({ productUrl: 'not a url' })],
  ])('ignores %s', (_label, value) => {
    expect(confirmedListingFrom({ id: 'ident-1', selected_listing: value })).toBeNull();
  });
});

describe('quoteListingFor', () => {
  it('resolves a store page to the exact listing Zinc quotes', () => {
    expect(quoteListingFor(listing())).toEqual({
      retailer: 'amazon',
      productId: 'B0B5Y7KCS8',
      url: 'https://www.amazon.com/dp/B0B5Y7KCS8',
    });
  });

  it('refuses a page off the store, which Zinc could not order by', () => {
    expect(quoteListingFor(listing({ productUrl: 'https://www.example.com/p/1' }))).toBeNull();
  });
});

describe('confirmedConversion', () => {
  it('turns one purchase into the confirmed units, citing the confirmation', () => {
    expect(confirmedConversion(listing())).toEqual({
      fromUnit: 'listing',
      toUnit: 'roll',
      numerator: '12',
      denominator: '1',
      evidenceId: 'selected-listing:ident-1',
    });
  });
});

describe('deliveredRequestFor', () => {
  const quote = quoteListingFor(listing())!;
  const base = {
    organizationId: 'org-1',
    productId: 'canon-scott',
    buildingId: 'building-1',
    asOf: ASOF,
    listing: listing(),
    quote,
  };

  it('asks for the units the reorder plan says to buy, in the counting unit', () => {
    expect(deliveredRequestFor({ ...base, plan: plan(24) })).toMatchObject({
      variant: 'amazon:B0B5Y7KCS8',
      destinationId: 'building-1',
      condition: 'new',
      baseUnit: 'roll',
      requiredUnits: '24',
      currency: 'USD',
      exponent: 2,
    });
  });

  it.each([
    ['no plan', null],
    ['a plan with nothing to buy', plan(null)],
    ['a plan for zero units', plan(0)],
  ])('compares nothing for %s', (_label, value) => {
    expect(deliveredRequestFor({ ...base, plan: value })).toBeNull();
  });
});

describe('planListingQuotes', () => {
  it('quotes Amazon and Walmart listings and names why the others are skipped', () => {
    const { quote, skipped } = planListingQuotes([
      listing({ identifierId: 'a', productUrl: 'https://www.walmart.com/ip/231220332' }),
      listing({ identifierId: 'b', productUrl: 'https://www.homedepot.com/p/12345678' }),
      listing({ identifierId: 'c', productUrl: 'https://www.example.com/p/1' }),
      listing({ identifierId: 'd' }),
      listing({ identifierId: 'e', productUrl: 'https://www.target.com/p/x/-/A-12345678' }),
    ]);
    expect(quote.map((q) => q.quote.retailer)).toEqual(['amazon', 'walmart']);
    expect(skipped.map((s) => [s.retailer, s.outcome])).toEqual(
      expect.arrayContaining([
        ['homedepot', { state: 'skipped', reason: 'not_a_store_listing' }],
        [null, { state: 'skipped', reason: 'not_a_store_listing' }],
      ]),
    );
    expect(skipped.find((entry) => entry.productUrl.includes('target.com'))).toMatchObject({
      retailer: null,
      outcome: { state: 'skipped', reason: 'not_a_store_listing' },
      comparison: null,
    });
  });

  it('preserves the no-seller-offers guard when provider capabilities change', () => {
    // Target no longer supplies a real example of this state. Model only the
    // provider capability boundary; keep real URL resolution and quote planning.
    const capability = vi.spyOn(retailerCapabilities, 'hasLiveOffers').mockReturnValue(false);
    try {
      const result = planListingQuotes([listing()]);
      expect(result.quote).toEqual([]);
      expect(result.skipped).toMatchObject([
        { retailer: 'amazon', outcome: { state: 'skipped', reason: 'store_has_no_seller_offers' } },
      ]);
    } finally {
      capability.mockRestore();
    }
  });
});

describe('a confirmed listing through the C15 comparison', () => {
  const quote = quoteListingFor(listing())!;
  const request = deliveredRequestFor({
    organizationId: 'org-1',
    productId: 'canon-scott',
    buildingId: 'building-1',
    asOf: ASOF,
    plan: plan(30),
    listing: listing(),
    quote,
  });
  const offersFor = (withConversion: boolean) =>
    buildVerifiedOffers(
      {
        organizationId: 'org-1',
        productId: 'canon-scott',
        destinationId: 'building-1',
        listing: quote,
        observedAt: new Date(ASOF),
        ...(withConversion ? { conversion: confirmedConversion(listing()) } : {}),
      },
      [zincOffer()],
    ).offers;

  it('works out whole packs and spare units from the confirmed pack', () => {
    const comparison = compareListing(request, offersFor(true))!;
    expect(comparison.rows).toHaveLength(1);
    expect(comparison.rows[0]).toMatchObject({
      packs: '3',
      suppliedUnits: '36',
      excessUnits: '6',
    });
    expect(comparison.rows[0]!.evidenceIds).toContain('selected-listing:ident-1');
  });

  it('never calls an offer the verified cheapest while tax, fees or delivery are unknown', () => {
    const comparison = compareListing(request, offersFor(true))!;
    expect(comparison.state).toBe('unavailable');
    expect(comparison.bestOfferId).toBeNull();
    expect(comparison.rows[0]!.eligible).toBe(false);
    expect(comparison.rows[0]!.reasons).toEqual(
      expect.arrayContaining(['tax_unverified', 'fees_unverified', 'destination_ineligible']),
    );
  });

  it('cannot size a purchase from a listing nobody confirmed the pack of', () => {
    const comparison = compareListing(request, offersFor(false))!;
    expect(comparison.rows[0]!.packs).toBeNull();
    expect(comparison.rows[0]!.reasons).toContain('unsupported_units_or_amount');
  });

  it('compares nothing when the plan names no purchase', () => {
    expect(compareListing(null, offersFor(true))).toBeNull();
  });
});
