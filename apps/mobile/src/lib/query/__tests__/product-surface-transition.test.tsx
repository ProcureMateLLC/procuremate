import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileInventoryItem,
  type MobileInventoryPage,
  type MobileItemDetail,
  type MobileLocationsResponse,
  type MobileReportsPage,
  type MobileTimelinePage,
  type MobileToday,
} from '@procuremate/shared-types';
import {
  defaultScheduler,
  notifyManager,
  QueryClient,
  QueryClientProvider,
  type InfiniteData,
  type QueryKey,
} from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { useEffect, type ReactElement } from 'react';
import { Text } from 'react-native';

import { LiveHomeScreen } from '../../../features/home/home-screen';
import { InventoryScreen } from '../../../features/inventory/inventory-screen';
import { ItemDetailScreen } from '../../../features/inventory/item-detail-screen';
import { RoomDetailScreen } from '../../../features/locations/room-detail-screen';
import { RoomsScreen } from '../../../features/locations/rooms-screen';
import { ReportsScreen } from '../../../features/reports/reports-screen';
import { TimelineScreen } from '../../../features/timeline/timeline-screen';
import { loadInventory, loadItemDetail } from '../../api/inventory';
import { loadLocations } from '../../api/locations';
import { loadReports } from '../../api/reports';
import { loadTimeline } from '../../api/timeline';
import { loadToday } from '../../api/today';
import {
  SessionBootstrapProvider,
  useSessionBootstrap,
  type SessionBootstrapDependencies,
} from '../../../providers/session-bootstrap-provider';
import { ids } from '../../../test/tracking-fixtures';
import { flushQueryNotificationActs, notifyWithinAct } from '../../../test/query-notification-act';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../query-key';

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock('../../api/today', () => ({ loadToday: jest.fn() }));
jest.mock('../../api/inventory', () => ({
  ...jest.requireActual('../../api/inventory'),
  loadInventory: jest.fn(),
  loadItemDetail: jest.fn(),
}));
jest.mock('../../api/locations', () => ({ loadLocations: jest.fn() }));
jest.mock('../../api/timeline', () => ({
  ...jest.requireActual('../../api/timeline'),
  loadTimeline: jest.fn(),
}));
jest.mock('../../api/reports', () => ({ loadReports: jest.fn() }));
// The item detail's buying section: answered as Restock-off, so the detail
// keeps its own offer block and these transitions test the item read alone.
jest.mock('../../api/buying', () => ({
  loadItemBuying: jest.fn().mockRejectedValue({
    kind: 'forbidden',
    status: 403,
    code: 'restock_unavailable',
    message: 'Restock is not available for this workspace yet',
  }),
  saveWatchedStores: jest.fn(),
}));
jest.mock('../../auth/client', () => ({
  authClient: { auth: { getSession: jest.fn(), onAuthStateChange: jest.fn() } },
}));

const loadTodayMock = jest.mocked(loadToday);
const loadInventoryMock = jest.mocked(loadInventory);
const loadItemDetailMock = jest.mocked(loadItemDetail);
const loadLocationsMock = jest.mocked(loadLocations);
const loadTimelineMock = jest.mocked(loadTimeline);
const loadReportsMock = jest.mocked(loadReports);

type Scope = Readonly<{ userId: string; organizationId: string }>;
type Transition = Readonly<{ kind: 'session' | 'organization'; name: string }>;
type LoadTracker = Readonly<{
  getNextSignal: () => AbortSignal | undefined;
  getPriorSignal: () => AbortSignal | undefined;
  resolveNext: () => void;
}>;
type Surface = Readonly<{
  currentData: unknown;
  currentText: string;
  installLoads: () => LoadTracker;
  key: (scope: Scope) => QueryKey;
  name: string;
  priorData: unknown;
  priorText: string;
  render: (bootstrap: ReadyMobileBootstrap) => ReactElement;
}>;

