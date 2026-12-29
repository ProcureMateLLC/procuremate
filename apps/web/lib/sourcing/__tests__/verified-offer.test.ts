import { describe, expect, it, vi } from 'vitest';
import { deliveredOfferSchema } from '@/lib/pricing/delivered-comparison';
import {
  ProviderAuthError,
  ProviderRejectedError,
  ProviderTimeoutError,
  ProviderTransientError,
} from '@/lib/ordering/provider';
import type { ZincOffer } from '@/lib/ordering/providers/zinc/catalog';
import {
  VERIFIED_OFFER_TTL_SECONDS,
  buildVerifiedOffers,
  sourcingOutcomeFor,
  type VerifiedOfferContext,
} from '../verified-offer';

vi.mock('server-only', () => ({}));

const OBSERVED = new Date('2026-10-26T12:00:00.000Z');

const context = (over: Partial<VerifiedOfferContext> = {}): VerifiedOfferContext => ({
  organizationId: 'org-1',
  productId: 'canon-listerine',
  destinationId: 'building-1',
  listing: {
    retailer: 'amazon',
    productId: 'B0B5Y7KCS8',
    url: 'https://www.amazon.com/dp/B0B5Y7KCS8',
  },
  observedAt: OBSERVED,
  ...over,
});

const offer = (over: Partial<ZincOffer> = {}): ZincOffer => ({
  price: 899,
  condition: 'New',
  available: true,
  seller: { id: 'ATVPDKIKX0DER', first_party: true },
  shipping_options: [{ price: 0, delivery_days: { min: 2, max: 4 } }],
  ...over,
});

