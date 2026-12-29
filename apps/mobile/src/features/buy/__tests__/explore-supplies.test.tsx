import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import { StyleSheet } from 'react-native';
import { loadInventory } from '../../../lib/api/inventory';
import type { ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { inventoryPage, moveInventoryItem } from '../../../test/tracking-fixtures';
import { ExploreSupplies } from '../explore-supplies';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

jest.mock('../../../lib/api/inventory', () => ({ loadInventory: jest.fn() }));
jest.mock('../../../components/ui/product-image', () => ({ ProductImage: () => null }));
jest.mock('../shopping-sections', () => {
  const { Text } = jest.requireActual('react-native');
  return { ShoppingSections: () => <Text>Buy again and deals</Text> };
});
jest.mock('../store-search', () => {
  const { Text } = jest.requireActual('react-native');
  return {
    StoreSearch: ({ query }: { query: string }) => <Text>{`Other stores for ${query}`}</Text>,
  };
});
const bootstrap: ReadyMobileBootstrap = {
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
};

const queryClients = new Set<QueryClient>();

afterEach(async () => {
  await cleanup();
  for (const queryClient of queryClients) queryClient.clear();
  queryClients.clear();
});

it('keeps two cards inside narrow phone content widths and opens the real item', async () => {
  jest.mocked(loadInventory).mockResolvedValue({
    ...inventoryPage,
    items: [moveInventoryItem, { ...moveInventoryItem, id: 'item-2', displayName: 'Soap' }],
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onItemPress = jest.fn();
  const view = await render(
    <QueryClientProvider client={queryClient}>
      <ExploreSupplies
        bootstrap={bootstrap}
        search=""
        actions={{ buys: [], moves: [], orders: [] }}
        onItemPress={onItemPress}
      />
    </QueryClientProvider>,
  );
  const item = await screen.findByRole('button', { name: /Gloves, Move/ });
  await fireEvent(screen.getByTestId('explore-product-grid'), 'layout', {
    nativeEvent: { layout: { width: 280, height: 0, x: 0, y: 0 } },
  });
  expect(StyleSheet.flatten(item.props.style).width * 2 + 12).toBe(280);
  await fireEvent.press(item);
  expect(onItemPress).toHaveBeenCalledWith(moveInventoryItem.id);
  expect(screen.queryByText(/\$/)).toBeNull();
  await view.unmount();
  queryClient.clear();
});

it('suggests Buy again and deals before anything is searched', async () => {
  jest.mocked(loadInventory).mockResolvedValue(inventoryPage);
  await renderExplore({ search: '' });

  expect(await screen.findByText('Buy again and deals')).toBeTruthy();
  expect(screen.queryByText(/Other stores for/)).toBeNull();
});

it('offers other stores for a search of three characters or more', async () => {
  jest.mocked(loadInventory).mockResolvedValue(inventoryPage);
  const short = await renderExplore({ search: 'gl ' });
  await screen.findByText('Supplies for Harbor Housing');
  expect(screen.queryByText(/Other stores for/)).toBeNull();
  expect(screen.queryByText('Buy again and deals')).toBeNull();
  await short.unmount();

  await renderExplore({ search: '  gloves ' });
  expect(await screen.findByText('Other stores for gloves')).toBeTruthy();
  expect(screen.queryByText('Buy again and deals')).toBeNull();
});

it('keeps paid store searches away from staff', async () => {
  jest.mocked(loadInventory).mockResolvedValue(inventoryPage);
  await renderExplore({ search: 'gloves', role: 'staff' });

  await screen.findByText('Supplies for Harbor Housing');
  expect(screen.queryByText(/Other stores for/)).toBeNull();
});

async function renderExplore({
  role = 'manager',
  search,
}: Readonly<{ role?: ReadyMobileBootstrap['role']; search: string }>) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClients.add(queryClient);
  return await render(
    <QueryClientProvider client={queryClient}>
      <ExploreSupplies
        bootstrap={{ ...bootstrap, role }}
        search={search}
        actions={{ buys: [], moves: [], orders: [] }}
        onItemPress={jest.fn()}
      />
    </QueryClientProvider>,
  );
}
