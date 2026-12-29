import {
  MOBILE_API_VERSION,
  type MobileOrderingContext,
  type MobilePlacedOrder,
  type MobilePlaceOrderInput,
  type MobileStoreComparison,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadOrderingContext } from '../../../lib/api/ordering';
import type { Connectivity } from '../../../lib/device/network';
import { openVerifiedVendorOffer } from '../../../lib/device/browser';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { eventHandler } from '../../../test/event-handler';
import { CheckoutScreen } from '../checkout-screen';
import type { RestockCartLine } from '../restock-cart';

jest.mock('../../../lib/api/ordering', () => ({ loadOrderingContext: jest.fn() }));
jest.mock('../../../lib/device/network', () => ({ getConnectivity: jest.fn() }));
jest.mock('../../../lib/device/browser', () => ({ openVerifiedVendorOffer: jest.fn() }));

const loadContextMock = jest.mocked(loadOrderingContext);
const queryClients = new Set<QueryClient>();

const ids = {
  paper: '11111111-1111-4111-8111-111111111111',
  soap: '22222222-2222-4222-8222-222222222222',
  amazonVendor: '33333333-3333-4333-8333-333333333333',
  walmartVendor: '44444444-4444-4444-8444-444444444444',
  main: '55555555-5555-4555-8555-555555555555',
  annex: '66666666-6666-4666-8666-666666666666',
  clinic: '77777777-7777-4777-8777-777777777777',
} as const;

const bootstrap: ReadyMobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'nursing_home' },
  role: 'owner',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-09-23T12:00:00.000Z',
};

const paper: RestockCartLine = {
  itemId: ids.paper,
  productName: 'Toilet paper',
  vendorId: ids.amazonVendor,
  vendorName: 'Amazon',
  retailer: 'amazon',
  retailerLabel: 'Amazon',
  productUrl: 'https://www.amazon.com/dp/B000PAPER',
  packSize: 24,
  packPriceCents: 1549,
  packs: 2,
  addedAt: 1_790_000_000_000,
};

const soap: RestockCartLine = {
  itemId: ids.soap,
  productName: 'Hand soap',
  vendorId: ids.walmartVendor,
  vendorName: 'Walmart',
  retailer: 'walmart',
  retailerLabel: 'Walmart',
  productUrl: 'https://www.walmart.com/ip/soap',
  packSize: 6,
  packPriceCents: 1800,
  packs: 1,
  addedAt: 1_790_000_000_000,
};

const context: MobileOrderingContext = {
  open: true,
  testMode: false,
  buildings: [
    { locationId: ids.main, name: 'Main building', address: '1 Main St, Brooklyn NY' },
    { locationId: ids.annex, name: 'Annex', address: null },
    { locationId: ids.clinic, name: 'Clinic', address: '5 Side St, Brooklyn NY' },
  ],
  stores: [{ retailer: 'amazon', label: 'Amazon' }],
};

const expectedInput: MobilePlaceOrderInput = {
  locationId: ids.main,
  approvedTotalCents: 3098,
  lines: [
    {
      recommendationId: null,
      inventoryItemId: ids.paper,
      productUrl: 'https://www.amazon.com/dp/B000PAPER',
      quantity: 2,
      vendorId: ids.amazonVendor,
      packSize: 24,
      unitPriceDollars: 15.49,
    },
  ],
};

const comparison: MobileStoreComparison = {
  productName: 'Toilet paper',
  onTheWay: false,
  offers: [],
  notes: [],
};

const placed: MobilePlacedOrder = { status: 'placed', alreadyPlaced: false };
const online: Connectivity = { status: 'online', connectionType: 'wifi' };

beforeEach(() => {
  jest.mocked(openVerifiedVendorOffer).mockReset().mockResolvedValue(undefined);
  loadContextMock.mockReset();
  loadContextMock.mockResolvedValue(context);
});

afterEach(async () => {
  await cleanup();
  for (const queryClient of queryClients) queryClient.clear();
  queryClients.clear();
});

