import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileInventoryItem,
  type MobileInventoryPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import { useState, type PropsWithChildren } from 'react';
import * as ReactNative from 'react-native';
import { StyleSheet } from 'react-native';

import { loadInventory, type MobileInventoryQuery } from '../../../lib/api/inventory';
import {
  ids,
  inventoryPage,
  locationsResponse,
  moveInventoryItem,
} from '../../../test/tracking-fixtures';
import { getPalette } from '../../../theme/tokens';
import { AppThemeProvider } from '../../../theme/use-app-theme';
import { InventoryScreen } from '../inventory-screen';

jest.mock('../../../lib/api/inventory', () => ({
  loadInventory: jest.fn(),
  loadItemDetail: jest.fn(),
}));

const loadInventoryMock = jest.mocked(loadInventory);
const testQueryClients = new Set<QueryClient>();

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
  serverTime: '2026-07-31T12:00:00.000Z',
} as const satisfies MobileBootstrap;

beforeEach(() => {
  loadInventoryMock.mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('keeps an incoming stock-status filter visible and lets the user clear it', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  const onFiltersChange = jest.fn();
  await renderInventory({ filters: { status: 'running_low' }, onFiltersChange });
  expect(await screen.findByRole('button', { name: 'Status, Critical' })).toBeSelected();
  await fireEvent.press(screen.getByRole('button', { name: 'Status, All statuses' }));
  expect(onFiltersChange).toHaveBeenCalledWith({});
});

it('renders server status and verdict badges without a fake Buy or Move action', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  const onFiltersChange = jest.fn();
  const onItemPress = jest.fn();

  await renderInventory({ filters: { verdict: 'move' }, onFiltersChange, onItemPress });

  const row = await screen.findByRole('button', { name: /Gloves.*Move/i });
  expect(within(row).queryByText('Critical')).toBeNull();
  expect(within(row).getByText('Move')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Building, Main Building' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Room, Supply' })).toBeEnabled();
  await fireEvent.press(screen.getByRole('button', { name: 'Review, Needs review' }));
  expect(onFiltersChange).toHaveBeenCalledWith({ verdict: 'move', review: 'needs_review' });
  expect(screen.queryByRole('button', { name: /buy now|move now/i })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: /Gloves.*Move/i }));
  expect(onItemPress).toHaveBeenCalledWith(ids.item);
  expect(loadInventoryMock).toHaveBeenCalledWith(
    expect.objectContaining({ cursor: undefined, verdict: 'move' }),
    { signal: expect.any(AbortSignal) },
  );
});

it('keeps multiword search editable while the next result is loading', async () => {
  loadInventoryMock
    .mockResolvedValueOnce(inventoryPage)
    .mockImplementation(() => new Promise<MobileInventoryPage>(() => undefined));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(client);
  function SearchHarness() {
    const [filters, setFilters] = useState<MobileInventoryQuery>({});
    return (
      <InventoryScreen
        bootstrap={bootstrap}
        filters={filters}
        locations={locationsResponse}
        onFiltersChange={setFilters}
        onItemPress={jest.fn()}
      />
    );
  }
  await render(
    <QueryClientProvider client={client}>
      <SearchHarness />
    </QueryClientProvider>,
  );
  await screen.findByText('Gloves');
  await fireEvent.changeText(screen.getByLabelText('Search inventory'), 'hand ');
  expect(screen.getByLabelText('Search inventory')).toHaveProp('value', 'hand ');
  expect(await screen.findByLabelText('Loading inventory')).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText('Search inventory'), 'hand sanitizer');
  expect(screen.getByLabelText('Search inventory')).toHaveProp('value', 'hand sanitizer');
});

it('shows a loading state before inventory arrives', async () => {
  loadInventoryMock.mockReturnValue(new Promise<MobileInventoryPage>(() => undefined));

  await renderInventory();

  expect(screen.getByLabelText('Loading inventory')).toBeTruthy();
});

