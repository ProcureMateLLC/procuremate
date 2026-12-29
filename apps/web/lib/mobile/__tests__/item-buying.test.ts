import { describe, expect, it } from 'vitest';
import type { PriceMetrics } from '@/lib/buy-agent/price-metrics';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import type { StoreComparison, StoreRow } from '@/lib/buy/compare-stores-model';
import { WATCH_SCHEDULE_LINE, checkCostLine } from '@/lib/pricing/price-watch';
import type { WatchedStore, WatchedStoresView } from '@/lib/pricing/watched-stores-load';
import { buildMobileItemBuying, buildMobileStoreComparison } from '../item-buying';
import { cableIntelligence } from '@/tests/fixtures/item-intelligence';
import { describeItemIntelligence } from '@/lib/inventory/item-intelligence-view';
import { pluralizeUnit } from '@/lib/inventory/units';

const NOW = '2026-09-23T12:00:00.000Z';

it('serializes the same C09 evidence without adding installed-client fields or contradictory timing', () => {
  const intelligence = cableIntelligence();
  const args = { ...input(), unit: 'cable', intelligence, reorderBy: intelligence.reorder.plan };
  const wire = buildMobileItemBuying(args);
  const view = describeItemIntelligence(intelligence, (n) => pluralizeUnit('cable', n));
  expect(Object.keys(wire).sort()).toEqual(['price', 'reorderBy', 'stores', 'timing']);
  expect(Object.keys(wire.reorderBy!).sort()).toEqual([
    'detail',
    'footnote',
    'headline',
    'nextAction',
    'rows',
    'summary',
  ]);
  expect(wire.reorderBy).toEqual({
    headline: view.headline,
    summary: view.summary,
    detail: view.detail,
    footnote: view.footnote,
    nextAction: view.nextAction,
    rows: view.rows,
  });
  expect(wire.timing).toBeNull();
  expect(wire.price).not.toBeNull();
});

const metrics = (over: Partial<PriceMetrics> = {}): PriceMetrics => ({
  sampleSize: 6,
  current: 1.25,
  currentObservedAt: '2026-09-20T09:00:00.000Z',
  low: 1.1,
  high: 1.6,
  average: 1.4,
  median: 1.35,
  trend30: null,
  trend60: null,
  trend90: null,
  volatility: 0.1,
  lastChange: null,
  pctFromBaseline: -0.125,
  ...over,
});

const plan: ReorderByPlan = {
  status: 'dated',
  buildingId: 'b-1',
  buildingName: 'Main building',
  productKey: 'canon-1',
  productName: 'Gloves',
  evidence: {
    windowDays: 60,
    sampleCount: 12,
    unitsPerWeek: 7,
    onHand: 3,
    incomingUnits: 0,
    incomingOrders: 0,
    incomingUnknownQty: 0,
    leadDays: 3,
    leadSource: 'vendor',
    bufferDays: 2,
    daysLeft: 3,
  },
  suggested: null,
  nextAction: null,
  daysUntilOrder: 0,
  confidence: 'medium',
};

const store = (over: Partial<WatchedStore> = {}): WatchedStore => ({
  priceId: 'price-1',
  vendorId: 'v-1',
  vendorName: 'Amazon',
  verifyBeforeOrdering: false,
  unitPrice: 1.25,
  packSize: 24,
  shipping: 0,
  packTotal: 30,
  sourceUrl: 'https://www.amazon.com/dp/B000000001',
  removable: true,
  watching: true,
  freshness: {
    tier: 'fresh',
    label: 'Checked 3 days ago',
    detail: null,
    failureReason: null,
    ageDays: 3,
  },
  ...over,
});

const stores = (over: Partial<WatchedStoresView> = {}): WatchedStoresView => ({
  stores: [store()],
  hiddenWatchedVendorIds: [],
  checkCostMicros: null,
  ...over,
});

const input = (over: Partial<Parameters<typeof buildMobileItemBuying>[0]> = {}) => ({
  unit: null,
  metrics: metrics(),
  reorderBy: plan,
  stores: stores(),
  canWatch: true,
  now: NOW,
  ...over,
});