it('reviews one store order before tax and places exactly what was approved', async () => {
  const placeOrder = jest.fn().mockResolvedValue(placed);
  const onRemove = jest.fn().mockResolvedValue([]);
  const onViewOrders = jest.fn();
  const { queryClient } = await renderCheckout({ placeOrder, onRemove, onViewOrders });
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  const store = await screen.findByTestId('checkout-store-amazon');
  expect(within(store).getByText('Toilet paper')).toBeTruthy();
  expect(within(store).getByText('$15.49 per pack of 24')).toBeTruthy();
  expect(within(store).getByText('$30.98')).toBeTruthy();
  expect(within(store).getByText('Payment: Your Amazon account')).toBeTruthy();
  expect(within(store).getByText('Total before tax: $30.98')).toBeTruthy();
  expect(
    within(store).getByText("Tax isn't included. You'll approve a maximum next."),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Deliver to Main building' })).toHaveProp(
    'accessibilityState',
    expect.objectContaining({ selected: true }),
  );
  // A building without a complete delivery address cannot be chosen.
  expect(screen.queryByRole('button', { name: 'Deliver to Annex' })).toBeNull();
  expect(
    screen.getByText('Annex needs a delivery address — add it in ProcureMate on the web.'),
  ).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Review purchase approval' }));
  expect(screen.getByRole('header', { name: 'Approve this purchase?' })).toBeTruthy();
  expect(screen.getByText('2 × Toilet paper, pack of 24')).toBeTruthy();
  expect(screen.getByText('Deliver to: Main building, 1 Main St, Brooklyn NY')).toBeTruthy();
  expect(screen.getByText("Maximum you're approving: $32.53")).toBeTruthy();
  expect(
    screen.getByText(
      "This is your total plus 5% to cover tax and small price changes. If the store's total comes to more, the order won't be placed. If we can't confirm the result, it stays visible in Orders.",
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/Test mode/)).toBeNull();
  expect(placeOrder).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));
  expect(placeOrder).toHaveBeenCalledTimes(1);
  expect(placeOrder).toHaveBeenCalledWith(expectedInput);

  expect(await screen.findByText('Order placed')).toBeTruthy();
  expect(screen.getByText("Amazon placed your order. It's in Orders now.")).toBeTruthy();
  expect(onRemove).toHaveBeenCalledWith([ids.paper]);
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: mobileProductQueryKey(
      { userId: 'user-1', organizationId: 'org-1' },
      'retailer-orders',
    ),
  });
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'actions'),
  });

  await fireEvent.press(screen.getByRole('button', { name: 'View orders' }));
  expect(onViewOrders).toHaveBeenCalledTimes(1);
});

it('refuses to send while offline and keeps the order to try again', async () => {
  const placeOrder = jest.fn();
  const onRemove = jest.fn().mockResolvedValue([]);
  await renderCheckout({
    placeOrder,
    onRemove,
    getConnectivity: jest.fn().mockResolvedValue({ status: 'offline', connectionType: 'none' }),
  });

  await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));

  expect(await screen.findByText('Order not placed')).toBeTruthy();
  expect(screen.getByText("You're offline. Nothing was sent. Connect and try again.")).toBeTruthy();
  expect(placeOrder).not.toHaveBeenCalled();
  expect(onRemove).not.toHaveBeenCalled();
  expect(screen.getByRole('header', { name: 'Approve this purchase?' })).toBeTruthy();
});