const priorScope = {
  userId: '90000000-0000-4000-8000-000000000001',
  organizationId: '90000000-0000-4000-8000-000000000002',
} as const;
const sessionScope = {
  userId: '90000000-0000-4000-8000-000000000003',
  organizationId: priorScope.organizationId,
} as const;
const organizationScope = {
  userId: priorScope.userId,
  organizationId: '90000000-0000-4000-8000-000000000004',
} as const;

const transitions: readonly Transition[] = [
  { kind: 'session', name: 'different user in the same organization' },
  { kind: 'organization', name: 'same user in a different organization' },
];

const surfaces: readonly Surface[] = createSurfaces();

beforeEach(() => {
  jest.clearAllMocks();
});

afterEach(async () => {
  await cleanup();
});

it('preserves React Query default asynchronous notification scheduling', async () => {
  const callback = jest.fn();
  const scheduled = notifyManager.batchCalls(callback);

  scheduled('notification');

  expect(callback).not.toHaveBeenCalled();
  await waitFor(() => expect(callback).toHaveBeenCalledWith('notification'));
});

it('drains notification work queued by an active notification before returning', async () => {
  const events: string[] = [];

  notifyWithinAct(() => {
    events.push('first');
    defaultScheduler(() => {
      notifyWithinAct(() => events.push('second'));
    });
  });

  await flushQueryNotificationActs();

  expect(events).toEqual(['first', 'second']);
});

it.each(
  surfaces.flatMap((surface) =>
    transitions.map((transition) => [surface.name, transition.name, surface, transition] as const),
  ),
)('%s purges and aborts for %s', async (_surfaceName, _transitionName, surface, transition) => {
  const nextScope = transition.kind === 'session' ? sessionScope : organizationScope;
  const priorBootstrap = bootstrap(priorScope, 'Prior workspace');
  const nextBootstrap = bootstrap(nextScope, 'Current workspace');
  const queryClient = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity, retry: false, staleTime: 30_000 } },
  });
  const events: string[] = [];
  const loads = surface.installLoads();
  let publishSession: (session: Readonly<{ userId: string }> | null) => void = () => {
    throw new Error('Session subscriber was not installed');
  };
  const loadBootstrap = jest
    .fn<Promise<MobileBootstrap>, []>()
    .mockResolvedValueOnce(priorBootstrap)
    .mockResolvedValueOnce(nextBootstrap);
  const dependencies: SessionBootstrapDependencies = {
    loadConsent: (userId) => Promise.resolve({ userId, accepted: true, version: 'current' }),
    getSession: jest.fn().mockResolvedValue({ userId: priorBootstrap.user.id }),
    loadBootstrap,
    subscribe: (listener) => {
      publishSession = listener;
      return () => undefined;
    },
  };
  const originalRemove = queryClient.removeQueries.bind(queryClient);
  jest.spyOn(queryClient, 'removeQueries').mockImplementation((filters) => {
    events.push('remove');
    originalRemove(filters);
  });

  const rendered = await render(
    <QueryClientProvider client={queryClient}>
      <SessionBootstrapProvider dependencies={dependencies}>
        <SurfaceHarness events={events} surface={surface} />
      </SessionBootstrapProvider>
    </QueryClientProvider>,
  );

  await waitFor(() => expect(loads.getPriorSignal()).toBeDefined());
  const priorKey = surface.key(priorScope);
  const nextKey = surface.key(nextScope);
  await act(async () => {
    queryClient.setQueryData(priorKey, surface.priorData);
  });
  for (const copy of await screen.findAllByText(surface.priorText)) expect(copy).toBeVisible();
  events.length = 0;

  if (transition.kind === 'session') {
    await act(async () => publishSession({ userId: nextBootstrap.user.id }));
  } else {
    await act(async () => fireEvent.press(screen.getByLabelText('Refresh bootstrap')));
  }

  await waitFor(() => expect(loads.getPriorSignal()?.aborted).toBe(true));
  await waitFor(() => expect(queryClient.getQueryData(priorKey)).toBeUndefined());
  await waitFor(() => expect(loads.getNextSignal()).toBeDefined());
  expect(events.indexOf('remove')).toBeGreaterThanOrEqual(0);
  expect(
    events.indexOf(`ready:${nextBootstrap.user.id}:${nextBootstrap.organization.id}`),
  ).toBeGreaterThan(events.indexOf('remove'));
  expect(screen.queryAllByText(surface.priorText)).toHaveLength(0);
  expect(screen.queryAllByText(surface.currentText)).toHaveLength(0);
  expect(queryClient.getQueryData(nextKey)).toBeUndefined();
  expect(loads.getNextSignal()?.aborted).toBe(false);

  await act(async () => loads.resolveNext());
  for (const copy of await screen.findAllByText(surface.currentText)) expect(copy).toBeVisible();
  expect(screen.queryAllByText(surface.priorText)).toHaveLength(0);
  expect(queryClient.getQueryData(priorKey)).toBeUndefined();

  await act(async () => rendered.unmount());
  queryClient.clear();
});

