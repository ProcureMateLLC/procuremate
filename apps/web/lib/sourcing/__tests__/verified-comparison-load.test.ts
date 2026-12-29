import { beforeEach, describe, expect, it, vi } from 'vitest';
import * as retailerCapabilities from '@/lib/ordering/retailer';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import type { VerifiedOfferLoad } from '../verified-offer-load';
import { buildVerifiedOffers } from '../verified-offer';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/buy/compare-stores-load', () => ({ mayCheckLivePrices: vi.fn() }));
vi.mock('@/lib/ordering/config', () => ({ zincApiKey: () => 'zn_test_key' }));
vi.mock('@/lib/logger', () => ({ logger: { warn: vi.fn() } }));

const { loadVerifiedComparison } = await import('../verified-comparison-load');

const ASOF = '2026-10-27T12:00:00.000Z';
const VIEWER = { userId: 'user-1', role: 'owner' as const };

const filters: [string, string, unknown][] = [];
beforeEach(() => {
  filters.length = 0;
});

function makeSb(result: { data: unknown[] | null; error: { message: string } | null }) {
  const builder: Record<string, unknown> = {
    select: () => builder,
    eq: (column: string, value: unknown) => {
      filters.push(['eq', column, value]);
      return builder;
    },
    not: (column: string, op: string, value: unknown) => {
      filters.push([`not.${op}`, column, value]);
      return builder;
    },
    then: (onF: (v: unknown) => unknown) => Promise.resolve(result).then(onF),
  };
  return { from: vi.fn(() => builder) } as never;
}

const row = (id: string, productUrl: string) => ({
  id,
  selected_listing: {
    identity: { version: 'selected-listing-v1', productUrl, packSize: 12, unit: 'roll' },
    confirmedAt: '2026-10-27T10:00:00.000Z',
  },
});

const plan = (units: number | null) =>
  ({
    status: 'insufficient_history',
    productKey: 'canon-scott',
    buildingId: 'building-1',
    suggested: units === null ? null : { units, packs: 2, packSize: 12 },
    evidence: {},
  }) as unknown as ReorderByPlan;

const input = (units: number | null) => ({
  productId: 'canon-scott',
  buildingId: 'building-1',
  asOf: ASOF,
  plan: plan(units),
  viewer: VIEWER,
});

const ok: VerifiedOfferLoad = { outcome: { state: 'ok' }, offers: [], rejected: [] };