it('never calls an unanswered order failed, and takes it out of the cart', async () => {
  const placeOrder = jest
    .fn()
    .mockRejectedValue({ kind: 'timeout', message: 'The request took too long.' });
  const onRemove = jest.fn().mockResolvedValue([]);
  const onViewOrders = jest.fn();
  const { queryClient } = await renderCheckout({ placeOrder, onRemove, onViewOrders });
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));

  expect(await screen.findByText('Awaiting confirmation')).toBeTruthy();
  expect(
    screen.getByText(
      "We harbor't heard back from Amazon yet, so this order may already be placed. Don't order it again. Check Orders in a few minutes, and if it still isn't confirmed, check your Amazon account's orders first.",
    ),
  ).toBeTruthy();
  expect(screen.getByText('2 × Toilet paper, pack of 24')).toBeTruthy();
  expect(screen.getByText('Maximum approved: $32.53')).toBeTruthy();
  expect(screen.queryByText('Order not placed')).toBeNull();
  expect(onRemove).toHaveBeenCalledWith([ids.paper]);
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: mobileProductQueryKey(
      { userId: 'user-1', organizationId: 'org-1' },
      'retailer-orders',
    ),
  });

  await fireEvent.press(screen.getByRole('button', { name: 'View orders' }));
  expect(onViewOrders).toHaveBeenCalledTimes(1);
});

it.each([
  ['a placed order', 'Order placed', () => Promise.resolve(placed)],
  [
    'an unanswered order',
    'Awaiting confirmation',
    () => Promise.reject({ kind: 'timeout', message: 'The request took too long.' }),
  ],
] as const)(
  'marks the item on the way in its saved store comparison after %s, without asking any store',
  async (_outcome, title, answer) => {
    const { queryClient } = await renderCheckout({ placeOrder: jest.fn(answer) });
    const offersKey = mobileProductQueryKey(
      { userId: 'user-1', organizationId: 'org-1' },
      'item-offers',
      ids.paper,
    );
    queryClient.setQueryData<MobileStoreComparison>(offersKey, comparison);
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

    await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));

    expect(await screen.findByText(title)).toBeTruthy();
    expect(queryClient.getQueryData(offersKey)).toEqual({ ...comparison, onTheWay: true });
    // Refetching the comparison would pay for live store prices again.
    expect(invalidate).not.toHaveBeenCalledWith({
      queryKey: expect.arrayContaining(['item-offers']),
    });
  },
);

// Nothing was bought, so the cart stays available for the same order to be retried.
it.each([
  [
    false,
    'failed',
    "Amazon didn't complete this order. Check the reason in Orders, then try again with the same items.",
  ],
  [
    true,
    'failed',
    "This order was already sent today, so nothing new was ordered. Amazon didn't complete this order. Check the reason in Orders, then try again with the same items.",
  ],
  [
    true,
    'cancelled',
    'This order was already sent today, so nothing new was ordered. Amazon cancelled this order. Check the reason in Orders, then try again with the same items.',
  ],
] as const)(
  'keeps an order the store did not complete (already sent: %s, %s) in the cart, still offering stores',
  async (alreadyPlaced, status, message) => {
    const onRemove = jest.fn().mockResolvedValue([]);
    const { queryClient } = await renderCheckout({
      placeOrder: jest.fn().mockResolvedValue({ status, alreadyPlaced }),
      onRemove,
    });
    const offersKey = mobileProductQueryKey(
      { userId: 'user-1', organizationId: 'org-1' },
      'item-offers',
      ids.paper,
    );
    queryClient.setQueryData<MobileStoreComparison>(offersKey, comparison);

    await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
    await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));

    expect(await screen.findByText('Order not placed')).toBeTruthy();
    expect(screen.getByText(message)).toBeTruthy();
    expect(onRemove).not.toHaveBeenCalled();
    expect(screen.getByRole('header', { name: 'Approve this purchase?' })).toBeTruthy();
    expect(queryClient.getQueryData(offersKey)).toEqual(comparison);
  },
);

it('shows a definite refusal, keeps the lines, and retries with the identical order', async () => {
  const placeOrder = jest
    .fn()
    .mockRejectedValueOnce({
      kind: 'conflict',
      status: 409,
      code: 'price_changed',
      message: "Amazon's price changed since you reviewed it. Check the new price, then order.",
    })
    .mockResolvedValueOnce(placed);
  const onRemove = jest.fn().mockResolvedValue([]);
  await renderCheckout({ placeOrder, onRemove });

  await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));

  expect(await screen.findByText('Order not placed')).toBeTruthy();
  expect(
    screen.getByText(
      "Amazon's price changed since you reviewed it. Check the new price, then order.",
    ),
  ).toBeTruthy();
  expect(onRemove).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));
  expect(await screen.findByText('Order placed')).toBeTruthy();
  expect(placeOrder).toHaveBeenCalledTimes(2);
  expect(placeOrder.mock.calls[1]?.[0]).toEqual(placeOrder.mock.calls[0]?.[0]);
});