it('shows a typed offline state with one retry action', async () => {
  loadInventoryMock.mockRejectedValue({ kind: 'offline', message: 'You appear to be offline' });

  await renderInventory();

  expect(await screen.findByText("You're offline")).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

it('shows a generic error, then retries the same controlled filters', async () => {
  loadInventoryMock
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Inventory is unavailable' })
    .mockResolvedValueOnce(inventoryPage);

  await renderInventory({ filters: { q: 'gloves' } });

  expect(await screen.findByText('Inventory is unavailable')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByText('Gloves')).toBeTruthy();
  expect(loadInventoryMock).toHaveBeenLastCalledWith(expect.objectContaining({ q: 'gloves' }), {
    signal: expect.any(AbortSignal),
  });
});

it.each([
  [{}, 'No inventory items yet'],
  [{ q: 'gloves' }, 'No items match these filters'],
] as const)('distinguishes empty inventory from an empty filtered view', async (filters, title) => {
  loadInventoryMock.mockResolvedValue({ items: [], nextCursor: null, total: 0 });

  await renderInventory({ filters });

  expect(await screen.findByText(title)).toBeTruthy();
});

it('passes controlled query text upward without creating a second local filter state', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  const onFiltersChange = jest.fn();

  await renderInventory({ onFiltersChange });
  await screen.findByText('Gloves');
  await fireEvent.changeText(screen.getByLabelText('Search inventory'), 'gloves');

  expect(onFiltersChange).toHaveBeenCalledWith({ q: 'gloves' });
});

it('uses a dark-mode accessible foreground for a selected filter chip', async () => {
  const useColorScheme = jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark');
  const dark = getPalette('dark');
  loadInventoryMock.mockResolvedValue(inventoryPage);

  await renderInventory({ filters: { verdict: 'move' }, withThemeProvider: true });
  await screen.findByText('Gloves');

  const chip = screen.getByRole('button', { name: 'Recommendation, Move' });
  const chipStyle = StyleSheet.flatten(chip.props.style);
  const textStyle = StyleSheet.flatten(within(chip).getByText('Move').props.style);
  expect(useColorScheme).toHaveBeenCalled();
  expect(chip).toHaveProp('accessibilityState', { selected: true });
  expect(chipStyle.backgroundColor).toBe(dark.aquaSoft);
  expect(textStyle.color).toBe(dark.aqua);
  expect(contrastRatio(textStyle.color, chipStyle.backgroundColor)).toBeGreaterThanOrEqual(4.5);
});

it('renders every server-owned status and verdict without deriving new decisions', async () => {
  const variants: MobileInventoryItem[] = [
    moveInventoryItem,
    {
      ...moveInventoryItem,
      id: '11111111-1111-4111-8111-111111111112',
      status: 'getting_low',
      verdict: 'restock',
    },
    {
      ...moveInventoryItem,
      id: '11111111-1111-4111-8111-111111111113',
      status: 'plenty',
      verdict: 'ok',
    },
    {
      ...moveInventoryItem,
      id: '11111111-1111-4111-8111-111111111114',
      status: 'overstocked',
      verdict: 'ok',
    },
    {
      ...moveInventoryItem,
      id: '11111111-1111-4111-8111-111111111115',
      status: 'help_me',
      verdict: 'restock',
    },
  ];
  loadInventoryMock.mockResolvedValue({
    items: variants,
    nextCursor: null,
    total: variants.length,
  });

  await renderInventory();

  for (const label of ['Good', 'Overstocked', 'Needs help', 'Buy', 'Move']) {
    expect(await screen.findAllByText(label)).not.toHaveLength(0);
  }
  const healthyRow = screen.getByRole('button', { name: /Gloves, Good/ });
  expect(within(healthyRow).getByText('Good')).toBeTruthy();
  expect(within(healthyRow).queryByText('OK')).toBeNull();
});

it('serializes every review filter and clears it by omitting the query value', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  const onFiltersChange = jest.fn();

  await renderInventory({ filters: { review: 'needs_review' }, onFiltersChange });
  await screen.findByText('Gloves');
  await fireEvent.press(screen.getByRole('button', { name: 'Review, Open conflict' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Review, All review states' }));

  expect(onFiltersChange).toHaveBeenNthCalledWith(1, { review: 'conflict' });
  expect(onFiltersChange).toHaveBeenNthCalledWith(2, {});
});

it('presents pending reviews and open conflicts from server fields', async () => {
  loadInventoryMock.mockResolvedValue({
    ...inventoryPage,
    items: [{ ...moveInventoryItem, pendingReviewCount: 2, conflictOpenId: ids.inference }],
  });

  await renderInventory();

  expect(await screen.findByText('2 pending reviews')).toBeTruthy();
  expect(screen.getByText('Open conflict')).toBeTruthy();
});

it('clears only an incompatible room when a building is selected', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  const onFiltersChange = jest.fn();

  await renderInventory({
    filters: { room: '99999999-9999-4999-8999-999999999999' },
    onFiltersChange,
  });
  await screen.findByText('Gloves');
  await fireEvent.press(screen.getByRole('button', { name: 'Building, Main Building' }));

  expect(onFiltersChange).toHaveBeenCalledWith({ building: ids.building });
});

it('deduplicates a cursor item while still loading the next page', async () => {
  const secondItem = {
    ...moveInventoryItem,
    id: '11111111-1111-4111-8111-111111111116',
    displayName: 'Masks',
  };
  loadInventoryMock
    .mockResolvedValueOnce({ items: [moveInventoryItem], nextCursor: 'next-page', total: 2 })
    .mockResolvedValueOnce({ items: [moveInventoryItem, secondItem], nextCursor: null, total: 2 });

  await renderInventory();
  await screen.findByText('Gloves');
  await fireEvent.press(screen.getByRole('button', { name: 'Load more' }));

  expect(await screen.findByText('Masks')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: /Gloves.*Move/i })).toHaveLength(1);
  await waitFor(() => expect(loadInventoryMock).toHaveBeenCalledTimes(2));
});