function SurfaceHarness({ events, surface }: Readonly<{ events: string[]; surface: Surface }>) {
  const { retry, state } = useSessionBootstrap();
  const ready = state.status === 'ready' && state.bootstrap.organization !== null;

  useEffect(() => {
    if (!ready) return;
    events.push(`ready:${state.bootstrap.user.id}:${state.bootstrap.organization.id}`);
  }, [events, ready, state]);

  if (!ready) return <Text>{state.status}</Text>;
  return (
    <>
      <Text accessibilityLabel="Refresh bootstrap" onPress={retry}>
        Refresh bootstrap
      </Text>
      {surface.render(state.bootstrap)}
    </>
  );
}

function createSurfaces(): Surface[] {
  const priorItem = inventoryItem('Prior inventory item');
  const currentItem = inventoryItem('Current scoped inventory item');
  const priorLocations = locations('Prior Locations room');
  const currentLocations = locations('Current scoped Locations room');
  const roomLocations = locations('Transition room');
  const priorToday = today('Prior Today room');
  const currentToday = today('Current scoped Today room');
  const priorInventory = infiniteInventory(priorItem);
  const currentInventory = infiniteInventory(currentItem);
  const priorTimeline = timeline('Prior Timeline item');
  const currentTimeline = timeline('Current scoped Timeline item');
  const priorReports = reports('Prior Reports card');
  const currentReports = reports('Current scoped Reports card');

  return [
    {
      name: 'Today',
      priorText: 'Prior Today room',
      currentText: 'Current scoped Today room',
      priorData: priorToday,
      currentData: currentToday,
      key: (scope) => mobileProductQueryKey(scope, 'today'),
      installLoads: () => installTodayLoads(currentToday),
      render: (value) => <LiveHomeScreen bootstrap={value} />,
    },
    {
      name: 'Inventory',
      priorText: priorItem.displayName,
      currentText: currentItem.displayName,
      priorData: priorInventory,
      currentData: currentInventory,
      key: (scope) => mobileProductQueryKey(scope, 'inventory', {}),
      installLoads: () => installInventoryLoads(inventoryPage(currentItem)),
      render: (value) => (
        <InventoryScreen
          bootstrap={value}
          filters={{}}
          locations={roomLocations}
          onFiltersChange={jest.fn()}
          onItemPress={jest.fn()}
        />
      ),
    },
    {
      name: 'item detail',
      priorText: priorItem.displayName,
      currentText: currentItem.displayName,
      priorData: itemDetail(priorItem),
      currentData: itemDetail(currentItem),
      key: (scope) => mobileProductQueryKey(scope, 'inventory-item', ids.item),
      installLoads: () => installItemLoads(itemDetail(currentItem)),
      render: (value) => (
        <ItemDetailScreen
          bootstrap={value}
          itemId={ids.item}
          onAskArgus={jest.fn()}
          onBack={jest.fn()}
          onBuyPress={jest.fn()}
          onComparePress={jest.fn()}
          onMovePress={jest.fn()}
          onTimelinePress={jest.fn()}
        />
      ),
    },
    {
      name: 'Locations',
      priorText: 'Prior Locations room',
      currentText: 'Current scoped Locations room',
      priorData: priorLocations,
      currentData: currentLocations,
      key: (scope) => mobileProductQueryKey(scope, 'locations'),
      installLoads: () => installLocationLoads(currentLocations),
      render: (value) => (
        <RoomsScreen bootstrap={value} onCountRooms={jest.fn()} onRoomPress={jest.fn()} />
      ),
    },
    {
      name: 'room inventory',
      priorText: priorItem.displayName,
      currentText: currentItem.displayName,
      priorData: priorInventory,
      currentData: currentInventory,
      key: (scope) => mobileProductQueryKey(scope, 'inventory', { room: ids.room }),
      installLoads: () => {
        loadLocationsMock.mockResolvedValue(roomLocations);
        return installInventoryLoads(inventoryPage(currentItem));
      },
      render: (value) => (
        <RoomDetailScreen bootstrap={value} onBack={jest.fn()} roomId={ids.room} />
      ),
    },
    {
      name: 'Timeline',
      priorText: 'Prior Timeline item',
      currentText: 'Current scoped Timeline item',
      priorData: priorTimeline,
      currentData: currentTimeline,
      key: (scope) =>
        mobileProductQueryKey(scope, 'timeline', {
          days: 30,
          direction: 'all',
          source: 'all',
        }),
      installLoads: () => installTimelineLoads(currentTimeline),
      render: (value) => <TimelineScreen bootstrap={value} onBack={jest.fn()} />,
    },
    {
      name: 'Reports',
      priorText: 'Prior Reports card',
      currentText: 'Current scoped Reports card',
      priorData: priorReports,
      currentData: currentReports,
      key: (scope) => mobileProductQueryKey(scope, 'reports'),
      installLoads: () => installReportsLoads(currentReports),
      render: (value) => (
        <ReportsScreen bootstrap={value} onBack={jest.fn()} onReportPress={jest.fn()} />
      ),
    },
  ];
}