describe('buildMobileItemBuying — price', () => {
  it('states the latest price with its date, never that it was checked', () => {
    expect(buildMobileItemBuying(input()).price).toEqual({
      current: 1.25,
      priceDateLabel: 'Price from 3 days ago',
      vsUsualLabel: '12.5% below usual',
      sampleSize: 6,
    });
  });

  it('shows no price summary below two recorded prices, the web card’s rule', () => {
    expect(buildMobileItemBuying(input({ metrics: metrics({ sampleSize: 1 }) })).price).toBeNull();
    expect(buildMobileItemBuying(input({ metrics: metrics({ current: null }) })).price).toBeNull();
  });

  it('says nothing about the usual price without a baseline', () => {
    const price = buildMobileItemBuying(
      input({ metrics: metrics({ pctFromBaseline: null }) }),
    ).price;
    expect(price?.vsUsualLabel).toBeNull();
  });
});

describe('buildMobileItemBuying — timing', () => {
  it.each([plan, null])(
    'retains the nullable legacy field without a second conflicting timing decision',
    (reorderBy) => {
      const buying = buildMobileItemBuying(input({ reorderBy }));
      expect(buying.timing).toBeNull();
      expect(buying.reorderBy?.headline ?? null).toBe(reorderBy ? 'Order today' : null);
    },
  );

  // One price compared with itself proves nothing: the web card shows no advice
  // below two recorded prices, so neither does the phone.
  it.each([
    ['one recorded price', metrics({ sampleSize: 1 })],
    ['no current price', metrics({ current: null })],
  ])('shows no timing advice with %s, as the web card does', (_label, thin) => {
    const buying = buildMobileItemBuying(input({ metrics: thin }));
    expect(buying.price).toBeNull();
    expect(buying.timing).toBeNull();
  });
});

describe('buildMobileItemBuying — reorder date', () => {
  it('words the plan in the item’s own unit', () => {
    const reorderBy = buildMobileItemBuying(input({ unit: 'box' })).reorderBy;
    expect(reorderBy?.headline).toBe('Order today');
    expect(reorderBy?.rows).toContainEqual({ label: 'On hand', value: '3 boxes' });
    expect(reorderBy?.rows).toContainEqual({ label: 'Typical usage', value: '7 boxes/week' });
    expect(reorderBy?.nextAction).toBeNull();
    // The phone parses this strictly: only what it shows.
    expect(Object.keys(reorderBy ?? {}).sort()).toEqual([
      'detail',
      'footnote',
      'headline',
      'nextAction',
      'rows',
      'summary',
    ]);
  });

  it('offers the next step when the history is too thin for a date', () => {
    const reorderBy = buildMobileItemBuying(
      input({
        reorderBy: {
          ...plan,
          status: 'insufficient_history',
          evidence: { ...plan.evidence, daysLeft: null },
          nextAction: 'set_target',
        } as ReorderByPlan,
      }),
    ).reorderBy;
    expect(reorderBy?.headline).toBe('Set a target before planning');
    expect(reorderBy?.summary).toBeNull();
    expect(reorderBy?.nextAction).toEqual({ kind: 'set_target', label: 'Set a target' });
  });

  it('has no reorder card without a plan', () => {
    expect(buildMobileItemBuying(input({ reorderBy: null })).reorderBy).toBeNull();
  });
});