it('keeps the order when the phone went offline before sending it', async () => {
  const placeOrder = jest
    .fn()
    .mockRejectedValue({ kind: 'offline', message: 'You appear to be offline', notSent: true });
  const onRemove = jest.fn().mockResolvedValue([]);
  await renderCheckout({ placeOrder, onRemove });

  await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));

  expect(await screen.findByText('Order not placed')).toBeTruthy();
  expect(screen.getByText("You're offline. Nothing was sent. Connect and try again.")).toBeTruthy();
  expect(screen.queryByText('Awaiting confirmation')).toBeNull();
  expect(onRemove).not.toHaveBeenCalled();
});

it('refuses to order an item already on the way, and keeps it on the order', async () => {
  const placeOrder = jest.fn().mockRejectedValue({
    kind: 'conflict',
    status: 409,
    code: 'already_on_the_way',
    message: 'This item is already on the way. Check it in when it arrives before ordering more.',
  });
  const onRemove = jest.fn().mockResolvedValue([]);
  await renderCheckout({ placeOrder, onRemove });

  await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));

  expect(await screen.findByText('Order not placed')).toBeTruthy();
  expect(
    screen.getByText(
      'This item is already on the way. Check it in when it arrives before ordering more.',
    ),
  ).toBeTruthy();
  expect(onRemove).not.toHaveBeenCalled();
  expect(screen.getByRole('header', { name: 'Approve this purchase?' })).toBeTruthy();
});

it('sends one order for a double tap', async () => {
  let answer: ((order: MobilePlacedOrder) => void) | undefined;
  const placeOrder = jest.fn().mockReturnValue(
    new Promise<MobilePlacedOrder>((resolve) => {
      answer = resolve;
    }),
  );
  await renderCheckout({ placeOrder });

  await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
  const approve = eventHandler(screen.getByRole('button', { name: 'Approve purchase' }), 'onPress');
  try {
    await act(async () => {
      void approve();
      void approve();
    });
    expect(placeOrder).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Placing order' })).toHaveProp(
      'accessibilityState',
      expect.objectContaining({ busy: true, disabled: true }),
    );
  } finally {
    // Never left pending, even when an assertion fails: an order that never
    // answers keeps Jest from exiting.
    await act(async () => {
      answer?.(placed);
    });
  }
  expect(await screen.findByText('Order placed')).toBeTruthy();
});

it('places the order to the building chosen', async () => {
  const placeOrder = jest.fn().mockResolvedValue(placed);
  await renderCheckout({ placeOrder });

  await fireEvent.press(await screen.findByRole('button', { name: 'Deliver to Clinic' }));
  expect(screen.getByRole('button', { name: 'Deliver to Clinic' })).toHaveProp(
    'accessibilityState',
    expect.objectContaining({ selected: true }),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Review purchase approval' }));
  expect(screen.getByText('Deliver to: Clinic, 5 Side St, Brooklyn NY')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Approve purchase' }));

  expect(placeOrder).toHaveBeenCalledWith({ ...expectedInput, locationId: ids.clinic });
});

it('changes packs and removes a line from the order', async () => {
  const onSetPacks = jest.fn().mockResolvedValue([]);
  const onRemove = jest.fn().mockResolvedValue([]);
  await renderCheckout({ lines: [{ ...paper, packs: 1 }], onSetPacks, onRemove });

  expect(await screen.findByRole('button', { name: 'Fewer packs of Toilet paper' })).toHaveProp(
    'accessibilityState',
    expect.objectContaining({ disabled: true }),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'More packs of Toilet paper' }));
  expect(onSetPacks).toHaveBeenCalledWith(ids.paper, 2);

  await fireEvent.press(screen.getByRole('button', { name: 'Remove Toilet paper' }));
  expect(onRemove).toHaveBeenCalledWith([ids.paper]);
});