function controller<T>(
  current: T,
): Readonly<{ invoke: (signal: AbortSignal) => Promise<T> }> & LoadTracker {
  let call = 0;
  let priorSignal: AbortSignal | undefined;
  let nextSignal: AbortSignal | undefined;
  let rejectPrior: (reason: Error) => void = () => undefined;
  let resolveCurrent: (value: T) => void = () => undefined;
  const priorPromise = new Promise<T>((_resolve, reject) => {
    rejectPrior = reject;
  });
  const currentPromise = new Promise<T>((resolve) => {
    resolveCurrent = resolve;
  });
  return {
    invoke: (signal) => {
      call += 1;
      if (call === 1) {
        priorSignal = signal;
        signal.addEventListener('abort', () => {
          const error = new Error('Prior identity request aborted');
          error.name = 'AbortError';
          rejectPrior(error);
        });
        return priorPromise;
      }
      nextSignal = signal;
      return currentPromise;
    },
    getPriorSignal: () => priorSignal,
    getNextSignal: () => nextSignal,
    resolveNext: () => resolveCurrent(current),
  };
}

function installTodayLoads(current: MobileToday): LoadTracker {
  const loads = controller(current);
  loadTodayMock.mockImplementation((options) => loads.invoke(requireSignal(options?.signal)));
  return loads;
}

function installInventoryLoads(current: MobileInventoryPage): LoadTracker {
  const loads = controller(current);
  loadInventoryMock.mockImplementation((_query, options) =>
    loads.invoke(requireSignal(options?.signal)),
  );
  return loads;
}

function installItemLoads(current: MobileItemDetail): LoadTracker {
  const loads = controller(current);
  loadItemDetailMock.mockImplementation((_id, options) =>
    loads.invoke(requireSignal(options?.signal)),
  );
  return loads;
}

function installLocationLoads(current: MobileLocationsResponse): LoadTracker {
  const loads = controller(current);
  loadLocationsMock.mockImplementation((options) => loads.invoke(requireSignal(options?.signal)));
  return loads;
}

function installTimelineLoads(current: MobileTimelinePage): LoadTracker {
  const loads = controller(current);
  loadTimelineMock.mockImplementation((_query, options) =>
    loads.invoke(requireSignal(options?.signal)),
  );
  return loads;
}

