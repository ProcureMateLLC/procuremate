import type { MobileShopping, MobileStoreSearch } from '@procuremate/shared-types';

import {
  loadShopping,
  mobileShoppingSchema,
  mobileStoreSearchSchema,
  searchOtherStores,
} from '../shopping';

const ids = {
  soap: '11111111-1111-4111-8111-111111111111',
  gloves: '22222222-2222-4222-8222-222222222222',
} as const;

const validShopping: MobileShopping = {
  buyAgain: [
    {
      inventoryItemId: ids.soap,
      productName: 'Hand soap',
      vendorName: 'Supply Co',
      reason: 'Ordered 5 times · last in March',
      unitPrice: 3,
    },
    {
      inventoryItemId: ids.gloves,
      productName: 'Nitrile gloves',
      vendorName: null,
      reason: 'Ordered once · last in August',
      unitPrice: 0.12,
    },
  ],
  deals: [
    {
      title: 'A good price on supplies you use',
      blurb: 'Below what you usually pay.',
      items: [
        {
          inventoryItemId: ids.soap,
          productName: 'Hand soap',
          reason: 'You usually pay $4, lowest since March',
          currentPrice: 3,
          priceDateLabel: 'Price from 3 days ago',
        },
        {
          inventoryItemId: ids.gloves,
          productName: 'Nitrile gloves',
          reason: 'Lowest price in 90 days',
          currentPrice: null,
          priceDateLabel: null,
        },
      ],
    },
  ],
};

const validSearch: MobileStoreSearch = {
  query: 'nitrile gloves',
  searchedRetailers: 2,
  offers: [
    {
      retailer: 'amazon',
      retailerLabel: 'Amazon',
      title: 'Nitrile gloves, 100 count',
      brand: 'Care',
      imageUrl: 'https://images.example/gloves.jpg',
      unitPrice: 0.12,
      packPrice: 11.99,
      packSize: 100,
      shipping: 0,
      productUrl: 'https://www.amazon.com/dp/B000000000',
    },
    {
      retailer: 'walmart',
      retailerLabel: 'Walmart',
      title: 'Exam gloves',
      brand: null,
      imageUrl: null,
      unitPrice: 9.99,
      packPrice: 9.99,
      packSize: null,
      shipping: null,
      productUrl: 'https://www.walmart.com/ip/123',
    },
  ],
};

it('loads Buy again and deals through the abortable read adapter', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue(validShopping);

  await expect(loadShopping({ client: { get }, signal })).resolves.toEqual(validShopping);
  expect(get).toHaveBeenCalledWith('/api/mobile/buy/shopping', mobileShoppingSchema, { signal });
});

it('exact-parses the shopping contract', () => {
  expect(mobileShoppingSchema.parse(validShopping)).toEqual(validShopping);
  expect(mobileShoppingSchema.parse({ buyAgain: [], deals: [] })).toEqual({
    buyAgain: [],
    deals: [],
  });
});

const buyAgainLine = validShopping.buyAgain[0]!;
const dealGroup = validShopping.deals[0]!;
const dealItem = dealGroup.items[0]!;

it.each([
  ['an extra top-level key', { ...validShopping, consider: [] }],
  ['an extra Buy again key', { ...validShopping, buyAgain: [{ ...buyAgainLine, card: null }] }],
  ['an extra deal group key', { ...validShopping, deals: [{ ...dealGroup, id: 'group' }] }],
  [
    'an extra deal item key',
    { ...validShopping, deals: [{ ...dealGroup, items: [{ ...dealItem, urgent: false }] }] },
  ],
  // Fields the phone never shows are not part of the contract.
  ['a Buy again quantity', { ...validShopping, buyAgain: [{ ...buyAgainLine, quantity: 12 }] }],
  [
    'a Buy again link',
    {
      ...validShopping,
      buyAgain: [{ ...buyAgainLine, sourceUrl: 'https://supply.example/soap' }],
    },
  ],
  [
    'a deal link',
    {
      ...validShopping,
      deals: [{ ...dealGroup, items: [{ ...dealItem, sourceUrl: 'https://supply.example/soap' }] }],
    },
  ],
  [
    'a non-uuid item id',
    { ...validShopping, buyAgain: [{ ...buyAgainLine, inventoryItemId: 'soap' }] },
  ],
  ['a negative price', { ...validShopping, buyAgain: [{ ...buyAgainLine, unitPrice: -1 }] }],
  [
    'a non-finite deal price',
    {
      ...validShopping,
      deals: [{ ...dealGroup, items: [{ ...dealItem, currentPrice: Number.NaN }] }],
    },
  ],
])('rejects %s', (_label, payload) => {
  expect(mobileShoppingSchema.safeParse(payload).success).toBe(false);
});

it('searches other stores with a POST that may wait as long as the route runs', async () => {
  const signal = new AbortController().signal;
  const request = jest.fn().mockResolvedValue(validSearch);

  await expect(
    searchOtherStores('nitrile gloves', { client: { request }, signal }),
  ).resolves.toEqual(validSearch);
  expect(request).toHaveBeenCalledWith('/api/buy/product-search', mobileStoreSearchSchema, {
    body: { q: 'nitrile gloves' },
    method: 'POST',
    signal,
    timeoutMs: 60_000,
  });
});

it('exact-parses the store search contract', () => {
  expect(mobileStoreSearchSchema.parse(validSearch)).toEqual(validSearch);
  expect(
    mobileStoreSearchSchema.parse({ query: 'wipes', searchedRetailers: 0, offers: [] }),
  ).toEqual({ query: 'wipes', searchedRetailers: 0, offers: [] });
});

it.each(['partial', 'complete', null])(
  'reads optional coverage %s without changing the strict body',
  async (coverage) => {
    const onPartial = jest.fn();
    const request = jest.fn().mockImplementation((_path, _schema, options) => {
      options.onResponseHeaders(
        new Headers(coverage ? { 'X-ProcureMate-Search-Status': coverage } : {}),
      );
      return Promise.resolve(validSearch);
    });
    await expect(searchOtherStores('gloves', { client: { request }, onPartial })).resolves.toEqual(
      validSearch,
    );
    expect(onPartial).toHaveBeenCalledWith(coverage === 'partial');
  },
);

const searchOffer = validSearch.offers[0]!;

it.each([
  ['an extra top-level key', { ...validSearch, cursor: null }],
  ['an extra offer key', { ...validSearch, offers: [{ ...searchOffer, sku: 'B0' }] }],
  [
    'an unsafe product page',
    { ...validSearch, offers: [{ ...searchOffer, productUrl: 'javascript:alert(1)' }] },
  ],
  [
    'an unsafe image',
    { ...validSearch, offers: [{ ...searchOffer, imageUrl: 'data:image/png;base64,AAAA' }] },
  ],
  ['a missing product page', { ...validSearch, offers: [{ ...searchOffer, productUrl: null }] }],
  ['a fractional pack size', { ...validSearch, offers: [{ ...searchOffer, packSize: 2.5 }] }],
  ['a negative shipping cost', { ...validSearch, offers: [{ ...searchOffer, shipping: -1 }] }],
  ['no listing price', { ...validSearch, offers: [{ ...searchOffer, packPrice: undefined }] }],
  ['a negative listing price', { ...validSearch, offers: [{ ...searchOffer, packPrice: -1 }] }],
])('rejects a store search with %s', (_label, payload) => {
  expect(mobileStoreSearchSchema.safeParse(payload).success).toBe(false);
});
