import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileReceivingDetail,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { ComponentProps, PropsWithChildren } from 'react';

import { loadReceivingDetail } from '../../../lib/api/receiving';
import { eventHandler } from '../../../test/event-handler';
import { ReceivingDetailScreen } from '../receiving-detail-screen';

jest.mock('../../../lib/api/receiving', () => ({
  loadReceiving: jest.fn(),
  loadReceivingDetail: jest.fn(),
}));

const loadDetailMock = jest.mocked(loadReceivingDetail);
const deliveryId = '11111111-1111-4111-8111-111111111111';
const stockId = '22222222-2222-4222-8222-222222222222';
const roomId = '33333333-3333-4333-8333-333333333333';
const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'staff',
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
  serverTime: '2026-07-31T12:00:00.000Z',
} as const satisfies MobileBootstrap;
const delivery: MobileReceivingDetail = {
  kind: 'delivery',
  delivery: {
    id: deliveryId,
    inventoryItemId: stockId,
    productName: 'Nitrile gloves',
    expectedQuantity: null,
    category: 'PPE',
  },
};
const stock: MobileReceivingDetail = {
  kind: 'stock',
  stock: {
    id: stockId,
    productName: 'Hand soap',
    quantityOnHand: 7,
    category: 'Hygiene',
    canPlace: true,
  },
  receivingRoom: { id: roomId, name: 'Receiving' },
  destinations: [{ id: deliveryId, roomName: 'Supply', buildingName: 'Harbor' }],
};
const clients = new Set<QueryClient>();

beforeEach(() => loadDetailMock.mockReset());
afterEach(() => {
  for (const client of clients) client.clear();
  clients.clear();
});

it('shows truthful delivery facts and no fabricated or unavailable action handler', async () => {
  loadDetailMock.mockResolvedValue(delivery);
  await renderDetail(deliveryId);

  expect(await screen.findByText('Nitrile gloves')).toBeTruthy();
  expect(screen.getByText('Expected quantity not recorded')).toBeTruthy();
  expect(screen.getByText('PPE')).toBeTruthy();
  expect(screen.getByText('Check-in is unavailable')).toBeTruthy();
  expect(screen.getByText(/Inventory has not changed/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /check.?in|scan|pallet|close/i })).toBeNull();
  expect(screen.queryByText(/purchase order|vendor|arrival|shortage/i)).toBeNull();
});

it('does not show move-specific reconnect copy for a read-only cached delivery', async () => {
  loadDetailMock.mockResolvedValue(delivery);
  await renderDetail(deliveryId, { mutationsEnabled: false });

  expect(await screen.findByText('Nitrile gloves')).toBeTruthy();
  expect(screen.queryByText('Connect to continue')).toBeNull();
  expect(screen.getByText('Check-in is unavailable')).toBeTruthy();
});

// Every delivery is linked — the database forbids an order without an item —
// so the only delivery screen is the check-in form. It sends the order's own
// item under one key that survives a lost response.
it('checks a delivery in through the existing seam under one stable key', async () => {
  loadDetailMock.mockResolvedValue(delivery);
  const onCheckIn = jest
    .fn()
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValue({ lines_applied: 1, received_matched: 1 });
  await renderDetail(deliveryId, {
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, atomic_receiving: true },
    },
    onCheckIn,
  });

  expect(await screen.findByText('Check this in')).toBeTruthy();
  expect(screen.queryByText(/not linked/i)).toBeNull();
  await fireEvent.changeText(screen.getByLabelText('Quantity received for Nitrile gloves'), '12');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Check in' }));
  });
  expect(screen.getByText('Check-in did not finish')).toBeTruthy();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Check in' }));
  });

  expect(onCheckIn).toHaveBeenCalledTimes(2);
  const first = onCheckIn.mock.calls[0]![0];
  const retry = onCheckIn.mock.calls[1]![0];
  expect(first).toEqual({
    lines: [
      {
        mode: 'existing',
        recommendation_id: deliveryId,
        inventory_item_id: stockId,
        quantity: 12,
      },
    ],
    requestKey: expect.stringMatching(/^checkin-/),
  });
  expect(retry.requestKey).toBe(first.requestKey);
  expect(screen.getByText('Delivery checked in')).toBeTruthy();
});