it('counts an item sold singly in units and one sold in packs in packs', async () => {
  const gloves: RestockCartLine = {
    ...paper,
    itemId: ids.soap,
    productName: 'Nitrile gloves',
    productUrl: 'https://www.amazon.com/dp/B000GLOVES',
    packSize: 1,
    packPriceCents: 999,
  };
  await renderCheckout({ lines: [{ ...paper, packs: 1 }, gloves] });

  expect(await screen.findByLabelText('1 pack')).toBeTruthy();
  expect(screen.getByLabelText('2 units')).toBeTruthy();
});

it('only offers approval for a store the workspace has connected', async () => {
  await renderCheckout({ lines: [paper, soap] });

  const walmart = await screen.findByTestId('checkout-store-walmart');
  expect(
    within(walmart).getByText(
      'Connect your Walmart account in ProcureMate on the web before ordering.',
    ),
  ).toBeTruthy();
  expect(within(walmart).queryByRole('button', { name: 'Review purchase approval' })).toBeNull();
  const amazon = screen.getByTestId('checkout-store-amazon');
  expect(within(amazon).getByRole('button', { name: 'Review purchase approval' })).toBeTruthy();
});

it("says so when the order goes to the store's test sandbox", async () => {
  loadContextMock.mockResolvedValue({ ...context, testMode: true });
  await renderCheckout();

  await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
  expect(
    screen.getByText("Test mode — this order goes to the store's sandbox, not a real purchase."),
  ).toBeTruthy();
});

it('goes back to editing from the approval step without sending anything', async () => {
  const placeOrder = jest.fn();
  await renderCheckout({ placeOrder });

  await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase approval' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Go back and edit' }));
  expect(screen.getByRole('button', { name: 'Review purchase approval' })).toBeTruthy();
  expect(placeOrder).not.toHaveBeenCalled();
});

it('names a building that still needs a delivery address, next to the ones that can take it', async () => {
  loadContextMock.mockResolvedValue({
    ...context,
    buildings: [
      { locationId: ids.main, name: 'Main building', address: '1 Main St, Brooklyn NY' },
      { locationId: ids.annex, name: 'Annex', address: null },
    ],
  });
  await renderCheckout();

  expect(await screen.findByRole('button', { name: 'Deliver to Main building' })).toHaveProp(
    'accessibilityState',
    expect.objectContaining({ selected: true }),
  );
  expect(
    screen.getByText('Annex needs a delivery address — add it in ProcureMate on the web.'),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Deliver to Annex' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Review purchase approval' })).toBeTruthy();
});

it('asks for a delivery address before anything can be approved', async () => {
  loadContextMock.mockResolvedValue({
    ...context,
    buildings: [{ locationId: ids.annex, name: 'Annex', address: null }],
  });
  const first = await renderCheckout();

  expect(
    await screen.findByText('Annex needs a delivery address — add it in ProcureMate on the web.'),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Review purchase approval' })).toBeNull();
  await first.view.unmount();

  loadContextMock.mockResolvedValue({ ...context, buildings: [] });
  await renderCheckout();
  expect(
    await screen.findByText(
      'Add a delivery address for a building in ProcureMate on the web before ordering.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Review purchase approval' })).toBeNull();
});