describe('buildMobileItemBuying — where to buy', () => {
  it('lists each store with its freshness, the schedule and the cost of a check', () => {
    const view = stores({ hiddenWatchedVendorIds: ['v-hidden'], checkCostMicros: 12_000 });
    expect(buildMobileItemBuying(input({ stores: view, canWatch: false })).stores).toEqual({
      stores: [
        {
          vendorId: 'v-1',
          vendorName: 'Amazon',
          unitPrice: 1.25,
          packSize: 24,
          shipping: 0,
          packTotal: 30,
          watching: true,
          freshness: { label: 'Checked 3 days ago', detail: null, failed: false },
        },
      ],
      hiddenWatchedVendorIds: ['v-hidden'],
      canWatch: false,
      scheduleLine: WATCH_SCHEDULE_LINE,
      costLine: checkCostLine(12_000),
    });
  });

  // Where to buy states the delivered pack, as the web and Compare stores do.
  it('carries each store’s delivery, so the delivered price can be explained', () => {
    const view = stores({ stores: [store({ unitPrice: 1.25, shipping: 2.5, packTotal: 32.5 })] });
    const [row] = buildMobileItemBuying(input({ stores: view })).stores.stores;
    expect(row).toMatchObject({ unitPrice: 1.25, packSize: 24, shipping: 2.5, packTotal: 32.5 });
  });

  it('flags a failed check', () => {
    const view = stores({
      stores: [
        store({
          freshness: {
            tier: 'failed',
            label: 'Last attempt failed · price is 3 days old',
            detail: 'The store didn’t show a price for this product.',
            failureReason: 'not_found',
            ageDays: 3,
          },
        }),
      ],
    });
    const [row] = buildMobileItemBuying(input({ stores: view })).stores.stores;
    expect(row?.freshness).toEqual({
      label: 'Last attempt failed · price is 3 days old',
      detail: 'The store didn’t show a price for this product.',
      failed: true,
    });
  });
});

const row = (over: Partial<StoreRow> = {}): StoreRow => ({
  vendorId: 'v-1',
  vendorName: 'Amazon',
  packSize: 24,
  packPrice: 15.49,
  perUnit: 15.49 / 24,
  arrivalDays: 5,
  available: true,
  source: 'live',
  tooLate: false,
  orderable: true,
  needsVerification: false,
  retailer: 'amazon',
  productUrl: 'https://www.amazon.com/dp/B000000001',
  isBest: true,
  meta: 'Free delivery · arrives in about 5 days',
  ...over,
});

const comparison = (rows: StoreRow[], notes: string[] = []): StoreComparison => ({ rows, notes });

describe('buildMobileStoreComparison', () => {
  it('prices each offer per pack in whole cents and keeps the comparison’s words', () => {
    const notes = ['Store prices and arrival times are estimates.'];
    expect(
      buildMobileStoreComparison({
        productName: 'Gloves',
        comparison: comparison([row()], notes),
        shortfallUnits: 40,
        onTheWay: false,
      }),
    ).toEqual({
      productName: 'Gloves',
      onTheWay: false,
      offers: [
        {
          vendorId: 'v-1',
          vendorName: 'Amazon',
          packSize: 24,
          packPriceCents: 1549,
          meta: 'Free delivery · arrives in about 5 days',
          best: true,
          tooLate: false,
          available: true,
          orderable: true,
          retailer: 'amazon',
          retailerLabel: 'Amazon',
          productUrl: 'https://www.amazon.com/dp/B000000001',
          suggestedPacks: 2,
        },
      ],
      notes,
    });
  });

  it('says when the item already has an order on the way', () => {
    expect(
      buildMobileStoreComparison({
        productName: 'Gloves',
        comparison: comparison([row()]),
        shortfallUnits: 40,
        onTheWay: true,
      }).onTheWay,
    ).toBe(true);
  });

  it('suggests one pack when the building is not short', () => {
    const [offer] = buildMobileStoreComparison({
      productName: 'Gloves',
      comparison: comparison([row()]),
      shortfallUnits: null,
      onTheWay: false,
    }).offers;
    expect(offer?.suggestedPacks).toBe(1);
  });

  it('never lets the cart order a listing whose link is not http(s)', () => {
    const [offer] = buildMobileStoreComparison({
      productName: 'Gloves',
      comparison: comparison([row({ productUrl: 'javascript:alert(1)' })]),
      shortfallUnits: 40,
      onTheWay: false,
    }).offers;
    expect(offer?.productUrl).toBeNull();
    expect(offer?.orderable).toBe(false);
  });

  it('keeps a store the rail cannot order from as a link, with no store label', () => {
    const [offer] = buildMobileStoreComparison({
      productName: 'Gloves',
      comparison: comparison([
        row({
          retailer: null,
          orderable: false,
          source: 'stored',
          available: null,
          productUrl: 'https://shop.example/gloves',
        }),
      ]),
      shortfallUnits: 40,
      onTheWay: false,
    }).offers;
    expect(offer).toMatchObject({
      orderable: false,
      retailer: null,
      retailerLabel: null,
      productUrl: 'https://shop.example/gloves',
    });
  });
});
