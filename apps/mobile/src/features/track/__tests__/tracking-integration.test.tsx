import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileInventoryPage,
  type MobileLocationsResponse,
  type MobileReportsPage,
  type MobileTimelinePage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren, ReactElement } from 'react';

import { InventoryScreen } from '../../inventory/inventory-screen';
import { RoomDetailScreen } from '../../locations/room-detail-screen';
import { RoomsScreen } from '../../locations/rooms-screen';
import { ReportsScreen } from '../../reports/reports-screen';
import { ReportDetailScreen } from '../../reports/report-detail-screen';
import { TimelineScreen } from '../../timeline/timeline-screen';
import { loadInventory } from '../../../lib/api/inventory';
import { loadLocations } from '../../../lib/api/locations';
import { loadReports } from '../../../lib/api/reports';
import { loadTimeline } from '../../../lib/api/timeline';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import {
  emptyRoom,
  ids,
  inventoryPage,
  locationsResponse,
  moveInventoryItem,
  stockedRoom,
} from '../../../test/tracking-fixtures';
import { flushVirtualizedListBatches } from '../../../test/virtualized-list-act';

jest.mock('../../../lib/api/inventory', () => ({
  ...jest.requireActual('../../../lib/api/inventory'),
  loadInventory: jest.fn(),
}));
jest.mock('../../../lib/api/locations', () => ({ loadLocations: jest.fn() }));
jest.mock('../../../lib/api/timeline', () => ({
  ...jest.requireActual('../../../lib/api/timeline'),
  loadTimeline: jest.fn(),
}));
jest.mock('../../../lib/api/reports', () => ({
  ...jest.requireActual('../../../lib/api/reports'),
  loadReports: jest.fn(),
}));

const loadInventoryMock = jest.mocked(loadInventory);
const loadLocationsMock = jest.mocked(loadLocations);
const loadTimelineMock = jest.mocked(loadTimeline);
const loadReportsMock = jest.mocked(loadReports);
const queryClients = new Set<QueryClient>();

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
  jest.clearAllMocks();
  loadLocationsMock.mockResolvedValue(locationsResponse);
});

afterEach(async () => {
  await Promise.all([...queryClients].map((queryClient) => queryClient.cancelQueries()));
  await cleanup();
  for (const queryClient of queryClients) queryClient.clear();
  queryClients.clear();
});

it.each(['needs_review', 'conflict'] as const)(
  'threads the %s review filter through the scoped Inventory read',
  async (review) => {
    loadInventoryMock.mockResolvedValue(inventoryPage);

    await renderScreen(
      <InventoryScreen
        bootstrap={bootstrap}
        filters={{ review }}
        locations={locationsResponse}
        onFiltersChange={jest.fn()}
        onItemPress={jest.fn()}
      />,
    );

    expect(await screen.findByText('Gloves')).toBeVisible();
    expect(loadInventoryMock).toHaveBeenCalledWith(
      { cursor: undefined, review },
      { signal: expect.any(AbortSignal) },
    );
  },
);

it('paginates Inventory exactly once and keeps the recommendation read-only', async () => {
  const nextItem = {
    ...moveInventoryItem,
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    displayName: 'Masks',
    pendingReviewCount: 0,
  };
  const firstPage: MobileInventoryPage = { ...inventoryPage, nextCursor: 'next-page', total: 2 };
  const nextPage: MobileInventoryPage = { items: [nextItem], nextCursor: null, total: 2 };
  loadInventoryMock.mockResolvedValueOnce(firstPage).mockResolvedValueOnce(nextPage);

  await renderScreen(
    <InventoryScreen
      bootstrap={bootstrap}
      filters={{}}
      locations={locationsResponse}
      onFiltersChange={jest.fn()}
      onItemPress={jest.fn()}
    />,
  );
  await screen.findByText('Gloves');
  await fireEvent.press(screen.getByRole('button', { name: 'Load more' }));

  expect(await screen.findByText('Masks')).toBeVisible();
  expect(loadInventoryMock).toHaveBeenLastCalledWith(
    { cursor: 'next-page' },
    { signal: expect.any(AbortSignal) },
  );
  expect(loadInventoryMock).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('button', { name: /buy now|move now/i })).toBeNull();
});

