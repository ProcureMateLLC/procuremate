import { describe, it, expect } from 'vitest';
import {
  buildStoreComparison,
  planLiveLookups,
  type LiveStoreOffer,
  type OfferInput,
} from '../compare-stores-model';

const QUOTED = '2026-09-20T12:00:00.000Z';
const NOW = '2026-09-23T12:00:00.000Z';
const ASIN = 'B07JGBW826';
const ESTIMATE_NOTE =
  'Store prices and arrival times are estimates. The store may send it from a different seller.';
const TOO_LATE_NOTE = '“Too late” means it would arrive after you are expected to run out.';
const QUALIFIED_NOTE =
  'Listed prices are estimates. Verify the pack size, tax, fees and delivery for your quantity before choosing a store; the lowest delivered total is not verified.';

const o = (vendorId: string, landedUnit: number, over: Partial<OfferInput> = {}): OfferInput => ({
  vendorId,
  vendorName: `V-${vendorId}`,
  landedUnit,
  packSize: 1,
  quotedAt: QUOTED,
  sourceUrl: null,
  verifyBeforeOrdering: false,
  ...over,
});

const amazon = (id = ASIN) => `https://www.amazon.com/dp/${id}`;
const connected = (...retailers: string[]) => new Set(retailers);
const noLive = new Map<string, LiveStoreOffer>();

const live = (
  over: Partial<Extract<LiveStoreOffer, { available: true }>> = {},
): LiveStoreOffer => ({
  available: true,
  priceCents: 1299,
  deliveryCents: 250,
  arrivalDays: 3,
  ...over,
});

const comparison = (
  offers: OfferInput[],
  opts: {
    live?: Map<string, LiveStoreOffer>;
    connected?: Set<string>;
    daysOfStockLeft?: number | null;
  } = {},
) =>
  buildStoreComparison({
    offers,
    live: opts.live ?? noLive,
    connectedRetailers: opts.connected ?? connected(),
    daysOfStockLeft: opts.daysOfStockLeft,
    now: NOW,
  });

const compare = (offers: OfferInput[], opts: Parameters<typeof comparison>[1] = {}) =>
  comparison(offers, opts).rows;

/** One connected amazon row priced by this Zinc answer. */
const liveRow = (answer: LiveStoreOffer) =>
  compare([o('a', 9, { sourceUrl: amazon() })], {
    live: new Map([[`amazon:${ASIN}`, answer]]),
    connected: connected('amazon'),
  })[0]!;

describe('buildStoreComparison — stored quotes only', () => {
  it('preserves estimate sorting without claiming an incomplete quote is the best delivered total', () => {
    const rows = compare([o('a', 3), o('b', 1), o('c', 2)]);
    expect(rows.map((r) => r.vendorId)).toEqual(['b', 'c', 'a']);
    expect(rows.map((r) => r.isBest)).toEqual([false, false, false]);
  });

  it('prices one pack as the landed unit times the pack, and says it is a stored quote', () => {
    const [row] = compare([o('a', 0.5, { packSize: 40 })]);
    // The whole row, so nothing rides the wire that no reader uses.
    expect(row).toEqual({
      vendorId: 'a',
      vendorName: 'V-a',
      packSize: 40,
      packPrice: 20,
      perUnit: 0.5,
      arrivalDays: null,
      available: null,
      source: 'stored',
      tooLate: false,
      orderable: false,
      needsVerification: false,
      retailer: null,
      productUrl: null,
      isBest: false,
      meta: 'Price from 3 days ago',
    });
  });

  it('treats a missing or junk pack size as sold singly', () => {
    const [row] = compare([o('a', 4, { packSize: null })]);
    expect(row).toMatchObject({ packSize: 1, packPrice: 4 });
  });

  it('gives an empty comparison for no offers', () => {
    expect(
      buildStoreComparison({ offers: [], live: noLive, connectedRetailers: connected(), now: NOW }),
    ).toEqual({ rows: [], notes: [] });
  });
});

