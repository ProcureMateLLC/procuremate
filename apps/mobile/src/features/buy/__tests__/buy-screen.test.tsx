import {
  MOBILE_API_VERSION,
  type MobileActions,
  type MobileBootstrap,
  type MobileBuyFilter,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import type { ComponentProps, PropsWithChildren } from 'react';

import { loadActions } from '../../../lib/api/actions';
import { mobileProductQueryKey } from '../../../lib/query/query-key';
import { eventHandler } from '../../../test/event-handler';
import { AppThemeProvider } from '../../../theme/use-app-theme';
import { BuyScreen } from '../buy-screen';

jest.mock('../explore-supplies', () => ({ ExploreSupplies: () => null }));
jest.mock('../retailer-orders', () => {
  const { Text } = jest.requireActual('react-native');
  return { RetailerOrders: () => <Text>Orders the store has not confirmed</Text> };
});

jest.mock('../../../lib/api/actions', () => ({
  ...jest.requireActual('../../../lib/api/actions'),
  loadActions: jest.fn(),
}));

const loadActionsMock = jest.mocked(loadActions);
const testQueryClients = new Set<QueryClient>();
const ids = {
  canonical: '11111111-1111-4111-8111-111111111111',
  inventory: '22222222-2222-4222-8222-222222222222',
  unpricedInventory: '33333333-3333-4333-8333-333333333333',
  recommendation: '44444444-4444-4444-8444-444444444444',
  sourceItem: '55555555-5555-4555-8555-555555555555',
  room: '66666666-6666-4666-8666-666666666666',
  order: '77777777-7777-4777-8777-777777777777',
} as const;

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'homeless_shelter' },
  role: 'manager',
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
  serverTime: '2026-08-01T12:00:00.000Z',
} as const satisfies MobileBootstrap;

const actions: MobileActions = {
  buys: [
    {
      id: 'building-1:gloves',
      canonicalItemId: ids.canonical,
      inventoryItemId: ids.inventory,
      recommendationId: ids.recommendation,
      productName: 'Gloves',
      buildingName: 'Main',
      onHand: 2,
      par: 8,
      buyQuantity: 6,
      urgency: 'critical',
      offer: {
        vendorName: 'Supply Co',
        unitPrice: 4,
        landedCost: 4.5,
        estimatedAnnualSavings: 120,
        sourceUrl: 'https://supplier.example/gloves',
      },
      allowedActions: ['approve', 'dismiss'],
    },
    {
      id: 'building-1:soap',
      canonicalItemId: null,
      inventoryItemId: ids.unpricedInventory,
      recommendationId: null,
      productName: 'Soap',
      buildingName: 'Main',
      onHand: 1,
      par: 5,
      buyQuantity: 4,
      urgency: 'high',
      offer: null,
      allowedActions: [],
    },
  ],
  moves: [
    {
      id: 'building-1:wipes:item-stock:room-clinic',
      productName: 'Wipes',
      buildingName: 'Main',
      fromItemId: ids.sourceItem,
      fromRoomName: 'Stock room',
      toRoomId: ids.room,
      toRoomName: 'Clinic',
      quantity: 4,
    },
  ],
  orders: [
    {
      id: ids.order,
      productName: 'Masks',
      vendorName: 'Supply Co',
      status: 'awaiting_receipt',
      expectedQuantity: 12,
      receivedQuantity: null,
      updatedAt: '2026-07-29T12:00:00.000Z',
      allowedActions: [],
    },
  ],
};

beforeEach(() => {
  loadActionsMock.mockReset();
});

