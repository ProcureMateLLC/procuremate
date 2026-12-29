import type {
  MobileItemBuying,
  MobileStoreComparison,
  MobileWatchReceipt,
} from '@procuremate/shared-types';

import {
  loadItemBuying,
  loadItemOffers,
  mobileItemBuyingSchema,
  mobileStoreComparisonSchema,
  mobileWatchReceiptSchema,
  saveWatchedStores,
} from '../buying';

const ids = {
  item: '11111111-1111-4111-8111-111111111111',
  supplyCo: '22222222-2222-4222-8222-222222222222',
  careSupply: '33333333-3333-4333-8333-333333333333',
  hidden: '44444444-4444-4444-8444-444444444444',
} as const;

const validBuying: MobileItemBuying = {
  price: {
    current: 1.17,
    priceDateLabel: 'Price from 3 days ago',
    vsUsualLabel: '12.5% below usual',
    sampleSize: 12,
  },
  timing: { headline: 'A good time to buy', detail: 'The price is below usual.' },
  reorderBy: {
    headline: 'Order in 5 days',
    summary: 'About 12 days left. Delivery takes about 5 days.',
    detail: 'At this pace, your stock lasts about 12 days.',
    rows: [
      { label: 'Usage window', value: 'Last 60 days · 18 recorded uses' },
      { label: 'Delivery estimate', value: '5 days · assumed' },
    ],
    footnote: 'This is an estimate.',
    nextAction: null,
  },
  stores: {
    stores: [
      {
        vendorId: ids.supplyCo,
        vendorName: 'SupplyCo',
        unitPrice: 1.17,
        packSize: 24,
        packTotal: 28.08,
        shipping: 0,
        watching: true,
        freshness: { label: 'Checked today', detail: null, failed: false },
      },
      {
        vendorId: ids.careSupply,
        vendorName: 'Care Supply',
        unitPrice: 1.25,
        packSize: 24,
        packTotal: 32.5,
        shipping: 2.5,
        watching: false,
        freshness: {
          label: 'Last attempt failed · price is 4 days old',
          detail: 'The store did not respond.',
          failed: true,
        },
      },
    ],
    hiddenWatchedVendorIds: [ids.hidden],
    canWatch: true,
    scheduleLine: 'Watched stores are checked about once a week.',
    costLine: 'Each store check runs one AI web search, paid from your AI credit.',
  },
};

const validComparison: MobileStoreComparison = {
  productName: 'Toilet paper',
  offers: [
    {
      vendorId: ids.supplyCo,
      vendorName: 'SupplyCo',
      packSize: 24,
      packPriceCents: 2800,
      meta: 'Free delivery · arrives in about 5 days',
      best: true,
      tooLate: false,
      available: true,
      orderable: true,
      retailer: 'amazon',
      retailerLabel: 'Amazon',
      productUrl: 'https://www.amazon.com/dp/B000000000',
      suggestedPacks: 2,
    },
    {
      vendorId: ids.careSupply,
      vendorName: 'Care Supply',
      packSize: 1,
      packPriceCents: 130,
      meta: 'Price from Aug 24',
      best: false,
      tooLate: false,
      available: null,
      orderable: false,
      retailer: null,
      retailerLabel: null,
      productUrl: null,
      suggestedPacks: 1,
    },
  ],
  notes: ['Delivery times are estimates.'],
  onTheWay: false,
};

it('accepts shared stock and exact spend evidence in the installed strict row shape', () => {
  const payload = {
    ...validBuying,
    timing: null,
    reorderBy: {
      ...validBuying.reorderBy!,
      headline: 'Order in 3 days',
      rows: [
        { label: 'Scope', value: 'This exact product · this building, all rooms' },
        { label: 'On hand in this building', value: '20 cables' },
        { label: 'Verified purchase spend', value: 'USD 1,000.00' },
        { label: 'Purchase period', value: '2026-10-01 to 2026-11-01 (end excluded; UTC)' },
        { label: 'Purchase coverage', value: 'Recorded facts only; source coverage unknown.' },
      ],
    },
  };
  expect(mobileItemBuyingSchema.parse(payload)).toEqual(payload);
  expect(mobileItemBuyingSchema.safeParse({ ...payload, intelligence: {} }).success).toBe(false);
  expect(
    mobileItemBuyingSchema.safeParse({
      ...payload,
      reorderBy: { ...payload.reorderBy, orderBy: '2026-10-28' },
    }).success,
  ).toBe(false);
});