function installReportsLoads(current: MobileReportsPage): LoadTracker {
  const loads = controller(current);
  loadReportsMock.mockImplementation((options) => loads.invoke(requireSignal(options?.signal)));
  return loads;
}

function requireSignal(signal: AbortSignal | undefined): AbortSignal {
  if (signal === undefined) throw new Error('Product screen did not forward its AbortSignal');
  return signal;
}

function bootstrap(scope: Scope, organizationName: string): ReadyMobileBootstrap {
  return {
    apiVersion: MOBILE_API_VERSION,
    user: { id: scope.userId, email: `${scope.userId}@example.com` },
    organization: {
      id: scope.organizationId,
      name: organizationName,
      vertical: 'homeless_shelter',
    },
    role: 'manager',
    onboarding: { state: 'ready', organizationId: scope.organizationId },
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
  };
}

function inventoryItem(displayName: string): MobileInventoryItem {
  return {
    id: ids.item,
    canonicalItemId: ids.canonical,
    displayName,
    unit: 'box',
    category: 'PPE',
    brand: null,
    quantityOnHand: 4,
    par: 8,
    status: 'running_low',
    verdict: 'move',
    building: { id: ids.building, name: 'Main Building' },
    room: { id: ids.room, name: 'Transition room' },
    pendingReviewCount: 0,
    conflictOpenId: null,
    lastUpdatedAt: '2026-07-31T12:00:00.000Z',
  };
}

function inventoryPage(item: MobileInventoryItem): MobileInventoryPage {
  return { items: [item], nextCursor: null, total: 1 };
}

function infiniteInventory(
  item: MobileInventoryItem,
): InfiniteData<MobileInventoryPage, string | undefined> {
  return { pages: [inventoryPage(item)], pageParams: [undefined] };
}

function itemDetail(item: MobileInventoryItem): MobileItemDetail {
  return { item, recentActivity: [], bestOffer: null };
}

function locations(roomName: string): MobileLocationsResponse {
  return {
    buildings: [
      {
        id: ids.building,
        name: 'Main Building',
        address: null,
        inventoryCount: 1,
        criticalCount: 0,
        moveCount: 0,
        lowCount: 0,
        attentionCount: 0,
        rooms: [
          {
            id: ids.room,
            name: roomName,
            buildingId: ids.building,
            reservedKind: null,
            canCapture: true,
            cameraLive: true,
            inventoryCount: 1,
            criticalCount: 0,
            moveCount: 0,
            lowCount: 0,
            attentionCount: 0,
          },
        ],
      },
    ],
  };
}

function today(roomName: string): MobileToday {
  return {
    generatedAt: '2026-07-31T12:00:00.000Z',
    cards: [
      {
        id: 'recount',
        kind: 'recount',
        title: roomName,
        detail: 'Check this room’s stock.',
        count: 1,
        tone: 'neutral',
        destination: { screen: 'recount' },
      },
    ],
    rooms: [
      {
        id: ids.room,
        name: roomName,
        buildingName: 'Main Building',
        criticalCount: 0,
        attentionCount: 0,
      },
    ],
  };
}

function timeline(item: string): MobileTimelinePage {
  return {
    events: [
      {
        id: ids.inference,
        when: '2026-07-31T12:00:00.000Z',
        event: 'consumed',
        source: 'camera',
        item,
        quantity: 1,
        delta: -1,
        room: 'Transition room',
        fromRoom: null,
        toRoom: null,
        who: null,
        count: 1,
      },
    ],
    matchedRoom: null,
    matchedPerson: null,
    availableRooms: ['Transition room'],
    availablePeople: [],
    truncated: false,
  };
}

function reports(title: string): MobileReportsPage {
  return {
    summary: `${title} summary`,
    cards: [
      {
        key: 'usage',
        title,
        metric: '12',
        unit: 'boxes',
        series: [10, 12],
        seriesKind: 'line',
        trend: 'up',
        deltaLabel: '▲ 2',
        deltaTone: 'aqua',
        takeaway: 'Current usage evidence.',
        accent: 'aqua',
      },
    ],
    truncated: false,
  };
}