afterEach(async () => {
  await cleanup();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('starts in Explore while retaining the source-backed move recommendation', async () => {
  loadActionsMock.mockResolvedValue(actions);
  const onTabChange = jest.fn();

  await renderBuy({ onTabChange });

  expect(await screen.findByRole('tab', { name: 'Explore all supplies' })).toBeTruthy();
  expect(screen.getByRole('tab', { name: 'Move 1' }).props.accessibilityState).toEqual({
    selected: false,
  });
  expect(onTabChange).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('tab', { name: 'Move 1' }));
  expect(screen.getByText('Wipes')).toBeTruthy();
  expect(onTabChange).toHaveBeenCalledWith('move');
});

it.each(['buy', 'move', 'orders'] as const)(
  'preserves an explicit %s route filter instead of applying the async default',
  async (initialTab) => {
    loadActionsMock.mockResolvedValue(actions);
    const onTabChange = jest.fn();

    await renderBuy({ initialTab, onTabChange });

    expect(await screen.findByRole('tab', { name: tabName(initialTab) })).toHaveProp(
      'accessibilityState',
      { selected: true },
    );
    expect(onTabChange).not.toHaveBeenCalled();
  },
);

it('uses accessible URL-backed tabs as the only list filters', async () => {
  loadActionsMock.mockResolvedValue(actions);
  const onTabChange = jest.fn();
  await renderBuy({ initialTab: 'buy', onTabChange });
  expect(await screen.findByText('Gloves')).toBeTruthy();
  expect(screen.getByLabelText('Buy action filters')).toHaveProp('accessibilityRole', 'tablist');

  await fireEvent.press(screen.getByRole('tab', { name: 'Move 1' }));
  expect(screen.getByText('Wipes')).toBeTruthy();
  expect(screen.queryByText('Gloves')).toBeNull();
  expect(onTabChange).toHaveBeenLastCalledWith('move');

  await fireEvent.press(screen.getByRole('tab', { name: 'Past orders 1' }));
  expect(screen.getByText('Masks')).toBeTruthy();
  expect(screen.queryByText('Wipes')).toBeNull();
  expect(onTabChange).toHaveBeenLastCalledWith('orders');
});

it('does not claim the building is stocked when a search hides its purchase actions', async () => {
  loadActionsMock.mockResolvedValue(actions);
  await renderBuy({ initialTab: 'buy' });
  await screen.findByText('Gloves');
  await fireEvent.changeText(screen.getByLabelText('Find supplies'), 'unmatched supply');
  expect(screen.getByText('No matching supplies')).toBeTruthy();
  expect(screen.queryByText('No purchases needed')).toBeNull();
  await fireEvent.changeText(screen.getByLabelText('Find supplies'), '');
  expect(screen.getByText('Gloves')).toBeTruthy();
});

it('opens only a source-backed verified offer and exposes item detail for an unpriced shortage', async () => {
  loadActionsMock.mockResolvedValue(actions);
  const onOpenOffer = jest.fn().mockResolvedValue(undefined);
  const onItemPress = jest.fn();
  await renderBuy({ initialTab: 'buy', onItemPress, onOpenOffer });
  await screen.findByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Open verified offer for Gloves' }));
  expect(onOpenOffer).toHaveBeenCalledWith('https://supplier.example/gloves');

  expect(screen.getByText('No verified vendor offer is available yet.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /find vendor/i })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Review item details for Soap' }));
  expect(onItemPress).toHaveBeenCalledWith(ids.unpricedInventory);
});