it('loads the item buying read through the abortable read adapter', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue(validBuying);

  await expect(loadItemBuying(ids.item, { client: { get }, signal })).resolves.toEqual(validBuying);
  expect(get).toHaveBeenCalledWith(
    `/api/mobile/inventory/${ids.item}/buying`,
    mobileItemBuyingSchema,
    { signal },
  );
});

it('refuses an item id that is not a route uuid before any request', async () => {
  const get = jest.fn();
  const request = jest.fn();

  await expect(loadItemBuying('../orders', { client: { get } })).rejects.toMatchObject({
    kind: 'incompatible',
    status: 0,
  });
  await expect(loadItemOffers('not-an-id', { client: { request } })).rejects.toMatchObject({
    kind: 'incompatible',
    status: 0,
  });
  await expect(
    saveWatchedStores({ itemId: 'x', vendorIds: [] }, { client: { request } }),
  ).rejects.toMatchObject({ kind: 'incompatible', status: 0 });
  expect(get).not.toHaveBeenCalled();
  expect(request).not.toHaveBeenCalled();
});

it('exact-parses the item buying contract, including the empty states', () => {
  expect(mobileItemBuyingSchema.parse(validBuying)).toEqual(validBuying);
  const empty: MobileItemBuying = {
    price: null,
    timing: null,
    reorderBy: {
      headline: 'Not enough usage history yet',
      summary: null,
      detail: 'A reorder date will appear when there is enough reliable information.',
      rows: [],
      footnote: null,
      nextAction: { kind: 'set_target', label: 'Set a target' },
    },
    stores: { ...validBuying.stores, stores: [], hiddenWatchedVendorIds: [], canWatch: false },
  };
  expect(mobileItemBuyingSchema.parse(empty)).toEqual(empty);
  expect(mobileItemBuyingSchema.parse({ ...empty, reorderBy: null })).toEqual({
    ...empty,
    reorderBy: null,
  });
});

const store = validBuying.stores.stores[0]!;
const reorderBy = validBuying.reorderBy!;

it.each([
  ['an extra top-level key', { ...validBuying, bestOffer: null }],
  ['an extra price key', { ...validBuying, price: { ...validBuying.price!, checkedLabel: 'x' } }],
  ['an extra timing key', { ...validBuying, timing: { ...validBuying.timing!, signal: 'buy' } }],
  ['an extra reorder key', { ...validBuying, reorderBy: { ...reorderBy, date: '2026-09-25' } }],
  [
    'an extra reorder row key',
    { ...validBuying, reorderBy: { ...reorderBy, rows: [{ label: 'a', value: 'b', tone: 'x' }] } },
  ],
  [
    'an unknown next action',
    { ...validBuying, reorderBy: { ...reorderBy, nextAction: { kind: 'buy', label: 'Buy' } } },
  ],
  [
    'an extra stores key',
    { ...validBuying, stores: { ...validBuying.stores, nextCheckAt: '2026-09-28T00:00:00Z' } },
  ],
  [
    'an extra store key',
    { ...validBuying, stores: { ...validBuying.stores, stores: [{ ...store, removable: true }] } },
  ],
  [
    'an extra freshness key',
    {
      ...validBuying,
      stores: {
        ...validBuying.stores,
        stores: [{ ...store, freshness: { ...store.freshness, tier: 'fresh' } }],
      },
    },
  ],
  // Fields the phone never shows are not part of the contract.
  ['an order-today flag', { ...validBuying, reorderBy: { ...reorderBy, orderToday: true } }],
  [
    'a store link',
    {
      ...validBuying,
      stores: {
        ...validBuying.stores,
        stores: [{ ...store, sourceUrl: 'https://supply.example/tp' }],
      },
    },
  ],
  [
    'a store without its delivery charge',
    {
      ...validBuying,
      stores: {
        ...validBuying.stores,
        stores: [{ ...store, shipping: undefined }],
      },
    },
  ],
  [
    'a negative delivery charge',
    { ...validBuying, stores: { ...validBuying.stores, stores: [{ ...store, shipping: -1 }] } },
  ],
  [
    'a non-uuid hidden watched store',
    { ...validBuying, stores: { ...validBuying.stores, hiddenWatchedVendorIds: ['vendor'] } },
  ],
  [
    'a fractional pack size',
    { ...validBuying, stores: { ...validBuying.stores, stores: [{ ...store, packSize: 1.5 }] } },
  ],
  ['a negative price', { ...validBuying, price: { ...validBuying.price!, current: -1 } }],
])('rejects an item buying read with %s', (_label, payload) => {
  expect(mobileItemBuyingSchema.safeParse(payload).success).toBe(false);
});

