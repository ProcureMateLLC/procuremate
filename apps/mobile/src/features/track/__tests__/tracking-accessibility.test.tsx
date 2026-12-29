import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileReportsPage,
  type MobileTimelinePage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { PropsWithChildren, ReactElement } from 'react';
import { StyleSheet } from 'react-native';

import { InventoryScreen } from '../../inventory/inventory-screen';
import { RoomsScreen } from '../../locations/rooms-screen';
import { ReportDetailScreen } from '../../reports/report-detail-screen';
import { ReportsScreen } from '../../reports/reports-screen';
import { TimelineScreen } from '../../timeline/timeline-screen';
import { loadInventory } from '../../../lib/api/inventory';
import { loadLocations } from '../../../lib/api/locations';
import { loadReports } from '../../../lib/api/reports';
import { loadTimeline } from '../../../lib/api/timeline';
import { ids, inventoryPage, locationsResponse } from '../../../test/tracking-fixtures';
import { TrackScreen } from '../track-screen';

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), setParams: jest.fn() }),
}));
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

const timelinePage: MobileTimelinePage = {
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
      who: 'Alex Stone',
      count: 1,
    },
  ],
  matchedRoom: null,
  matchedPerson: null,
  availableRooms: ['Supply'],
  availablePeople: ['Alex Stone'],
  truncated: false,
};

const reportsPage: MobileReportsPage = {
  summary: 'Usage is increasing slowly.',
  cards: [
    {
      key: 'usage',
      title: 'Usage',
      metric: '12',
      unit: 'boxes',
      series: [8, 10, 12],
      seriesKind: 'line',
      trend: 'up',
      deltaLabel: '▲ 2',
      deltaTone: 'aqua',
      takeaway: 'Plan for the next delivery.',
      accent: 'aqua',
    },
  ],
  truncated: false,
};

beforeEach(() => {
  jest.clearAllMocks();
  loadInventoryMock.mockResolvedValue(inventoryPage);
  loadLocationsMock.mockResolvedValue(locationsResponse);
  loadTimelineMock.mockResolvedValue(timelinePage);
  loadReportsMock.mockResolvedValue(reportsPage);
});

afterEach(async () => {
  await Promise.all([...queryClients].map((queryClient) => queryClient.cancelQueries()));
  await cleanup();
  for (const queryClient of queryClients) queryClient.clear();
  queryClients.clear();
});

it('exposes selected Track tabs as 44-point controls and permits Dynamic Type wrapping', async () => {
  await renderScreen(<TrackScreen bootstrap={bootstrap} params={{ tab: 'inventory' }} />);

  const inventoryTab = await screen.findByRole('tab', { name: 'Inventory' });
  await screen.findByText('Gloves');
  expect(screen.getByRole('header', { name: 'Track' })).toBeVisible();
  expect(screen.getByLabelText('Search inventory')).toBeVisible();
  expect(inventoryTab).toBeSelected();
  expect(inventoryTab).toHaveProp(
    'accessibilityState',
    expect.objectContaining({ selected: true }),
  );
  expect(StyleSheet.flatten(inventoryTab.props.style).minHeight).toBeGreaterThanOrEqual(44);
  expect(within(inventoryTab).getByText('Inventory').props.numberOfLines).toBeUndefined();
  for (const label of ['Rooms']) {
    const tab = screen.getByRole('tab', { name: label });
    expect(tab).not.toBeSelected();
    expect(StyleSheet.flatten(tab.props.style).minHeight).toBeGreaterThanOrEqual(44);
  }
});

it('states inventory health and action in words, independent of status color', async () => {
  await renderScreen(
    <InventoryScreen
      bootstrap={bootstrap}
      filters={{}}
      locations={locationsResponse}
      onFiltersChange={jest.fn()}
      onItemPress={jest.fn()}
    />,
  );

  const item = await screen.findByRole('button', {
    name: /Gloves, Move, Supply · Main Building/i,
  });
  expect(screen.getByLabelText('Search inventory')).toBeVisible();
  expect(item).toBeEnabled();
  expect(StyleSheet.flatten(item.props.style).minHeight).toBeGreaterThanOrEqual(44);
  expect(within(item).queryByText('Critical')).toBeNull();
  expect(within(item).getByText('Move')).toBeVisible();
  expect(screen.getByText('4 box on hand · target level 8 box')).toBeVisible();
});

