import { MOBILE_API_VERSION, type MobileRetailerOrders } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadRetailerOrders } from '../../../lib/api/ordering';
import type { ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { RetailerOrders } from '../retailer-orders';

jest.mock('../../../lib/api/ordering', () => ({ loadRetailerOrders: jest.fn() }));

const loadMock = jest.mocked(loadRetailerOrders);
const queryClients = new Set<QueryClient>();

const bootstrap: ReadyMobileBootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'nursing_home' },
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
  serverTime: '2026-09-23T12:00:00.000Z',
};

const orders: MobileRetailerOrders = {
  orders: [
    {
      id: '11111111-1111-4111-8111-111111111111',
      storeLabel: 'Amazon',
      state: 'awaiting_confirmation',
      requestedAt: '2026-09-23T12:00:00.000Z',
      maxPriceCents: 5880,
      lines: [
        { productName: 'Toilet paper', packs: 2, packSize: 24 },
        { productName: 'Hand soap', packs: 1, packSize: 6 },
      ],
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      storeLabel: 'Walmart',
      state: 'not_confirmed',
      requestedAt: '2026-09-20T12:00:00.000Z',
      maxPriceCents: 1260,
      lines: [
        { productName: 'Nitrile gloves', packs: 1, packSize: 1 },
        { productName: 'Bleach wipes', packs: 3, packSize: 1 },
      ],
    },
  ],
};

beforeEach(() => {
  loadMock.mockReset();
});

afterEach(async () => {
  await cleanup();
  for (const queryClient of queryClients) queryClient.clear();
  queryClients.clear();
});

it('keeps an order the store has not confirmed visible, honestly', async () => {
  loadMock.mockResolvedValue(orders);
  await renderOrders();

  expect(await screen.findByRole('header', { name: 'In progress' })).toBeTruthy();
  expect(screen.getByText('Awaiting confirmation')).toBeTruthy();
  expect(
    screen.getByText('Toilet paper, 2 packs of 24 · Hand soap, 1 pack of 6 · requested Sep 23'),
  ).toBeTruthy();
  expect(screen.getByText('Amazon · maximum approved $58.80')).toBeTruthy();
  expect(screen.getByText('No delivery date confirmed yet')).toBeTruthy();

  expect(screen.getByText('Not confirmed')).toBeTruthy();
  // Sold singly: units, as checkout listed them, never packs.
  expect(
    screen.getByText('Nitrile gloves, 1 unit · Bleach wipes, 3 units · requested Sep 20'),
  ).toBeTruthy();
  expect(
    screen.getByText(
      "Walmart didn't confirm this order. Check with Walmart before ordering again.",
    ),
  ).toBeTruthy();
  expect(loadMock).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
});

it('adds nothing to Orders when every store order is confirmed', async () => {
  loadMock.mockResolvedValue({ orders: [] });
  const { queryClient } = await renderOrders();

  await settled(queryClient);
  expect(screen.queryByRole('header', { name: 'In progress' })).toBeNull();
});

it('never hides a possible order behind a failed read', async () => {
  loadMock
    .mockRejectedValueOnce({ kind: 'timeout', message: 'The request took too long.' })
    .mockResolvedValueOnce(orders);
  await renderOrders();

  expect(await screen.findByText("Orders in progress couldn't load")).toBeTruthy();
  expect(screen.getByText('Check again before ordering anything a second time.')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Awaiting confirmation')).toBeTruthy();
});

it('stays out of the way when Restock is not switched on for the workspace', async () => {
  loadMock.mockRejectedValueOnce({
    kind: 'forbidden',
    status: 403,
    message: 'Restock is coming soon.',
    code: 'restock_unavailable',
  });
  const { queryClient } = await renderOrders();

  await settled(queryClient);
  expect(screen.queryByText("Orders in progress couldn't load")).toBeNull();
});

async function renderOrders() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(<RetailerOrders bootstrap={bootstrap} />, { wrapper: Wrapper });
  return { queryClient, view };
}

async function settled(queryClient: QueryClient) {
  await waitFor(() => {
    const queries = queryClient.getQueryCache().getAll();
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.every((query) => query.state.status !== 'pending')).toBe(true);
  });
}
