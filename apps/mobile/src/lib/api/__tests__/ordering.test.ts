import type {
  MobileOrderingContext,
  MobilePlacedOrder,
  MobilePlaceOrderInput,
  MobileRetailerOrders,
} from '@procuremate/shared-types';

import {
  loadOrderingContext,
  loadRetailerOrders,
  mobileOrderingContextSchema,
  mobilePlacedOrderSchema,
  mobileRetailerOrdersSchema,
  placeOrder,
} from '../ordering';

const ids = {
  main: '11111111-1111-4111-8111-111111111111',
  annex: '22222222-2222-4222-8222-222222222222',
  order: '33333333-3333-4333-8333-333333333333',
  item: '44444444-4444-4444-8444-444444444444',
  vendor: '55555555-5555-4555-8555-555555555555',
} as const;

const validContext: MobileOrderingContext = {
  open: true,
  testMode: false,
  buildings: [
    { locationId: ids.main, name: 'Main building', address: '1 Main St, Brooklyn NY' },
    { locationId: ids.annex, name: 'Annex', address: null },
  ],
  stores: [{ retailer: 'amazon', label: 'Amazon' }],
};

const validOrders: MobileRetailerOrders = {
  orders: [
    {
      id: ids.order,
      storeLabel: 'Amazon',
      state: 'awaiting_confirmation',
      requestedAt: '2026-09-23T10:00:00.123456+00:00',
      maxPriceCents: 5880,
      lines: [{ productName: 'Toilet paper', packs: 2, packSize: 24 }],
    },
    {
      id: ids.order,
      storeLabel: 'homedepot',
      state: 'not_confirmed',
      requestedAt: '2026-09-22T10:00:00.000Z',
      maxPriceCents: 1260,
      lines: [],
    },
  ],
};

const input: MobilePlaceOrderInput = {
  locationId: ids.main,
  approvedTotalCents: 5600,
  lines: [
    {
      recommendationId: null,
      inventoryItemId: ids.item,
      productUrl: 'https://www.amazon.com/dp/B000000000',
      quantity: 2,
      vendorId: ids.vendor,
      packSize: 24,
      unitPriceDollars: 28,
    },
  ],
};

it('loads the checkout context through the abortable read adapter', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue(validContext);

  await expect(loadOrderingContext({ client: { get }, signal })).resolves.toEqual(validContext);
  expect(get).toHaveBeenCalledWith('/api/mobile/ordering/context', mobileOrderingContextSchema, {
    signal,
  });
});

it('exact-parses the checkout context, including ordering switched off', () => {
  expect(mobileOrderingContextSchema.parse(validContext)).toEqual(validContext);
  const closed: MobileOrderingContext = { open: false, testMode: false, buildings: [], stores: [] };
  expect(mobileOrderingContextSchema.parse(closed)).toEqual(closed);
});

it.each([
  ['an extra top-level key', { ...validContext, paymentMethod: '4242' }],
  [
    'an extra building key',
    { ...validContext, buildings: [{ ...validContext.buildings[0]!, shipTo: {} }] },
  ],
  [
    'an extra store key',
    { ...validContext, stores: [{ ...validContext.stores[0]!, status: 'active' }] },
  ],
  [
    'a non-uuid building',
    { ...validContext, buildings: [{ ...validContext.buildings[0]!, locationId: 'main' }] },
  ],
])('rejects a checkout context with %s', (_label, payload) => {
  expect(mobileOrderingContextSchema.safeParse(payload).success).toBe(false);
});

it('loads unconfirmed store orders through the abortable read adapter', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue(validOrders);

  await expect(loadRetailerOrders({ client: { get }, signal })).resolves.toEqual(validOrders);
  expect(get).toHaveBeenCalledWith('/api/mobile/ordering/orders', mobileRetailerOrdersSchema, {
    signal,
  });
});

const retailerOrder = validOrders.orders[0]!;

it('exact-parses unconfirmed store orders', () => {
  expect(mobileRetailerOrdersSchema.parse(validOrders)).toEqual(validOrders);
});

it.each([
  ['an extra order key', { orders: [{ ...retailerOrder, providerOrderId: null }] }],
  [
    'an extra line key',
    { orders: [{ ...retailerOrder, lines: [{ ...retailerOrder.lines[0]!, unitPrice: 28 }] }] },
  ],
  ['an unknown state', { orders: [{ ...retailerOrder, state: 'placed' }] }],
  ['a date without a zone', { orders: [{ ...retailerOrder, requestedAt: '2026-09-23 10:00' }] }],
  ['fractional cents', { orders: [{ ...retailerOrder, maxPriceCents: 58.8 }] }],
])('rejects unconfirmed store orders with %s', (_label, payload) => {
  expect(mobileRetailerOrdersSchema.safeParse(payload).success).toBe(false);
});

// The order may reach a real store: the phone waits as long as the route may
// run rather than giving up and leaving the person unsure while it completes.
it('places one store order with a POST that waits as long as the route runs', async () => {
  const placed: MobilePlacedOrder = { status: 'placed', alreadyPlaced: false };
  const request = jest.fn().mockResolvedValue(placed);

  await expect(placeOrder(input, { client: { request } })).resolves.toEqual(placed);
  expect(request).toHaveBeenCalledWith('/api/mobile/ordering/orders', mobilePlacedOrderSchema, {
    body: input,
    method: 'POST',
    timeoutMs: 60_000,
  });
});

it('sends the identical body on a retry of the same order', async () => {
  const request = jest.fn().mockRejectedValueOnce({ kind: 'timeout', message: 'timed out' });
  request.mockResolvedValueOnce({ status: 'placing', alreadyPlaced: true });

  await expect(placeOrder(input, { client: { request } })).rejects.toMatchObject({
    kind: 'timeout',
  });
  await placeOrder(input, { client: { request } });

  expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
});

it('exact-parses the placed order', () => {
  const placed: MobilePlacedOrder = { status: 'pending', alreadyPlaced: true };
  expect(mobilePlacedOrderSchema.parse(placed)).toEqual(placed);
  // The phone never shows the order's id, so it is not part of the answer.
  expect(mobilePlacedOrderSchema.safeParse({ ...placed, orderId: ids.order }).success).toBe(false);
  expect(mobilePlacedOrderSchema.safeParse({ ...placed, providerOrderId: 'z' }).success).toBe(
    false,
  );
  expect(mobilePlacedOrderSchema.safeParse({ ...placed, status: 'order_placed' }).success).toBe(
    false,
  );
});