it('shows browser-opening failure with one working retry', async () => {
  loadActionsMock.mockResolvedValue(actions);
  const onOpenOffer = jest
    .fn()
    .mockRejectedValueOnce(new Error('Browser unavailable'))
    .mockResolvedValueOnce(undefined);
  await renderBuy({ initialTab: 'buy', onOpenOffer });
  await screen.findByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Open verified offer for Gloves' }));
  expect(await screen.findByText('Vendor offer could not open')).toBeTruthy();
  expect(screen.getByText('Browser unavailable')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(onOpenOffer).toHaveBeenCalledTimes(2);
});

it('confirms a source-authorized approval once and explains that no order or payment is made', async () => {
  loadActionsMock.mockResolvedValue(actions);
  const approve = jest.fn().mockResolvedValue({ accepted: true });
  await renderBuy({ initialTab: 'buy', onApproveRecommendation: approve });
  await screen.findByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Approve recommendation for Gloves' }));
  expect(screen.getByRole('header', { name: 'Approve this recommendation?' })).toBeTruthy();
  expect(screen.getByText(/does not place an order or charge a payment method/i)).toBeTruthy();
  expect(approve).not.toHaveBeenCalled();

  await fireEvent.press(screen.getByRole('button', { name: 'Approve recommendation' }));
  expect(approve).toHaveBeenCalledTimes(1);
  expect(approve).toHaveBeenCalledWith(
    ids.recommendation,
    expect.stringMatching(/^recommendation-approve-/),
  );
  expect(await screen.findByText('Recommendation approved')).toBeTruthy();
  expect(screen.getByText(/No retailer order was placed/i)).toBeTruthy();
});

it('reuses the action request key on an explicit retry and does not optimistically remove the card', async () => {
  loadActionsMock.mockResolvedValue(actions);
  const approve = jest
    .fn()
    .mockRejectedValueOnce({ kind: 'offline', message: 'Connect to retry' })
    .mockResolvedValueOnce({ accepted: true });
  await renderBuy({ initialTab: 'buy', onApproveRecommendation: approve });
  await screen.findByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Approve recommendation for Gloves' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Approve recommendation' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Connect to retry');
  expect(screen.getByText('Approve this recommendation?')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Approve recommendation' }));

  expect(approve).toHaveBeenCalledTimes(2);
  expect(approve.mock.calls[1]?.[1]).toBe(approve.mock.calls[0]?.[1]);
  expect(await screen.findByText('Recommendation approved')).toBeTruthy();
});

it('requires confirmation before dismissing a source-authorized recommendation', async () => {
  loadActionsMock.mockResolvedValue(actions);
  const dismiss = jest.fn().mockResolvedValue({ dismissed: true });
  await renderBuy({ initialTab: 'buy', onDismissRecommendation: dismiss });
  await screen.findByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Dismiss recommendation for Gloves' }));
  expect(screen.getByText('Dismiss this recommendation?')).toBeTruthy();
  expect(dismiss).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Dismiss recommendation' }));

  expect(dismiss).toHaveBeenCalledWith(
    ids.recommendation,
    expect.stringMatching(/^recommendation-dismiss-/),
  );
  expect(await screen.findByRole('alert')).toHaveProp(
    'accessibilityLabel',
    'Recommendation dismissed. Gloves was removed from active recommendations.',
  );
});

it('does not expose transfer, external-purchase, provider-ordering, or payment controls', async () => {
  loadActionsMock.mockResolvedValue(actions);
  await renderBuy({ initialTab: 'orders' });
  await screen.findByText('Masks');
  expect(
    screen.queryByRole('button', { name: /mark.*purchased|buy now|checkout|pay|cart/i }),
  ).toBeNull();
  await fireEvent.press(screen.getByRole('tab', { name: 'Move 1' }));
  expect(screen.queryByRole('button', { name: /move 4/i })).toBeNull();
});

it('confirms and executes one source-backed move, then refetches without optimistic invention', async () => {
  const receipt = {
    moved: 4 as const,
    to_location_id: ids.room,
    dest_item_id: ids.inventory,
    transfer_id: ids.order,
  };
  let resolveTransfer: ((value: typeof receipt) => void) | undefined;
  const transferPending = new Promise<typeof receipt>((resolve) => {
    resolveTransfer = resolve;
  });
  const transfer = jest.fn().mockReturnValue(transferPending);
  loadActionsMock.mockResolvedValueOnce(actions).mockResolvedValueOnce({ ...actions, moves: [] });
  const enabledBootstrap = {
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, internal_transfer: true },
  };
  const rendered = await renderBuy({
    bootstrap: enabledBootstrap,
    initialTab: 'move',
    onTransfer: transfer,
  });
  const { queryClient } = rendered;
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
  await screen.findByText('Wipes');

  await fireEvent.press(screen.getByRole('button', { name: 'Move 4 Wipes' }));
  expect(
    screen.getByRole('header', { name: 'Move 4 Wipes from Stock room to Clinic?' }),
  ).toBeTruthy();
  expect(transfer).not.toHaveBeenCalled();

  const confirm = screen.getByRole('button', { name: 'Move 4' });
  const pressConfirm = eventHandler(confirm, 'onPress');
  await act(() => {
    void pressConfirm();
    void pressConfirm();
  });
  expect(transfer).toHaveBeenCalledTimes(1);
  expect(transfer).toHaveBeenCalledWith(
    { fromItemId: ids.sourceItem, quantity: 4, toRoomId: ids.room },
    expect.any(String),
  );
  expect(
    queryClient.getQueryData(
      mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'actions'),
    ),
  ).toEqual(actions);
  expect(screen.getByRole('button', { name: 'Moving 4' })).toHaveProp('accessibilityState', {
    busy: true,
    disabled: true,
  });

  await act(async () => {
    resolveTransfer?.(receipt);
    await transferPending;
  });

  expect(await screen.findByText('No internal moves needed')).toBeTruthy();
  expect(await screen.findByText('Stock moved')).toBeTruthy();
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'actions',
    ),
  });
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'receiving-detail',
    ),
  });
});