it('keeps saved items editable and offers the store when ordering is not set up', async () => {
  loadContextMock.mockResolvedValue({
    open: false,
    testMode: false,
    buildings: [],
    stores: [],
  });
  const onRemove = jest.fn().mockResolvedValue([]);
  const onSetPacks = jest.fn().mockResolvedValue([]);
  const placeOrder = jest.fn();
  await renderCheckout({ onRemove, onSetPacks, placeOrder });

  expect(await screen.findByText("Ordering isn't set up yet")).toBeTruthy();
  expect(screen.getByText('Toilet paper')).toBeTruthy();
  expect(screen.getByText(/Your cart is saved/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Review purchase approval' })).toBeNull();
  expect(screen.queryByText(/Connect your Amazon account/)).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'More packs of Toilet paper' }));
  expect(onSetPacks).toHaveBeenCalledWith(ids.paper, 3);
  await fireEvent.press(screen.getByRole('button', { name: 'View Toilet paper at Amazon' }));
  expect(openVerifiedVendorOffer).toHaveBeenCalledWith(paper.productUrl);
  expect(onRemove).not.toHaveBeenCalled();
  expect(placeOrder).not.toHaveBeenCalled();
});

it('keeps a store-opening failure local and lets the person retry without placing an order', async () => {
  loadContextMock.mockResolvedValue({ open: false, testMode: false, buildings: [], stores: [] });
  jest.mocked(openVerifiedVendorOffer).mockRejectedValueOnce(new Error('Could not open'));
  const onRemove = jest.fn();
  const placeOrder = jest.fn();
  await renderCheckout({ onRemove, placeOrder });
  const link = await screen.findByRole('button', { name: 'View Toilet paper at Amazon' });
  await fireEvent.press(link);
  expect(screen.getByText('The store page could not open. Try the store link again.')).toBeTruthy();
  await fireEvent.press(link);
  expect(screen.queryByText('The store page could not open. Try the store link again.')).toBeNull();
  expect(openVerifiedVendorOffer).toHaveBeenCalledTimes(2);
  expect(onRemove).not.toHaveBeenCalled();
  expect(placeOrder).not.toHaveBeenCalled();
});

it('tells staff who can place orders, without loading checkout', async () => {
  await renderCheckout({ role: 'staff' });

  expect(await screen.findByText('Only owners and managers can place orders.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Review purchase approval' })).toBeNull();
  expect(loadContextMock).not.toHaveBeenCalled();
});

it('says the order is empty when nothing has been chosen', async () => {
  await renderCheckout({ lines: [] });

  expect(await screen.findByText('Your order is empty')).toBeTruthy();
});

it('retries checkout when it cannot load, and shows Restock as coming soon when it is off', async () => {
  loadContextMock
    .mockReset()
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline.' })
    .mockResolvedValueOnce(context);
  const first = await renderCheckout();
  expect(await screen.findByText("Checkout couldn't load")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('button', { name: 'Review purchase approval' })).toBeTruthy();
  await first.view.unmount();

  loadContextMock.mockRejectedValueOnce({
    kind: 'forbidden',
    status: 403,
    message: 'Restock is coming soon.',
    code: 'restock_unavailable',
  });
  await renderCheckout();
  expect(await screen.findByText('Restock is coming soon')).toBeTruthy();
});

async function renderCheckout({
  getConnectivity = jest.fn().mockResolvedValue(online),
  lines = [paper],
  onRemove = jest.fn().mockResolvedValue([]),
  onSetPacks = jest.fn().mockResolvedValue([]),
  onViewOrders = jest.fn(),
  placeOrder = jest.fn().mockResolvedValue(placed),
  role = 'owner',
}: Readonly<{
  getConnectivity?: () => Promise<Connectivity>;
  lines?: readonly RestockCartLine[];
  onRemove?: (itemIds: readonly string[]) => Promise<unknown>;
  onSetPacks?: (itemId: string, packs: number) => Promise<unknown>;
  onViewOrders?: () => void;
  placeOrder?: (input: MobilePlaceOrderInput) => Promise<MobilePlacedOrder>;
  role?: ReadyMobileBootstrap['role'];
}> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(
    <CheckoutScreen
      bootstrap={{ ...bootstrap, role }}
      getConnectivity={getConnectivity}
      lines={lines}
      onBack={jest.fn()}
      onRemove={onRemove}
      onSetPacks={onSetPacks}
      onViewOrders={onViewOrders}
      placeOrder={placeOrder}
    />,
    { wrapper: Wrapper },
  );
  return { queryClient, view };
}