describe('buildStoreComparison — live store prices', () => {
  it('replaces the stored price with the live one, delivery included', () => {
    const [row] = compare([o('a', 9, { packSize: 10, sourceUrl: amazon() })], {
      live: new Map([[`amazon:${ASIN}`, live()]]),
      connected: connected('amazon'),
    });
    expect(row!.packPrice).toBeCloseTo(15.49);
    expect(row!.perUnit).toBeCloseTo(1.549);
    expect(row).toEqual({
      vendorId: 'a',
      vendorName: 'V-a',
      packSize: 10,
      packPrice: row!.packPrice,
      perUnit: row!.perUnit,
      arrivalDays: 3,
      available: true,
      source: 'live',
      tooLate: false,
      orderable: true,
      needsVerification: false,
      retailer: 'amazon',
      productUrl: amazon(),
      isBest: false,
      meta: 'Includes $2.50 delivery · arrives in about 3 days',
    });
  });

  it('adds nothing for delivery Zinc did not price', () => {
    expect(liveRow(live({ deliveryCents: null, arrivalDays: null }))).toMatchObject({
      packPrice: 12.99,
      arrivalDays: null,
      meta: null,
    });
  });

  it('keeps the stored price of a product the store says is unavailable, and ranks it last', () => {
    const rows = compare([o('cheap', 1, { sourceUrl: amazon() }), o('dear', 5)], {
      live: new Map<string, LiveStoreOffer>([[`amazon:${ASIN}`, { available: false }]]),
      connected: connected('amazon'),
    });
    expect(rows.map((r) => r.vendorId)).toEqual(['dear', 'cheap']);
    expect(rows[1]).toMatchObject({
      available: false,
      source: 'stored',
      packPrice: 1,
      isBest: false,
      meta: 'Price from 3 days ago',
    });
    expect(rows[0]!.isBest).toBe(false);
  });
});

describe('buildStoreComparison — the line under each store', () => {
  it('dates a stored quote without claiming it was checked', () => {
    const at = (quotedAt: string) => compare([o('a', 1, { quotedAt })])[0]!.meta;
    expect(at(NOW)).toBe('Price from today');
    expect(at('2026-09-22T11:00:00.000Z')).toBe('Price from yesterday');
    expect(at(QUOTED)).toBe('Price from 3 days ago');
    expect(at('2026-08-01T00:00:00.000Z')).toBe('Price from Aug 1');
  });

  it('describes free delivery and the arrival of a live price', () => {
    expect(liveRow(live({ deliveryCents: 0, arrivalDays: 5 })).meta).toBe(
      'Free delivery · arrives in about 5 days',
    );
  });

  it('describes a delivery charge and a one-day arrival', () => {
    expect(liveRow(live({ deliveryCents: 250, arrivalDays: 1 })).meta).toBe(
      'Includes $2.50 delivery · arrives in about 1 day',
    );
  });

  it('says only what Zinc supplied for a live price', () => {
    expect(liveRow(live({ deliveryCents: null, arrivalDays: 3 })).meta).toBe(
      'Arrives in about 3 days',
    );
    expect(liveRow(live({ deliveryCents: 0, arrivalDays: null })).meta).toBe('Free delivery');
    expect(liveRow(live({ deliveryCents: null, arrivalDays: null })).meta).toBeNull();
  });
});

describe('buildStoreComparison — notes under the list', () => {
  it('qualifies stored quotes because full delivered costs are unknown', () => {
    expect(comparison([o('a', 1), o('b', 2)]).notes).toEqual([QUALIFIED_NOTE]);
  });

  it('says live prices are estimates', () => {
    const { notes } = comparison([o('a', 1, { sourceUrl: amazon() })], {
      live: new Map([[`amazon:${ASIN}`, live()]]),
      connected: connected('amazon'),
    });
    expect(notes).toEqual([QUALIFIED_NOTE, ESTIMATE_NOTE]);
  });

  it('explains “Too late” when a store is', () => {
    const { notes } = comparison([o('a', 1, { sourceUrl: amazon() })], {
      live: new Map([[`amazon:${ASIN}`, live({ arrivalDays: 9 })]]),
      connected: connected('amazon'),
      daysOfStockLeft: 4,
    });
    expect(notes).toEqual([QUALIFIED_NOTE, ESTIMATE_NOTE, TOO_LATE_NOTE]);
  });
});

describe('buildStoreComparison — arrives too late', () => {
  const offers = [
    o('slow', 1, { sourceUrl: amazon() }),
    o('stored', 2, { sourceUrl: 'https://shop.example/p' }),
  ];
  const slow = new Map([
    [`amazon:${ASIN}`, live({ priceCents: 100, deliveryCents: 0, arrivalDays: 14 })],
  ]);

  it('marks an arrival after the stock runs out and ranks it after one in time', () => {
    const rows = compare(offers, {
      live: slow,
      connected: connected('amazon'),
      daysOfStockLeft: 12,
    });
    expect(rows.map((r) => [r.vendorId, r.tooLate, r.isBest])).toEqual([
      ['stored', false, false],
      ['slow', true, false],
    ]);
  });

  it('does not call an arrival on the last day of stock too late', () => {
    const rows = compare(offers, {
      live: slow,
      connected: connected('amazon'),
      daysOfStockLeft: 14,
    });
    expect(rows.find((r) => r.vendorId === 'slow')!.tooLate).toBe(false);
  });

  it('marks nothing too late when the days of stock left are unknown', () => {
    for (const daysOfStockLeft of [undefined, null]) {
      const rows = compare(offers, { live: slow, connected: connected('amazon'), daysOfStockLeft });
      expect(rows.some((r) => r.tooLate)).toBe(false);
    }
  });

  it('names no best store when every store arrives too late', () => {
    const rows = compare([o('slow', 1, { sourceUrl: amazon() })], {
      live: slow,
      connected: connected('amazon'),
      daysOfStockLeft: 2,
    });
    expect(rows[0]).toMatchObject({ tooLate: true, isBest: false });
  });
});