it('distinguishes reserved, empty, healthy, and stocked room states', async () => {
  const unassigned = {
    ...emptyRoom,
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    name: 'Unassigned',
    reservedKind: 'unassigned' as const,
    canCapture: false,
  };
  const roomLocations: MobileLocationsResponse = {
    buildings: [
      {
        ...locationsResponse.buildings[0]!,
        rooms: [unassigned, emptyRoom, stockedRoom],
      },
    ],
  };
  loadLocationsMock.mockResolvedValue(roomLocations);
  loadInventoryMock.mockResolvedValue({
    ...inventoryPage,
    items: [
      {
        ...moveInventoryItem,
        quantityOnHand: 8,
        status: 'plenty',
        verdict: 'ok',
        pendingReviewCount: 0,
        room: { id: stockedRoom.id, name: stockedRoom.name },
      },
    ],
  });

  const rooms = await renderScreen(
    <RoomsScreen bootstrap={bootstrap} onCountRooms={jest.fn()} onRoomPress={jest.fn()} />,
  );
  expect(await screen.findByRole('button', { name: /Unassigned, Unassigned room/i })).toBeVisible();
  expect(screen.getByRole('button', { name: /Empty Closet, No inventory yet/i })).toBeVisible();
  expect(
    screen.getByRole('button', { name: /Stocked Closet, No items need attention/i }),
  ).toBeVisible();
  await rooms.unmount();

  await renderScreen(
    <RoomDetailScreen bootstrap={bootstrap} onBack={jest.fn()} roomId={stockedRoom.id} />,
  );
  expect(await screen.findByText('Stocked Closet')).toBeVisible();
  expect(screen.getByText('No items need attention')).toBeVisible();
  expect(screen.getByText('1 tracked item')).toBeVisible();
  expect(screen.getByLabelText(/Gloves, 8 box on hand · target level 8 box, Good/i)).toBeVisible();
});

it('integrates Timeline truncation and filters without hiding the current bounded result', async () => {
  const page: MobileTimelinePage = {
    events: [
      {
        id: ids.inference,
        when: '2026-07-31T12:00:00.000Z',
        event: 'consumed',
        source: 'camera',
        item: 'Gloves',
        quantity: 2,
        delta: -2,
        room: 'Supply',
        fromRoom: null,
        toRoom: null,
        who: null,
        count: 1,
      },
    ],
    matchedRoom: null,
    matchedPerson: null,
    availableRooms: ['Supply'],
    availablePeople: [],
    truncated: true,
  };
  loadTimelineMock.mockResolvedValue(page);

  await renderScreen(<TimelineScreen bootstrap={bootstrap} onBack={jest.fn()} />);
  expect(await screen.findByText('Showing the most recent activity')).toBeVisible();
  expect(screen.getByText('Gloves')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Period, 7 days' })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Period, 7 days' }));
  expect(loadTimelineMock).toHaveBeenLastCalledWith(
    { days: 7, direction: 'all', source: 'all' },
    { signal: expect.any(AbortSignal) },
  );
});

it('renders report empty and all-zero data safely with no export or action dead ends', async () => {
  const emptyReports: MobileReportsPage = {
    summary: 'No reporting activity yet.',
    cards: [],
    truncated: false,
  };
  loadReportsMock.mockResolvedValueOnce(emptyReports);
  const empty = await renderScreen(
    <ReportsScreen bootstrap={bootstrap} onBack={jest.fn()} onReportPress={jest.fn()} />,
  );
  expect(await screen.findByText('No reports yet')).toBeVisible();
  await empty.unmount();

  loadReportsMock.mockResolvedValueOnce({
    summary: 'Spend is unchanged.',
    cards: [
      {
        key: 'spend',
        title: 'Spend',
        metric: '$0',
        unit: null,
        series: [0, 0, 0],
        seriesKind: 'area',
        trend: 'flat',
        deltaLabel: null,
        deltaTone: 'neutral',
        takeaway: 'No spend was recorded.',
        accent: 'violet',
      },
    ],
    truncated: false,
  });
  await renderScreen(
    <ReportDetailScreen bootstrap={bootstrap} onBack={jest.fn()} reportKey="spend" />,
  );
  await fireEvent.press(await screen.findByRole('tab', { name: 'Changes' }));
  expect(await screen.findByLabelText('Spend data point 1: 0')).toBeVisible();
  expect(screen.getByLabelText('Spend data point 2: 0')).toBeVisible();
  expect(screen.getByLabelText('Spend data point 3: 0')).toBeVisible();
  expect(screen.queryByRole('button', { name: /export|buy now|move now/i })).toBeNull();
});

async function renderScreen(element: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const rendered = await render(element, { wrapper: Wrapper });
  await flushQueryNotificationActs();
  await flushVirtualizedListBatches();
  return rendered;
}