it('closes and rejects a pending move when internal transfers are revoked', async () => {
  const transfer = jest.fn();
  loadActionsMock.mockResolvedValue(actions);
  const enabledBootstrap = {
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, internal_transfer: true },
  };
  const rendered = await renderBuy({
    bootstrap: enabledBootstrap,
    initialTab: 'move',
    onTransfer: transfer,
  });
  await screen.findByText('Wipes');

  await fireEvent.press(screen.getByRole('button', { name: 'Move 4 Wipes' }));
  const staleConfirm = eventHandler(screen.getByRole('button', { name: 'Move 4' }), 'onPress');

  await rendered.view.rerender(
    <BuyScreen
      bootstrap={bootstrap}
      initialTab="move"
      mutationsEnabled
      onItemPress={jest.fn()}
      onTransfer={transfer}
    />,
  );

  expect(
    screen.queryByRole('header', { name: 'Move 4 Wipes from Stock room to Clinic?' }),
  ).toBeNull();
  expect(screen.queryByRole('button', { name: 'Move 4 Wipes' })).toBeNull();
  await act(() => staleConfirm());
  expect(transfer).not.toHaveBeenCalled();
});

it('keeps the same transfer request key for an explicit retry after a lost connection', async () => {
  const transfer = jest
    .fn()
    .mockRejectedValueOnce({ kind: 'offline', message: 'Connect to retry this move' })
    .mockResolvedValueOnce({
      moved: 4,
      to_location_id: ids.room,
      dest_item_id: null,
      transfer_id: ids.order,
    });
  loadActionsMock.mockResolvedValue(actions);
  await renderBuy({
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, internal_transfer: true },
    },
    initialTab: 'move',
    onTransfer: transfer,
  });
  await screen.findByText('Wipes');

  await fireEvent.press(screen.getByRole('button', { name: 'Move 4 Wipes' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Move 4' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Connect to retry this move');
  await fireEvent.press(screen.getByRole('button', { name: 'Move 4' }));

  expect(transfer).toHaveBeenCalledTimes(2);
  expect(transfer.mock.calls[1]?.[1]).toBe(transfer.mock.calls[0]?.[1]);
});

it('marks an authorized accepted order purchased once, explains the boundary, and invalidates dependent reads', async () => {
  const markableActions = {
    ...actions,
    orders: [
      {
        ...actions.orders[0]!,
        status: 'accepted',
        allowedActions: ['mark-purchased'],
      },
    ],
  } as unknown as MobileActions;
  loadActionsMock.mockResolvedValue(markableActions);
  let resolvePurchase: ((receipt: { purchased: true }) => void) | undefined;
  const purchasePending = new Promise<{ purchased: true }>((resolve) => {
    resolvePurchase = resolve;
  });
  const markPurchased = jest.fn().mockReturnValue(purchasePending);
  const rendered = await renderBuy({
    initialTab: 'orders',
    onMarkRecommendationPurchased: markPurchased,
  });
  const invalidate = jest.spyOn(rendered.queryClient, 'invalidateQueries');
  await screen.findByText('Masks');

  await fireEvent.press(screen.getByRole('button', { name: 'Mark Masks purchased' }));
  expect(screen.getByRole('header', { name: 'Mark this purchase?' })).toBeTruthy();
  expect(screen.getByText(/records a purchase you already made/i)).toBeTruthy();
  expect(screen.getByText(/does not place an order or charge a payment method/i)).toBeTruthy();

  const confirm = screen.getByRole('button', { name: 'Mark purchased' });
  const pressConfirm = eventHandler(confirm, 'onPress');
  await act(() => {
    void pressConfirm();
    void pressConfirm();
  });
  expect(markPurchased).toHaveBeenCalledTimes(1);
  expect(markPurchased).toHaveBeenCalledWith(
    ids.order,
    expect.stringMatching(/^recommendation-mark-purchased-/),
  );
  expect(screen.getByRole('button', { name: 'Marking purchased' })).toHaveProp(
    'accessibilityState',
    { busy: true, disabled: true },
  );

  await act(async () => {
    resolvePurchase?.({ purchased: true });
    await purchasePending;
  });

  expect(await screen.findByText('Purchase recorded')).toBeTruthy();
  expect(screen.getByText(/ready for receipt tracking/i)).toBeTruthy();
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'actions',
    ),
  });
});