describe('buildStoreComparison — orderable', () => {
  it('can order from a connected store the rail supports', () => {
    const [row] = compare([o('a', 1, { sourceUrl: amazon() })], { connected: connected('amazon') });
    expect(row).toMatchObject({ orderable: true, retailer: 'amazon', productUrl: amazon() });
  });

  it('cannot order from a supported store that is not connected', () => {
    const [row] = compare([o('a', 1, { sourceUrl: amazon() })], {
      connected: connected('walmart'),
    });
    expect(row).toMatchObject({ orderable: false, retailer: 'amazon' });
  });

  it('cannot order from a vendor that must be verified first, which the order would refuse', () => {
    const [row] = compare([o('a', 1, { sourceUrl: amazon(), verifyBeforeOrdering: true })], {
      connected: connected('amazon'),
    });
    expect(row).toMatchObject({
      orderable: false,
      needsVerification: true,
      retailer: 'amazon',
      productUrl: amazon(),
    });
  });

  it('says a store not yet connected needs no verification, so connecting it would do', () => {
    const [row] = compare([o('a', 1, { sourceUrl: amazon() })], { connected: connected() });
    expect(row).toMatchObject({ orderable: false, needsVerification: false });
  });

  it('cannot order from an unknown store or a row with no product page', () => {
    const rows = compare(
      [o('a', 1, { sourceUrl: 'https://www.medline.com/p/1' }), o('b', 2, { sourceUrl: null })],
      { connected: connected('amazon') },
    );
    expect(rows.map((r) => [r.orderable, r.retailer, r.productUrl])).toEqual([
      [false, null, 'https://www.medline.com/p/1'],
      [false, null, null],
    ]);
  });

  it('orders from a connected store Zinc cannot price live, at the stored price', () => {
    const url = 'https://www.homedepot.com/p/bucket/100';
    const offers = [o('a', 1, { sourceUrl: url })];
    expect(planLiveLookups(offers, connected('homedepot'))).toEqual([]);
    expect(compare(offers, { connected: connected('homedepot') })[0]).toMatchObject({
      orderable: true,
      retailer: 'homedepot',
      source: 'stored',
    });
  });
});

describe('buildStoreComparison — one row per product page', () => {
  it('collapses two vendors on the same product page to the cheaper stored quote', () => {
    const rows = compare([
      o('amazon-business', 3, { vendorName: 'Amazon', sourceUrl: amazon() }),
      o('amazon-com', 2, { vendorName: 'amazon.com', sourceUrl: `${amazon()}?th=1` }),
      o('other', 4, { sourceUrl: amazon('B000000001') }),
    ]);
    expect(rows.map((r) => r.vendorId)).toEqual(['amazon-com', 'other']);
  });

  it('keeps the first of two equally cheap quotes on the same page', () => {
    const rows = compare([o('x', 2, { sourceUrl: amazon() }), o('y', 2, { sourceUrl: amazon() })]);
    expect(rows.map((r) => r.vendorId)).toEqual(['x']);
  });

  it('never collapses rows without a product id', () => {
    const rows = compare([
      o('a', 1, { sourceUrl: 'https://www.homedepot.com/p/1' }),
      o('b', 1, { sourceUrl: 'https://www.homedepot.com/p/1' }),
      o('c', 1, { sourceUrl: null }),
      o('d', 1, { sourceUrl: null }),
    ]);
    expect(rows).toHaveLength(4);
  });
});

describe('planLiveLookups', () => {
  it('asks once per product page on a connected store', () => {
    const offers = [
      o('a', 1, { sourceUrl: amazon() }),
      o('b', 2, { sourceUrl: `${amazon()}/ref=x` }),
      o('c', 3, { sourceUrl: 'https://www.walmart.com/ip/Gel/145678923' }),
    ];
    expect(planLiveLookups(offers, connected('amazon', 'walmart'))).toEqual([
      { key: `amazon:${ASIN}`, retailer: 'amazon', productId: ASIN },
      { key: 'walmart:145678923', retailer: 'walmart', productId: '145678923' },
    ]);
  });

  it('skips stores that are not connected, pages without an id, and stores Zinc cannot price', () => {
    const offers = [
      o('a', 1, { sourceUrl: amazon() }),
      o('b', 1, { sourceUrl: 'https://www.amazon.com/s?k=gloves' }),
      o('c', 1, { sourceUrl: 'https://www.target.com/p/gel/-/A-14912090' }),
      o('d', 1, { sourceUrl: null }),
    ];
    expect(planLiveLookups(offers, connected('target'))).toEqual([]);
    expect(planLiveLookups(offers, connected())).toEqual([]);
  });
});