// The offers read may wait on a live store price, and each live price is a
// metered call: the phone waits a little longer than the route's own 30 s
// budget so it does not throw away an answer the server is about to send.
it('loads the store comparison with a timeout longer than the route budget', async () => {
  const signal = new AbortController().signal;
  const request = jest.fn().mockResolvedValue(validComparison);

  await expect(loadItemOffers(ids.item, { client: { request }, signal })).resolves.toEqual(
    validComparison,
  );
  expect(request).toHaveBeenCalledWith(
    `/api/mobile/inventory/${ids.item}/offers`,
    mobileStoreComparisonSchema,
    { signal, timeoutMs: 35_000 },
  );
});

const offer = validComparison.offers[0]!;

it('exact-parses the store comparison contract, including an item already on the way', () => {
  expect(mobileStoreComparisonSchema.parse(validComparison)).toEqual(validComparison);
  const coming = { ...validComparison, onTheWay: true };
  expect(mobileStoreComparisonSchema.parse(coming)).toEqual(coming);
});

it.each([
  ['an extra top-level key', { ...validComparison, daysLeft: 4 }],
  ['an extra offer key', { ...validComparison, offers: [{ ...offer, packPrice: 28 }] }],
  ['fractional cents', { ...validComparison, offers: [{ ...offer, packPriceCents: 2800.5 }] }],
  ['negative cents', { ...validComparison, offers: [{ ...offer, packPriceCents: -1 }] }],
  ['zero suggested packs', { ...validComparison, offers: [{ ...offer, suggestedPacks: 0 }] }],
  [
    'a price source the phone never shows',
    { ...validComparison, offers: [{ ...offer, source: 'live' }] },
  ],
  ['no word on an order already on the way', { ...validComparison, onTheWay: undefined }],
  [
    'an unsafe product page',
    { ...validComparison, offers: [{ ...offer, productUrl: 'javascript:alert(1)' }] },
  ],
  ['a non-uuid vendor', { ...validComparison, offers: [{ ...offer, vendorId: 'supplyco' }] }],
])('rejects a store comparison with %s', (_label, payload) => {
  expect(mobileStoreComparisonSchema.safeParse(payload).success).toBe(false);
});

it('saves the whole watched set with a PUT, never a toggle', async () => {
  const receipt: MobileWatchReceipt = { watchedVendorIds: [ids.supplyCo, ids.hidden] };
  const request = jest.fn().mockResolvedValue(receipt);

  await expect(
    saveWatchedStores(
      { itemId: ids.item, vendorIds: [ids.supplyCo, ids.hidden] },
      { client: { request } },
    ),
  ).resolves.toEqual(receipt);
  expect(request).toHaveBeenCalledWith(
    `/api/mobile/inventory/${ids.item}/watch`,
    mobileWatchReceiptSchema,
    { body: { vendorIds: [ids.supplyCo, ids.hidden] }, method: 'PUT', signal: undefined },
  );
});

it('exact-parses the watch receipt', () => {
  expect(mobileWatchReceiptSchema.parse({ watchedVendorIds: [] })).toEqual({
    watchedVendorIds: [],
  });
  expect(mobileWatchReceiptSchema.safeParse({ watchedVendorIds: [], saved: true }).success).toBe(
    false,
  );
  expect(mobileWatchReceiptSchema.safeParse({ watchedVendorIds: ['vendor'] }).success).toBe(false);
});