it('shows actual staged quantity, product condition, and real destinations without Place', async () => {
  loadDetailMock.mockResolvedValue(stock);
  await renderDetail(stockId);

  expect(await screen.findByText('Hand soap')).toBeTruthy();
  expect(screen.getByText('7 in Receiving')).toBeTruthy();
  expect(screen.getByText('Hygiene')).toBeTruthy();
  expect(screen.getByText('Supply')).toBeTruthy();
  expect(screen.getByText('Harbor')).toBeTruthy();
  expect(screen.getByText('Placement is unavailable')).toBeTruthy();
  expect(screen.getByText(/Replay-safe stock movement is not enabled/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /place|move/i })).toBeNull();
});

it('explains product matching and missing destinations without dead controls', async () => {
  loadDetailMock.mockResolvedValue({
    ...stock,
    stock: { ...stock.stock, canPlace: false },
    destinations: [],
  });
  await renderDetail(stockId);

  expect(await screen.findByText('Needs match')).toBeTruthy();
  expect(screen.getByText('No destination rooms are available.')).toBeTruthy();
  expect(screen.getByText(/Match this stock to a tracked product/)).toBeTruthy();
  expect(screen.queryByRole('button', { name: /place|match/i })).toBeNull();
});

it('moves all source-backed Receiving stock after exact confirmation and server refetch', async () => {
  const receipt = {
    moved: 7 as const,
    to_location_id: deliveryId,
    dest_item_id: deliveryId,
    transfer_id: roomId,
  };
  let resolveTransfer: ((value: typeof receipt) => void) | undefined;
  const transferPending = new Promise<typeof receipt>((resolve) => {
    resolveTransfer = resolve;
  });
  const transfer = jest.fn().mockReturnValue(transferPending);
  loadDetailMock.mockResolvedValue(stock);
  const enabledBootstrap = {
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, internal_transfer: true },
  };
  await renderDetail(stockId, {
    bootstrap: enabledBootstrap,
    onTransfer: transfer,
  });
  await screen.findByText('Hand soap');

  await fireEvent.press(screen.getByRole('button', { name: 'Move all 7 Hand soap to Supply' }));
  expect(
    screen.getByRole('header', { name: 'Move 7 Hand soap from Receiving to Supply?' }),
  ).toBeTruthy();
  const confirm = screen.getByRole('button', { name: 'Move 7' });
  const pressConfirm = eventHandler(confirm, 'onPress');
  await act(() => {
    void pressConfirm();
    void pressConfirm();
  });

  expect(transfer).toHaveBeenCalledTimes(1);
  expect(transfer).toHaveBeenCalledWith(
    { fromItemId: stockId, quantity: 7, toRoomId: deliveryId },
    expect.any(String),
  );
  expect(screen.getByText('7 in Receiving')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Moving 7' })).toHaveProp('accessibilityState', {
    busy: true,
    disabled: true,
  });

  await act(async () => {
    resolveTransfer?.(receipt);
    await transferPending;
  });

  expect(await screen.findByText('Stock moved')).toBeTruthy();
  expect(screen.getByRole('alert')).toHaveProp('accessibilityLiveRegion', 'assertive');
  expect(loadDetailMock).toHaveBeenCalledTimes(2);
});