it('keeps a failed purchase confirmation retryable with the same request key', async () => {
  const markableActions = {
    ...actions,
    orders: [
      {
        ...actions.orders[0]!,
        status: 'accepted',
        allowedActions: ['mark-purchased'],
      },
    ],
  } as unknown as MobileActions;
  loadActionsMock.mockResolvedValue(markableActions);
  const markPurchased = jest
    .fn()
    .mockRejectedValueOnce({ kind: 'offline', message: 'Connect to retry' })
    .mockResolvedValueOnce({ purchased: true });
  await renderBuy({ initialTab: 'orders', onMarkRecommendationPurchased: markPurchased });
  await screen.findByText('Masks');

  await fireEvent.press(screen.getByRole('button', { name: 'Mark Masks purchased' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Mark purchased' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Connect to retry');
  expect(screen.getByText('Mark this purchase?')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Mark purchased' }));

  expect(markPurchased).toHaveBeenCalledTimes(2);
  expect(markPurchased.mock.calls[1]?.[1]).toBe(markPurchased.mock.calls[0]?.[1]);
  expect(await screen.findByText('Purchase recorded')).toBeTruthy();
});

it('renders loading, cold offline, retry, and healthy tab empties truthfully', async () => {
  loadActionsMock.mockReturnValueOnce(new Promise<MobileActions>(() => undefined));
  const loading = await renderBuy({ initialTab: 'buy' });
  expect(screen.getByLabelText('Loading Buy actions')).toBeTruthy();
  await loading.view.unmount();

  loadActionsMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce({ buys: [], moves: [], orders: [] });
  await renderBuy({ initialTab: 'buy' });
  expect(await screen.findByText("You're offline")).toBeTruthy();
  expect(screen.queryByText('Gloves')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('No purchases needed')).toBeTruthy();
  await fireEvent.press(screen.getByRole('tab', { name: 'Move 0' }));
  expect(screen.getByText('No internal moves needed')).toBeTruthy();
  await fireEvent.press(screen.getByRole('tab', { name: 'Past orders 0' }));
  expect(screen.getByText('No past orders yet')).toBeTruthy();
});

// A feature that isn't switched on yet must not look like one that is broken —
// the restock preview gate's refusal renders as coming-soon, with no retry
// button, matching the web /buy page behind the same gate.
it('renders the restock preview refusal as coming soon, not an error', async () => {
  loadActionsMock.mockRejectedValueOnce({
    kind: 'forbidden',
    status: 403,
    message: 'Restock is coming soon.',
    code: 'restock_unavailable',
  });

  await renderBuy({ initialTab: 'buy' });

  expect(await screen.findByText('Restock is coming soon')).toBeTruthy();
  expect(screen.getByText(/aren't switched on for your workspace yet/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('retains source-backed cards with a stale or offline refresh banner and retry', async () => {
  loadActionsMock
    .mockResolvedValueOnce(actions)
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Actions unavailable' })
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' });
  const { queryClient } = await renderBuy({ initialTab: 'buy' });
  expect(await screen.findByText('Gloves')).toBeTruthy();

  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'actions'),
    });
  });
  expect(await screen.findByText('Buy may be out of date')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Connect to continue')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
});

it('keeps cached Buy facts readable but hides every mutation when the session is offline', async () => {
  const mutableActions = {
    ...actions,
    orders: [
      {
        ...actions.orders[0]!,
        status: 'accepted',
        allowedActions: ['mark-purchased'],
      },
    ],
  } as unknown as MobileActions;
  loadActionsMock.mockResolvedValue(mutableActions);
  await renderBuy({
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, internal_transfer: true },
    },
    initialTab: 'buy',
    mutationsEnabled: false,
  });

  expect(await screen.findByText('Connect to continue')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
  expect(
    screen.queryByRole('button', { name: /approve recommendation|dismiss recommendation/i }),
  ).toBeNull();

  await fireEvent.press(screen.getByRole('tab', { name: 'Move 1' }));
  expect(screen.getByText('Wipes')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Move 4 Wipes' })).toBeNull();

  await fireEvent.press(screen.getByRole('tab', { name: 'Past orders 1' }));
  expect(screen.getByText('Masks')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Mark Masks purchased' })).toBeNull();
});

it('turns retained Buy data read-only after its query reports an offline failure', async () => {
  loadActionsMock
    .mockResolvedValueOnce(actions)
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' });
  const rendered = await renderBuy({ initialTab: 'buy' });
  expect(
    await screen.findByRole('button', { name: 'Approve recommendation for Gloves' }),
  ).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Approve recommendation for Gloves' }));
  expect(screen.getByRole('header', { name: 'Approve this recommendation?' })).toBeTruthy();

  await act(async () => {
    await rendered.queryClient.refetchQueries({
      queryKey: mobileProductQueryKey(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        'actions',
      ),
    });
  });

  expect(await screen.findByText('Connect to continue')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
  expect(screen.queryByRole('header', { name: 'Approve this recommendation?' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Approve recommendation for Gloves' })).toBeNull();
});

it('opens the order from the header once it holds something', async () => {
  loadActionsMock.mockResolvedValue(actions);
  const onCartPress = jest.fn();
  const withLines = await renderBuy({ cartCount: 2, onCartPress });

  await fireEvent.press(await screen.findByRole('button', { name: 'Cart 2' }));
  expect(onCartPress).toHaveBeenCalledTimes(1);
  await withLines.view.unmount();

  await renderBuy({ cartCount: 0, onCartPress });
  await screen.findByRole('tab', { name: 'Explore all supplies' });
  expect(screen.queryByRole('button', { name: /cart/i })).toBeNull();
});

it('shows store orders still awaiting confirmation above past orders only', async () => {
  loadActionsMock.mockResolvedValue(actions);
  await renderBuy({ initialTab: 'orders' });

  expect(await screen.findByText('Orders the store has not confirmed')).toBeTruthy();
  expect(screen.getByText('Masks')).toBeTruthy();
  await fireEvent.press(screen.getByRole('tab', { name: 'Needs restock 2' }));
  expect(screen.queryByText('Orders the store has not confirmed')).toBeNull();
});

function tabName(tab: MobileBuyFilter): string {
  if (tab === 'buy') return 'Needs restock 2';
  if (tab === 'move') return 'Move 1';
  return 'Past orders 1';
}

async function renderBuy({
  bootstrap: selectedBootstrap = bootstrap,
  cartCount,
  initialTab = null,
  onCartPress,
  onItemPress = jest.fn(),
  onApproveRecommendation = jest.fn().mockResolvedValue({ accepted: true }),
  onDismissRecommendation = jest.fn().mockResolvedValue({ dismissed: true }),
  onMarkRecommendationPurchased = jest.fn().mockResolvedValue({ purchased: true }),
  onOpenOffer = jest.fn().mockResolvedValue(undefined),
  onTabChange = jest.fn(),
  onTransfer = jest.fn().mockResolvedValue({
    moved: 1,
    to_location_id: ids.room,
    dest_item_id: null,
    transfer_id: ids.order,
  }),
  mutationsEnabled = true,
}: Readonly<{
  bootstrap?: MobileBootstrap;
  cartCount?: number;
  initialTab?: MobileBuyFilter | null;
  onCartPress?: () => void;
  onItemPress?: (itemId: string) => void;
  onApproveRecommendation?: ComponentProps<typeof BuyScreen>['onApproveRecommendation'];
  onDismissRecommendation?: ComponentProps<typeof BuyScreen>['onDismissRecommendation'];
  onMarkRecommendationPurchased?: ComponentProps<typeof BuyScreen>['onMarkRecommendationPurchased'];
  onOpenOffer?: (url: string) => Promise<void>;
  onTabChange?: (tab: MobileBuyFilter) => void;
  onTransfer?: ComponentProps<typeof BuyScreen>['onTransfer'];
  mutationsEnabled?: boolean;
}> = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: 0, retry: false, staleTime: 30_000 } },
  });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={queryClient}>
        <AppThemeProvider>{children}</AppThemeProvider>
      </QueryClientProvider>
    );
  }
  const view = await render(
    <BuyScreen
      bootstrap={selectedBootstrap as typeof bootstrap}
      cartCount={cartCount}
      initialTab={initialTab}
      onCartPress={onCartPress}
      onApproveRecommendation={onApproveRecommendation}
      onDismissRecommendation={onDismissRecommendation}
      onMarkRecommendationPurchased={onMarkRecommendationPurchased}
      onItemPress={onItemPress}
      onOpenOffer={onOpenOffer}
      onTabChange={onTabChange}
      onTransfer={onTransfer}
      mutationsEnabled={mutationsEnabled}
    />,
    { wrapper: Wrapper },
  );
  return { queryClient, view };
}