it('keeps one pagination retry that fetches the failed next cursor', async () => {
  const secondItem = {
    ...moveInventoryItem,
    id: '11111111-1111-4111-8111-111111111117',
    displayName: 'Masks',
  };
  loadInventoryMock
    .mockResolvedValueOnce({ items: [moveInventoryItem], nextCursor: 'next-page', total: 2 })
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'More items are unavailable' })
    .mockResolvedValueOnce({ items: [secondItem], nextCursor: null, total: 2 });

  await renderInventory();
  await screen.findByText('Gloves');
  await fireEvent.press(screen.getByRole('button', { name: 'Load more' }));

  expect(await screen.findByText('Could not load more items')).toBeTruthy();
  expect(screen.queryByText('Inventory may be out of date')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByText('Masks')).toBeTruthy();
  expect(loadInventoryMock.mock.calls.map(([query]) => query.cursor)).toEqual([
    undefined,
    'next-page',
    'next-page',
  ]);
});

type RenderOptions = Readonly<{
  filters?: MobileInventoryQuery;
  onFiltersChange?: jest.Mock;
  onItemPress?: jest.Mock;
  withThemeProvider?: boolean;
}>;

async function renderInventory({
  filters = {},
  onFiltersChange = jest.fn(),
  onItemPress = jest.fn(),
  withThemeProvider = false,
}: RenderOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    const content = withThemeProvider ? (
      <AppThemeProvider
        preferences={{ colorMode: 'dark', reduceMotion: false, textSize: 'default' }}
      >
        {children}
      </AppThemeProvider>
    ) : (
      children
    );
    return <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>;
  }
  return render(
    <InventoryScreen
      bootstrap={bootstrap}
      filters={filters}
      locations={locationsResponse}
      onFiltersChange={onFiltersChange}
      onItemPress={onItemPress}
    />,
    { wrapper: Wrapper },
  );
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const channels = hex
      .slice(1)
      .match(/.{2}/g)
      ?.map((part) => Number.parseInt(part, 16) / 255);
    if (channels === undefined || channels.length !== 3) throw new Error(`Invalid color: ${hex}`);
    const normalizedChannels = channels.map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    );
    const [red, green, blue] = normalizedChannels;
    if (red === undefined || green === undefined || blue === undefined) {
      throw new Error(`Invalid color: ${hex}`);
    }
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  if (lighter === undefined || darker === undefined) {
    throw new Error('Expected two colors');
  }
  return (lighter + 0.05) / (darker + 0.05);
}