describe('buildVerifiedOffers', () => {
  it('rejects fractional or unsafe cent prices instead of rounding verified evidence', () => {
    for (const price of [0.5, 899.6, Number.MAX_SAFE_INTEGER + 1]) {
      const result = buildVerifiedOffers(context(), [offer({ price })]);
      expect(result.offers).toEqual([]);
      expect(result.rejected[0]?.reason).toBe('no_price');
    }
  });

  it('keeps invalid shipping costs unknown instead of inventing whole cents', () => {
    for (const price of [0.5, Number.MAX_SAFE_INTEGER + 1]) {
      const result = buildVerifiedOffers(context(), [
        offer({ shipping_options: [{ price, delivery_days: { min: 2, max: 4 } }] }),
      ]);
      expect(result.offers[0]?.costs.shipping).toEqual({
        state: 'unknown',
        amountMinor: null,
        basis: 'order',
      });
      expect(result.offers[0]?.arrival).toBeNull();
    }
  });

  it('keeps distinct offers with no seller or offer id distinct (seen live, 2026-10-27)', () => {
    const anonymous = { seller: undefined, offer_id: undefined };
    const { offers } = buildVerifiedOffers(context(), [
      offer({ ...anonymous, price: 2399 }),
      offer({ ...anonymous, price: 2599 }),
      offer({ ...anonymous, price: 2399, shipping_options: [{ price: 499 }] }),
      offer({ ...anonymous, price: 2399, available: undefined }),
    ]);
    expect(new Set(offers.map((o) => o.offerId)).size).toBe(4);
  });

  it('gives a true repeat the same id, so the comparison can refuse it', () => {
    const anonymous = { seller: undefined, offer_id: undefined };
    const { offers } = buildVerifiedOffers(context(), [offer(anonymous), offer(anonymous)]);
    expect(offers[0]!.offerId).toBe(offers[1]!.offerId);
  });

  it('produces offers in the exact C15 comparison format', () => {
    const { offers, rejected } = buildVerifiedOffers(context(), [offer()]);
    expect(rejected).toEqual([]);
    expect(offers).toHaveLength(1);
    expect(deliveredOfferSchema.safeParse(offers[0]).success).toBe(true);
    expect(offers[0]).toMatchObject({
      productId: 'canon-listerine',
      variant: 'amazon:B0B5Y7KCS8',
      listingId: 'amazon:B0B5Y7KCS8',
      sellerId: 'amazon:seller:ATVPDKIKX0DER',
      condition: 'new',
      currency: 'USD',
      exponent: 2,
      quotedPacks: '1',
      availability: 'available',
      source: {
        url: 'https://www.amazon.com/dp/B0B5Y7KCS8',
        observedAt: OBSERVED.toISOString(),
        method: 'zinc-product-offers',
      },
    });
  });

  it('P33-A1: lookalike variants stay distinct offers', () => {
    const a = buildVerifiedOffers(context(), [offer()]).offers[0]!;
    const b = buildVerifiedOffers(
      context({
        listing: {
          retailer: 'amazon',
          productId: 'B0054J2GDQ',
          url: 'https://www.amazon.com/dp/B0054J2GDQ',
        },
      }),
      [offer()],
    ).offers[0]!;
    expect(a.variant).not.toBe(b.variant);
    expect(a.listingId).not.toBe(b.listingId);
    expect(a.offerId).not.toBe(b.offerId);
  });

  it('P33-A1: two sellers of one listing are two offers', () => {
    const { offers } = buildVerifiedOffers(context(), [
      offer(),
      offer({ seller: { id: 'A2THIRDPARTY' }, price: 799 }),
    ]);
    expect(new Set(offers.map((o) => o.sellerId)).size).toBe(2);
    expect(new Set(offers.map((o) => o.offerId)).size).toBe(2);
  });

  it('P33-A2: unknown pack, tax and fees stay explicit, never 1 or 0', () => {
    const o = buildVerifiedOffers(context(), [offer()]).offers[0]!;
    expect(o.conversion).toBeNull();
    expect(o.costs.tax).toEqual({ state: 'unknown', amountMinor: null, basis: 'order' });
    expect(o.costs.fees).toEqual({ state: 'unknown', amountMinor: null, basis: 'order' });
    expect(o.eligibility.destination).toBe('unknown');
  });

  it('P33-A2: shipping is known only when the seller lists a priced option', () => {
    const known = buildVerifiedOffers(context(), [offer()]).offers[0]!;
    expect(known.costs.shipping).toEqual({ state: 'known', amountMinor: '0', basis: 'order' });
    const unknown = buildVerifiedOffers(context(), [offer({ shipping_options: [] })]).offers[0]!;
    expect(unknown.costs.shipping).toEqual({ state: 'unknown', amountMinor: null, basis: 'order' });
    expect(unknown.arrival).toBeNull();
  });

  it('P33-A2: every quote expires, so a stale price cannot pass as current', () => {
    const o = buildVerifiedOffers(context(), [offer()]).offers[0]!;
    expect(Date.parse(o.expiresAt!) - OBSERVED.getTime()).toBe(VERIFIED_OFFER_TTL_SECONDS * 1000);
    expect(o.arrival).toEqual({
      earliest: '2026-10-28T12:00:00.000Z',
      latest: '2026-10-30T12:00:00.000Z',
    });
  });

  it('P33-A2: an unavailable or unstated offer is labelled, not dropped or assumed', () => {
    const { offers } = buildVerifiedOffers(context(), [
      offer({ available: false }),
      offer({ available: null, seller: { id: 'B' } }),
    ]);
    expect(offers.map((o) => o.availability)).toEqual(['unavailable', 'unknown']);
  });

  it('labels used and refurbished offers instead of passing them as new', () => {
    const { offers } = buildVerifiedOffers(context(), [
      offer({ condition: 'Used - Like New', seller: { id: 'U' } }),
      offer({ condition: 'refurbished', seller: { id: 'R' } }),
    ]);
    expect(offers.map((o) => o.condition)).toEqual(['used', 'refurbished']);
  });

  it('rejects offers it cannot quote, with the reason', () => {
    const { offers, rejected } = buildVerifiedOffers(context(), [
      offer({ price: null }),
      offer({ condition: 'collectible', seller: { id: 'C' } }),
    ]);
    expect(offers).toEqual([]);
    expect(rejected).toEqual([
      { reason: 'no_price', sellerId: 'amazon:seller:ATVPDKIKX0DER' },
      { reason: 'unknown_condition', sellerId: 'amazon:seller:C' },
    ]);
  });

  it.each([
    ['another site', 'https://www.example.com/dp/B0B5Y7KCS8'],
    ['a private network address', 'http://127.0.0.1/dp/B0B5Y7KCS8'],
    ['a lookalike host', 'https://amazon.com.evil.test/dp/B0B5Y7KCS8'],
    ['a different store', 'https://www.walmart.com/ip/231220332'],
  ])('P33-A4: a listing page on %s never becomes an order target', (_label, url) => {
    const { offers, rejected } = buildVerifiedOffers(
      context({ listing: { retailer: 'amazon', productId: 'B0B5Y7KCS8', url } }),
      [offer()],
    );
    expect(offers).toEqual([]);
    expect(rejected[0]?.reason).toBe('listing_url_not_at_store');
  });

  it('P33-A4: the page must be the exact listing the quote is for', () => {
    const { offers, rejected } = buildVerifiedOffers(
      context({
        listing: {
          retailer: 'amazon',
          productId: 'B0B5Y7KCS8',
          url: 'https://www.amazon.com/dp/B0054J2GDQ',
        },
      }),
      [offer()],
    );
    expect(offers).toEqual([]);
    expect(rejected[0]?.reason).toBe('listing_id_mismatch');
  });
});

describe('sourcingOutcomeFor (P33-A3)', () => {
  it.each([
    [new ProviderTransientError('zinc', 'Zinc returned 429'), 'temporarily_unavailable'],
    [new ProviderTimeoutError('zinc'), 'temporarily_unavailable'],
    [new ProviderAuthError('zinc', 'Zinc rejected the credentials'), 'credentials_refused'],
    [
      new ProviderRejectedError(
        'zinc',
        'http_402',
        'Insufficient wallet balance for data API call',
      ),
      'wallet_empty',
    ],
    [
      new ProviderRejectedError(
        'zinc',
        'http_422',
        "Zinc does not serve product data for 'target'. Supported: amazon, walmart",
      ),
      'store_not_served',
    ],
    [new ProviderRejectedError('zinc', 'product_unavailable', 'Gone'), 'rejected'],
    [new Error('boom'), 'rejected'],
  ])('reports %s as %s, never as "no products"', (error, state) => {
    expect(sourcingOutcomeFor(error).state).toBe(state);
  });
});