describe('loadVerifiedComparison', () => {
  it('reports no confirmed listing, and calls no store, when none was confirmed', async () => {
    const loadOffers = vi.fn();
    const result = await loadVerifiedComparison(
      makeSb({ data: [], error: null }),
      'org-1',
      input(24),
      { loadOffers, mayCheckLive: vi.fn().mockResolvedValue(true) },
    );
    expect(result).toEqual({ status: 'no_confirmed_listing' });
    expect(loadOffers).not.toHaveBeenCalled();
  });

  it('reads only this organization’s confirmed listings for this product', async () => {
    await loadVerifiedComparison(makeSb({ data: [], error: null }), 'org-1', input(24));
    expect(filters).toEqual(
      expect.arrayContaining([
        ['eq', 'organization_id', 'org-1'],
        ['eq', 'canonical_item_id', 'canon-scott'],
        ['not.is', 'selected_listing', null],
      ]),
    );
  });

  it('spends nothing when the plan names no purchase', async () => {
    const loadOffers = vi.fn();
    const mayCheckLive = vi.fn();
    const result = await loadVerifiedComparison(
      makeSb({ data: [row('a', 'https://www.amazon.com/dp/B0B5Y7KCS8')], error: null }),
      'org-1',
      input(null),
      { loadOffers, mayCheckLive },
    );
    expect(result.status).toBe('no_purchase_needed');
    expect(loadOffers).not.toHaveBeenCalled();
    expect(mayCheckLive).not.toHaveBeenCalled();
  });

  it('calls no store for a viewer who may not spend on live prices', async () => {
    const loadOffers = vi.fn();
    const result = await loadVerifiedComparison(
      makeSb({ data: [row('a', 'https://www.amazon.com/dp/B0B5Y7KCS8')], error: null }),
      'org-1',
      input(24),
      { loadOffers, mayCheckLive: vi.fn().mockResolvedValue(false) },
    );
    expect(loadOffers).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      status: 'available',
      listings: [{ outcome: { state: 'skipped', reason: 'live_check_not_allowed' } }],
    });
  });

  it('says the store search is not configured when there is no Zinc key', async () => {
    const result = await loadVerifiedComparison(
      makeSb({ data: [row('a', 'https://www.amazon.com/dp/B0B5Y7KCS8')], error: null }),
      'org-1',
      input(24),
      {
        loadOffers: vi.fn(),
        mayCheckLive: vi.fn().mockResolvedValue(true),
        apiKey: () => {
          throw new Error('ZINC_API_KEY is not set');
        },
      },
    );
    expect(result).toMatchObject({
      listings: [{ outcome: { state: 'skipped', reason: 'not_configured' } }],
    });
  });

  it('quotes each confirmed listing with its confirmed conversion and building', async () => {
    const loadOffers = vi.fn().mockResolvedValue(ok);
    const result = await loadVerifiedComparison(
      makeSb({ data: [row('ident-1', 'https://www.amazon.com/dp/B0B5Y7KCS8')], error: null }),
      'org-1',
      input(24),
      { loadOffers, mayCheckLive: vi.fn().mockResolvedValue(true) },
    );
    expect(loadOffers).toHaveBeenCalledTimes(1);
    expect(loadOffers.mock.calls[0]![0]).toMatchObject({
      organizationId: 'org-1',
      productId: 'canon-scott',
      destinationId: 'building-1',
      listing: { retailer: 'amazon', productId: 'B0B5Y7KCS8' },
      conversion: { fromUnit: 'listing', toUnit: 'roll', numerator: '12', denominator: '1' },
    });
    expect(loadOffers.mock.calls[0]![1]).toEqual({ apiKey: 'zn_test_key' });
    expect(loadOffers.mock.calls[0]![2]).toEqual({ orgId: 'org-1' });
    expect(result).toMatchObject({
      status: 'available',
      listings: [
        {
          retailer: 'amazon',
          unitsInOnePurchase: 12,
          unit: 'roll',
          outcome: { state: 'ok' },
          comparison: { version: 'delivered-comparison-v1' },
        },
      ],
    });
  });

  it('keeps each store’s failure as its own outcome, never "no offers"', async () => {
    const loadOffers = vi.fn().mockResolvedValue({
      outcome: { state: 'temporarily_unavailable', detail: 'Zinc returned 429' },
      offers: [],
      rejected: [],
    } satisfies VerifiedOfferLoad);
    const result = await loadVerifiedComparison(
      makeSb({ data: [row('a', 'https://www.walmart.com/ip/231220332')], error: null }),
      'org-1',
      input(24),
      { loadOffers, mayCheckLive: vi.fn().mockResolvedValue(true) },
    );
    expect(result).toMatchObject({
      listings: [
        {
          retailer: 'walmart',
          outcome: { state: 'temporarily_unavailable', detail: 'Zinc returned 429' },
        },
      ],
    });
  });

  it.each([
    ['https://www.homedepot.com/p/12345678', 'homedepot', 'not_a_store_listing'],
    ['https://www.target.com/p/x/-/A-12345678', null, 'not_a_store_listing'],
  ] as const)('skips the unpriceable listing %s without a call', async (url, retailer, reason) => {
    const loadOffers = vi.fn();
    const result = await loadVerifiedComparison(
      makeSb({ data: [row('a', url)], error: null }),
      'org-1',
      input(24),
      { loadOffers, mayCheckLive: vi.fn().mockResolvedValue(true) },
    );
    expect(loadOffers).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      listings: [{ retailer, outcome: { state: 'skipped', reason } }],
    });
  });

  it('still spends no call when a known listing loses provider seller-offer support', async () => {
    // Explicit provider-capability double; internal listing/read/planning code is real.
    const capability = vi.spyOn(retailerCapabilities, 'hasLiveOffers').mockReturnValue(false);
    const loadOffers = vi.fn();
    try {
      const result = await loadVerifiedComparison(
        makeSb({ data: [row('a', 'https://www.amazon.com/dp/B0B5Y7KCS8')], error: null }),
        'org-1',
        input(24),
        { loadOffers, mayCheckLive: vi.fn().mockResolvedValue(true) },
      );
      expect(loadOffers).not.toHaveBeenCalled();
      expect(result).toMatchObject({
        listings: [
          {
            retailer: 'amazon',
            outcome: { state: 'skipped', reason: 'store_has_no_seller_offers' },
          },
        ],
      });
    } finally {
      capability.mockRestore();
    }
  });

  it('compares quotes taken after the item read without calling them future-dated', async () => {
    // The item's clock is ASOF; the quote is taken five seconds later.
    const quotedAt = new Date(Date.parse(ASOF) + 5_000);
    const loadOffers = vi.fn((context: Parameters<typeof buildVerifiedOffers>[0]) =>
      Promise.resolve({
        outcome: { state: 'ok' as const },
        ...buildVerifiedOffers({ ...context, observedAt: quotedAt }, [
          {
            price: 2399,
            condition: 'New',
            available: true,
            seller: { id: 'ATVPDKIKX0DER' },
            shipping_options: [{ price: 0, delivery_days: { min: 2, max: 4 } }],
          },
        ]),
      }),
    );
    const result = await loadVerifiedComparison(
      makeSb({ data: [row('ident-1', 'https://www.amazon.com/dp/B0B5Y7KCS8')], error: null }),
      'org-1',
      input(24),
      {
        loadOffers: loadOffers as never,
        mayCheckLive: vi.fn().mockResolvedValue(true),
        now: () => quotedAt.getTime() + 1_000,
      },
    );
    const rows = result.status === 'available' ? result.listings[0]!.comparison!.rows : [];
    expect(rows).toHaveLength(1);
    expect(rows[0]!.reasons).not.toContain('stale_or_future_quote');
    expect(rows[0]).toMatchObject({ packs: '2', suppliedUnits: '24', excessUnits: '0' });
  });

  it('throws the database message when the listing read fails', async () => {
    await expect(
      loadVerifiedComparison(
        makeSb({ data: null, error: { message: 'listings boom' } }),
        'org-1',
        input(24),
      ),
    ).rejects.toThrow('listings boom');
  });
});
