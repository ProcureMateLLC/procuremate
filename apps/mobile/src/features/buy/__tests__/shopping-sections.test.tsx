import { MOBILE_API_VERSION, type MobileShopping } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadShopping } from '../../../lib/api/shopping';
import type { ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { ShoppingSections } from '../shopping-sections';

jest.mock('../../../lib/api/shopping', () => ({ loadShopping: jest.fn() }));

const loadShoppingMock = jest.mocked(loadShopping);
const queryClients = new Set<QueryClient>();

const ids = {
  gloves: '11111111-1111-4111-8111-111111111111',
  soap: '22222222-2222-4222-8222-222222222222',
  wipes: '33333333-3333-4333-8333-333333333333',
  masks: '44444444-4444-4444-8444-444444444444',
  towels: '55555555-5555-4555-8555-555555555555',
  tissue: '66666666-6666-4666-8666-666666666666',
} as const;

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

function buyAgainLine(inventoryItemId: string, productName: string, unitPrice: number) {
  return {
    inventoryItemId,
    productName,
    vendorName: 'Supply Co',
    reason: 'Ordered 3 times · last in August',
    unitPrice,
  };
}

const shopping: MobileShopping = {
  buyAgain: [
    buyAgainLine(ids.gloves, 'Nitrile gloves', 12),
    buyAgainLine(ids.soap, 'Hand soap', 3.5),
    buyAgainLine(ids.wipes, 'Surface wipes', 6),
    buyAgainLine(ids.masks, 'Face masks', 0.4),
    buyAgainLine(ids.towels, 'Paper towels', 2.25),
    buyAgainLine(ids.tissue, 'Tissues', 1.1),
  ],
  deals: [
    {
      title: 'Good prices on supplies you use',
      blurb: 'Below what you usually pay.',
      items: [
        {
          inventoryItemId: ids.soap,
          productName: 'Hand soap',
          reason: 'You usually pay $4, lowest since March',
          currentPrice: 3.2,
          priceDateLabel: 'Price from 3 days ago',
        },
        {
          inventoryItemId: ids.wipes,
          productName: 'Surface wipes',
          reason: 'Cheaper at another store you use',
          currentPrice: null,
          priceDateLabel: null,
        },
      ],
    },
  ],
};

beforeEach(() => {
  loadShoppingMock.mockReset();
});

afterEach(async () => {
  await cleanup();
  for (const queryClient of queryClients) queryClient.clear();
  queryClients.clear();
});

it('shows the four most recent purchases first and every one on request', async () => {
  loadShoppingMock.mockResolvedValue(shopping);
  const onItemPress = jest.fn();
  await renderSections(onItemPress);

  expect(await screen.findByRole('header', { name: 'Buy again' })).toBeTruthy();
  expect(
    screen.getByRole('button', {
      name: 'Nitrile gloves. Ordered 3 times · last in August · $12.00 each last time from Supply Co',
    }),
  ).toBeTruthy();
  expect(screen.getByText('Face masks')).toBeTruthy();
  expect(screen.queryByText('Paper towels')).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: 'Show all (6)' }));
  expect(screen.getByText('Paper towels')).toBeTruthy();
  expect(screen.getByText('Tissues')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Show all (6)' })).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: /^Tissues\./ }));
  expect(onItemPress).toHaveBeenCalledWith(ids.tissue);
  expect(loadShoppingMock).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
});

it('shows each deal with its reason, price and the date that price is from', async () => {
  loadShoppingMock.mockResolvedValue(shopping);
  const onItemPress = jest.fn();
  await renderSections(onItemPress);

  expect(
    await screen.findByRole('header', { name: 'Good prices on supplies you use' }),
  ).toBeTruthy();
  expect(screen.getByText('Below what you usually pay.')).toBeTruthy();
  const soapDeal = screen.getByRole('button', {
    name: 'Hand soap. You usually pay $4, lowest since March · $3.20 each · Price from 3 days ago',
  });
  // A deal without a price or a date claims neither.
  expect(
    screen.getByRole('button', { name: 'Surface wipes. Cheaper at another store you use' }),
  ).toBeTruthy();

  await fireEvent.press(soapDeal);
  expect(onItemPress).toHaveBeenCalledWith(ids.soap);
});

it('keeps a short list short and shows nothing when there is nothing to suggest', async () => {
  loadShoppingMock.mockResolvedValueOnce({ buyAgain: shopping.buyAgain.slice(0, 4), deals: [] });
  const first = await renderSections();
  expect(await screen.findByText('Face masks')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /Show all/ })).toBeNull();
  expect(screen.queryByRole('header', { name: 'Good prices on supplies you use' })).toBeNull();
  await first.view.unmount();

  loadShoppingMock.mockResolvedValueOnce({ buyAgain: [], deals: [] });
  const empty = await renderSections();
  await settled(empty.queryClient);
  expect(screen.queryByRole('header', { name: 'Buy again' })).toBeNull();
  expect(screen.queryByText("Buy again and deals couldn't load")).toBeNull();
});

it('says Buy again and deals could not load and retries on request', async () => {
  loadShoppingMock
    .mockRejectedValueOnce({ kind: 'server', status: 500, message: 'Internal error' })
    .mockResolvedValueOnce(shopping);
  await renderSections();

  expect(await screen.findByText("Buy again and deals couldn't load")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByRole('header', { name: 'Buy again' })).toBeTruthy();
  expect(loadShoppingMock).toHaveBeenCalledTimes(2);
});

it('stays out of the way when Restock is not switched on for the workspace', async () => {
  loadShoppingMock.mockRejectedValueOnce({
    kind: 'forbidden',
    status: 403,
    message: 'Restock is coming soon.',
    code: 'restock_unavailable',
  });
  const { queryClient } = await renderSections();

  await settled(queryClient);
  expect(screen.queryByText("Buy again and deals couldn't load")).toBeNull();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

async function renderSections(onItemPress: (itemId: string) => void = jest.fn()) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(<ShoppingSections bootstrap={bootstrap} onItemPress={onItemPress} />, {
    wrapper: Wrapper,
  });
  return { queryClient, view };
}

async function settled(queryClient: QueryClient) {
  await waitFor(() => {
    const queries = queryClient.getQueryCache().getAll();
    expect(queries.length).toBeGreaterThan(0);
    expect(queries.every((query) => query.state.status !== 'pending')).toBe(true);
  });
}
