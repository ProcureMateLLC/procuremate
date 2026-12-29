import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileReceivingPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadReceiving } from '../../../lib/api/receiving';
import { mobileProductQueryKey } from '../../../lib/query/query-key';
import { ReceivingScreen } from '../receiving-screen';

jest.mock('../../../lib/api/receiving', () => ({
  loadReceiving: jest.fn(),
  loadReceivingDetail: jest.fn(),
}));

jest.mock('../delivery-exceptions-list', () => ({ DeliveryExceptionsList: () => null }));

const loadReceivingMock = jest.mocked(loadReceiving);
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
const page: MobileReceivingPage = {
  deliveries: [
    {
      id: deliveryId,
      inventoryItemId: stockId,
      productName: 'Nitrile gloves',
      expectedQuantity: 12,
      category: 'PPE',
    },
  ],
  receivingStock: [
    {
      id: stockId,
      productName: 'Hand soap',
      quantityOnHand: 7,
      category: null,
      canPlace: false,
    },
  ],
  destinations: [{ id: roomId, roomName: 'Supply', buildingName: 'Harbor' }],
  receivingRoom: { id: roomId, name: 'Receiving' },
};
const clients = new Set<QueryClient>();

beforeEach(() => loadReceivingMock.mockReset());
afterEach(() => {
  for (const client of clients) client.clear();
  clients.clear();
});

it('shows only source-backed delivery and Receiving-room facts and opens exact records', async () => {
  const onDeliveryPress = jest.fn();
  const onStockPress = jest.fn();
  loadReceivingMock.mockResolvedValue(page);
  await renderReceiving({ onDeliveryPress, onStockPress });

  expect(await screen.findByText('1 awaiting check-in · 1 in Receiving')).toBeTruthy();
  expect(screen.getByText('Nitrile gloves')).toBeTruthy();
  expect(screen.getByText('12 expected')).toBeTruthy();
  expect(screen.getByText('Hand soap')).toBeTruthy();
  expect(screen.getByText('7 in Receiving')).toBeTruthy();
  expect(screen.getByText('Needs match')).toBeTruthy();
  expect(screen.queryByText(/purchase order|vendor|arrival|pallet/i)).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: /Nitrile gloves/ }));
  await fireEvent.press(screen.getByRole('button', { name: /Hand soap/ }));
  expect(onDeliveryPress).toHaveBeenCalledWith(deliveryId);
  expect(onStockPress).toHaveBeenCalledWith(stockId);
});

it('renders healthy empty, missing Receiving room, offline retry, and retained stale states', async () => {
  loadReceivingMock.mockResolvedValueOnce({ ...page, deliveries: [], receivingStock: [] });
  const empty = await renderReceiving();
  expect(await screen.findByText('No deliveries waiting')).toBeTruthy();
  expect(screen.getByText('Everything is put away')).toBeTruthy();
  await empty.view.unmount();

  loadReceivingMock.mockResolvedValueOnce({
    ...page,
    deliveries: [],
    receivingRoom: null,
    receivingStock: [],
  });
  const missing = await renderReceiving();
  expect(await screen.findByText('Receiving room unavailable')).toBeTruthy();
  await missing.view.unmount();

  loadReceivingMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(page);
  const recovered = await renderReceiving();
  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Nitrile gloves')).toBeTruthy();
  await recovered.view.unmount();

  loadReceivingMock
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Receiving unavailable' });
  const stale = await renderReceiving();
  expect(await screen.findByText('Nitrile gloves')).toBeTruthy();
  await act(async () => {
    await stale.queryClient.refetchQueries({
      queryKey: mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'receiving'),
    });
  });
  expect(await screen.findByText('Receiving may be out of date')).toBeTruthy();
  expect(screen.getByText('Nitrile gloves')).toBeTruthy();
});

async function renderReceiving({ onDeliveryPress = jest.fn(), onStockPress = jest.fn() } = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(
    <ReceivingScreen
      bootstrap={bootstrap}
      onBack={jest.fn()}
      onDeliveryPress={onDeliveryPress}
      onStockPress={onStockPress}
    />,
    { wrapper: Wrapper },
  );
  return { queryClient, view };
}