it('gives every room a spoken health and cautious camera-signal label', async () => {
  await renderScreen(
    <RoomsScreen bootstrap={bootstrap} onCountRooms={jest.fn()} onRoomPress={jest.fn()} />,
  );

  const room = await screen.findByRole('button', {
    name: /Supply, 1 move, Live camera signal/i,
  });
  expect(screen.getByRole('header', { name: 'Rooms' })).toBeVisible();
  expect(room).toBeEnabled();
  expect(StyleSheet.flatten(room.props.style).minHeight).toBeGreaterThanOrEqual(44);
  expect(screen.getAllByText('Live camera signal')).not.toHaveLength(0);
  expect(screen.queryByText(/camera online/i)).toBeNull();
});

it('announces loading and exposes selected Timeline filters plus the first back action', async () => {
  loadTimelineMock.mockReturnValueOnce(new Promise<MobileTimelinePage>(() => undefined));
  const loading = await renderScreen(<TimelineScreen bootstrap={bootstrap} onBack={jest.fn()} />);
  const progress = screen.getByLabelText('Loading activity');
  expect(progress).toHaveProp('accessibilityRole', 'progressbar');
  expect(within(progress).queryByRole('button')).toBeNull();
  expect(screen.getByRole('header', { name: 'Activity' })).toBeVisible();
  expect(screen.getAllByRole('button')[0]).toHaveProp('accessibilityLabel', 'Back');
  await loading.unmount();

  loadTimelineMock.mockResolvedValueOnce(timelinePage);
  await renderScreen(<TimelineScreen bootstrap={bootstrap} onBack={jest.fn()} />);
  await fireEvent.press(await screen.findByRole('button', { name: 'Filters' }));
  const period = await screen.findByRole('button', { name: 'Period, 30 days' });
  expect(screen.getByRole('header', { name: 'Filter activity' })).toBeVisible();
  expect(period).toHaveProp('accessibilityState', expect.objectContaining({ selected: true }));
  expect(screen.getByRole('button', { name: 'Direction, All activity' })).toBeSelected();
  expect(screen.getByRole('button', { name: 'Source, All sources' })).toBeSelected();
  await fireEvent.press(screen.getByRole('button', { name: 'Close filters' }));
  expect(screen.getByLabelText(/Consumed Gloves, -2, Supply, Alex Stone/i)).toBeVisible();
});

it('makes chart meaning and each data value available to screen readers without motion', async () => {
  const rendered = await renderScreen(
    <ReportsScreen bootstrap={bootstrap} onBack={jest.fn()} onReportPress={jest.fn()} />,
  );

  const report = await screen.findByRole('button', {
    name: /Usage, 12 boxes, trend up, change ▲ 2, values 8, 10, 12/i,
  });
  expect(report).toBeEnabled();
  expect(screen.getByRole('header', { name: 'Reports' })).toBeVisible();
  expect(within(report).getByText('Plan for the next delivery.')).toBeVisible();
  await rendered.rerender(
    <ReportDetailScreen bootstrap={bootstrap} onBack={jest.fn()} reportKey="usage" />,
  );
  await fireEvent.press(screen.getByRole('tab', { name: 'Changes' }));
  expect(screen.getByLabelText('Usage data point 1: 8')).toBeVisible();
  expect(screen.getByLabelText('Usage data point 2: 10')).toBeVisible();
  expect(screen.getByLabelText('Usage data point 3: 12')).toBeVisible();
  expect(screen.getByTestId('series-line').props.entering).toBeUndefined();
  expect(screen.getByTestId('series-line').props.exiting).toBeUndefined();
  expect(screen.getAllByRole('button')[0]).toHaveProp('accessibilityLabel', 'Back');
});

it('orders back before an offline heading and retry, then exposes 44-point filters', async () => {
  loadTimelineMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(timelinePage);
  await renderScreen(<TimelineScreen bootstrap={bootstrap} onBack={jest.fn()} />);

  const offlineHeading = await screen.findByRole('header', { name: "You're offline" });
  expect(offlineHeading).toBeVisible();
  const failureButtons = screen.getAllByRole('button');
  expect(failureButtons[0]).toHaveProp('accessibilityLabel', 'Back');
  expect(failureButtons[1]).toHaveProp('accessibilityLabel', 'Try again');
  expect(StyleSheet.flatten(failureButtons[0]?.props.style).minHeight).toBeGreaterThanOrEqual(44);
  expect(StyleSheet.flatten(failureButtons[1]?.props.style).minHeight).toBeGreaterThanOrEqual(44);

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Filters' }));
  const period = await screen.findByRole('button', { name: 'Period, 30 days' });
  await waitFor(() =>
    expect(screen.getByRole('header', { name: 'Filter activity' })).toBeVisible(),
  );
  expect(screen.getByRole('button', { name: 'Close filters' })).toBeVisible();
  expect(StyleSheet.flatten(period.props.style).minHeight).toBeGreaterThanOrEqual(44);
});

async function renderScreen(element: ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(element, { wrapper: Wrapper });
}