it('closes and rejects a pending placement when internal transfers are revoked', async () => {
  const transfer = jest.fn();
  loadDetailMock.mockResolvedValue(stock);
  const enabledBootstrap = {
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, internal_transfer: true },
  };
  const rendered = await renderDetail(stockId, {
    bootstrap: enabledBootstrap,
    onTransfer: transfer,
  });
  await screen.findByText('Hand soap');

  await fireEvent.press(screen.getByRole('button', { name: 'Move all 7 Hand soap to Supply' }));
  const staleConfirm = eventHandler(screen.getByRole('button', { name: 'Move 7' }), 'onPress');

  await rendered.view.rerender(
    <ReceivingDetailScreen
      bootstrap={bootstrap}
      mutationsEnabled
      onBack={jest.fn()}
      onTransfer={transfer}
      receivingId={stockId}
    />,
  );

  expect(
    screen.queryByRole('header', { name: 'Move 7 Hand soap from Receiving to Supply?' }),
  ).toBeNull();
  expect(screen.queryByRole('button', { name: 'Move all 7 Hand soap to Supply' })).toBeNull();
  await act(() => staleConfirm());
  expect(transfer).not.toHaveBeenCalled();
});

it('fails closed for invalid, missing, and offline detail states', async () => {
  const invalid = await renderDetail('not-a-uuid');
  expect(screen.getByText('Invalid Receiving link')).toBeTruthy();
  expect(loadDetailMock).not.toHaveBeenCalled();
  await invalid.view.unmount();

  loadDetailMock.mockRejectedValueOnce({
    kind: 'not_found',
    status: 404,
    message: 'Receiving item not found',
  });
  const missing = await renderDetail(stockId);
  expect(await screen.findByText('Receiving item not found')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  await missing.view.unmount();

  loadDetailMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(stock);
  await renderDetail(stockId);
  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Hand soap')).toBeTruthy();
});

it('keeps cached Receiving facts readable but hides placement mutations when the session is offline', async () => {
  loadDetailMock.mockResolvedValue(stock);
  const transfer = jest.fn();
  await renderDetail(stockId, {
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, internal_transfer: true },
    },
    mutationsEnabled: false,
    onTransfer: transfer,
  });

  expect(await screen.findByText('Connect to continue')).toBeTruthy();
  expect(screen.getByText('Hand soap')).toBeTruthy();
  expect(screen.getByText('Supply')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Move all 7 Hand soap to Supply' })).toBeNull();
  expect(transfer).not.toHaveBeenCalled();
});

it('turns retained Receiving detail read-only after its query reports an offline failure', async () => {
  loadDetailMock
    .mockResolvedValueOnce(stock)
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' });
  const rendered = await renderDetail(stockId, {
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, internal_transfer: true },
    },
  });
  expect(
    await screen.findByRole('button', { name: 'Move all 7 Hand soap to Supply' }),
  ).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Move all 7 Hand soap to Supply' }));
  expect(
    screen.getByRole('header', { name: 'Move 7 Hand soap from Receiving to Supply?' }),
  ).toBeTruthy();

  await act(async () => {
    await rendered.queryClient.refetchQueries();
  });

  expect(await screen.findByText('Connect to continue')).toBeTruthy();
  expect(screen.getByText('Hand soap')).toBeTruthy();
  expect(
    screen.queryByRole('header', { name: 'Move 7 Hand soap from Receiving to Supply?' }),
  ).toBeNull();
  expect(screen.queryByRole('button', { name: 'Move all 7 Hand soap to Supply' })).toBeNull();
});

async function renderDetail(
  receivingId: string,
  {
    bootstrap: selectedBootstrap = bootstrap,
    mutationsEnabled = true,
    onCheckIn = jest.fn(),
    onTransfer = jest.fn(),
  }: Readonly<{
    bootstrap?: ComponentProps<typeof ReceivingDetailScreen>['bootstrap'];
    mutationsEnabled?: boolean;
    onCheckIn?: ComponentProps<typeof ReceivingDetailScreen>['onCheckIn'];
    onTransfer?: ComponentProps<typeof ReceivingDetailScreen>['onTransfer'];
  }> = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(
    <ReceivingDetailScreen
      bootstrap={selectedBootstrap}
      mutationsEnabled={mutationsEnabled}
      onBack={jest.fn()}
      onCheckIn={onCheckIn}
      onTransfer={onTransfer}
      receivingId={receivingId}
    />,
    { wrapper: Wrapper },
  );
  return { queryClient, view };
}
