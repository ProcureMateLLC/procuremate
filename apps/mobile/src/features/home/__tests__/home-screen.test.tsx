import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileToday,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import { Keyboard, StyleSheet } from 'react-native';

import { getPalette } from '../../../theme/tokens';
import {
  formatHomeUpdatedAt,
  getHomeRefetchInterval,
  HomeScreen,
  LiveHomeScreen,
} from '../home-screen';

const mockPush = jest.fn();
const testQueryClients = new Set<QueryClient>();
const HOME_ROOM_ID = '44444444-4444-4444-8444-444444444444';

jest.mock('expo-router', () => ({
  useRouter: () => ({ push: mockPush }),
}));

jest.mock('../../../lib/api/notifications', () => ({
  ...jest.requireActual('../../../lib/api/notifications'),
  loadNotifications: jest.fn().mockResolvedValue({
    rows: [],
    unread: 0,
    unreadIds: [],
    nextCursor: null,
  }),
}));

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
  unreadNotifications: 3,
  serverTime: '2026-07-31T12:00:00.000Z',
} as const satisfies MobileBootstrap;

const healthyToday: MobileToday = {
  generatedAt: '2026-07-31T12:00:00.000Z',
  cards: [],
  rooms: [
    {
      id: HOME_ROOM_ID,
      name: 'Main stockroom',
      buildingName: 'Main',
      criticalCount: 0,
      attentionCount: 0,
    },
  ],
};

const actionToday: MobileToday = {
  ...healthyToday,
  cards: [
    {
      id: 'buy',
      kind: 'buy',
      title: '2 items to buy',
      detail: 'These items are short across the building.',
      count: 2,
      tone: 'err',
      destination: { screen: 'buy', filter: 'buy' },
    },
    {
      id: 'review',
      kind: 'review',
      title: '3 detections need review',
      detail: 'Check these before counts change.',
      count: 3,
      tone: 'warn',
      destination: { screen: 'track', filter: 'needs_review' },
    },
    {
      id: 'move',
      kind: 'move',
      title: '5 internal moves',
      detail: 'Use stock you already have.',
      count: 5,
      tone: 'violet',
      destination: { screen: 'buy', filter: 'move' },
    },
    {
      id: 'request',
      kind: 'request',
      title: '4 open requests',
      detail: 'Open requests are waiting for a decision or delivery.',
      count: 4,
      tone: 'neutral',
      destination: { screen: 'requests' },
    },
    {
      id: 'receiving',
      kind: 'receiving',
      title: '2 items in the Receiving queue',
      detail: 'See deliveries waiting for check-in and stock staged in Receiving.',
      count: 2,
      tone: 'neutral',
      destination: { screen: 'receiving' },
    },
  ],
};

beforeEach(() => {
  mockPush.mockClear();
});

afterEach(() => {
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('renders truthful source-backed clear copy without claiming complete stock', async () => {
  await render(<HomeScreen bootstrap={bootstrap} today={healthyToday} />);

  expect(screen.getByText('Harbor Housing')).toBeTruthy();
  expect(screen.getByText("You're all caught up")).toBeTruthy();
  expect(screen.queryByText(/\$\d/)).toBeNull();
  expect(screen.queryByText(/delivery (?:time|today)|arriv(?:e|ing).*\d/i)).toBeNull();
  expect(screen.getByText('How can I help?')).toBeTruthy();
  expect(screen.getByLabelText('ProcureMate AI')).toBeTruthy();
  expect(screen.queryByText(/fully stocked/i)).toBeNull();
});

it('uses the semantic critical foreground for the unread count', async () => {
  await render(<HomeScreen bootstrap={bootstrap} today={healthyToday} />);

  expect(StyleSheet.flatten(screen.getByText('3').props.style).color).toBe(
    getPalette('light').onCritical,
  );
});

it('opens the supplied Home search, history, new chat and quick actions through real routes', async () => {
  const dismissKeyboard = jest.spyOn(Keyboard, 'dismiss');
  await render(<HomeScreen bootstrap={bootstrap} today={healthyToday} />);
  await fireEvent.changeText(screen.getByLabelText('Ask Argus or search'), '  Find hand soap  ');
  await fireEvent.press(screen.getByRole('button', { name: 'Send to Argus' }));
  expect(mockPush).toHaveBeenLastCalledWith({
    pathname: '/argus',
    params: { query: 'Find hand soap' },
  });
  await fireEvent.press(screen.getByRole('button', { name: 'Past chats' }));
  expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/argus', params: { action: 'history' } });
  await fireEvent.press(screen.getByRole('button', { name: 'New chat' }));
  expect(mockPush).toHaveBeenLastCalledWith({ pathname: '/argus', params: { action: 'new' } });
  expect(dismissKeyboard).toHaveBeenCalledTimes(3);
  dismissKeyboard.mockRestore();
  await fireEvent.press(screen.getByRole('button', { name: "What's low?" }));
  expect(mockPush).toHaveBeenLastCalledWith({
    pathname: '/argus',
    params: { prompt: 'whats-low' },
  });
  await fireEvent.press(screen.getByRole('button', { name: 'What changed?' }));
  expect(mockPush).toHaveBeenLastCalledWith('/timeline');
  await fireEvent.press(screen.getByRole('button', { name: 'Scan items' }));
  expect(mockPush).toHaveBeenLastCalledWith('/scan');
  for (const [label, route] of [
    ['Requests', '/requests'],
    ['Receiving', '/receiving'],
    ['Activity', '/timeline'],
    ['Reports', '/reports'],
    ['Cameras', '/cameras'],
  ]) {
    await fireEvent.press(screen.getByRole('button', { name: label }));
    expect(mockPush).toHaveBeenLastCalledWith(route);
  }
});

it('preserves authoritative server order and navigates every action through typed routes', async () => {
  await render(<HomeScreen bootstrap={bootstrap} today={actionToday} />);

  expect(
    screen.getAllByTestId('home-action-card').map((card) => card.props.accessibilityLabel),
  ).toEqual([
    '2 items to buy. These items are short across the building.',
    '3 detections need review. Check these before counts change.',
    '5 internal moves. Use stock you already have.',
    '4 open requests. Open requests are waiting for a decision or delivery.',
    '2 items in the Receiving queue. See deliveries waiting for check-in and stock staged in Receiving.',
  ]);

  await fireEvent.press(
    screen.getByRole('button', {
      name: '2 items to buy. These items are short across the building.',
    }),
  );
  await fireEvent.press(
    screen.getByRole('button', {
      name: '3 detections need review. Check these before counts change.',
    }),
  );
  await fireEvent.press(
    screen.getByRole('button', { name: '5 internal moves. Use stock you already have.' }),
  );
  await fireEvent.press(
    screen.getByRole('button', {
      name: '4 open requests. Open requests are waiting for a decision or delivery.',
    }),
  );
  await fireEvent.press(
    screen.getByRole('button', {
      name: '2 items in the Receiving queue. See deliveries waiting for check-in and stock staged in Receiving.',
    }),
  );

  expect(mockPush.mock.calls.map(([href]) => href)).toEqual([
    { pathname: '/buy', params: { tab: 'buy' } },
    { pathname: '/track', params: { tab: 'needs_review' } },
    { pathname: '/buy', params: { tab: 'move' } },
    { pathname: '/requests' },
    { pathname: '/receiving' },
  ]);
});

it('opens Notifications from a real bell button', async () => {
  await render(<HomeScreen bootstrap={bootstrap} today={healthyToday} />);
  await fireEvent.press(screen.getByRole('button', { name: 'Notifications, 3 unread' }));
  expect(mockPush).toHaveBeenCalledWith({ pathname: '/notifications' });
});

it('caps the visual badge without understating the accessible unread count', async () => {
  await render(<HomeScreen bootstrap={bootstrap} today={healthyToday} unreadCount={14} />);

  expect(screen.getByText('9+')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Notifications, 14 unread' })).toBeTruthy();
});

it('renders a real loading state before Today resolves', async () => {
  await renderLive(() => new Promise<MobileToday>(() => undefined));

  expect(screen.getByLabelText("Loading today's work")).toBeTruthy();
});

it('passes TanStack cancellation through the Home options-object loader', async () => {
  let receivedOptions: Readonly<{ signal: AbortSignal }> | undefined;
  const requestStarted = deferred<void>();
  const queryClient = createTestQueryClient({ gcTime: Infinity, staleTime: 30_000 });
  const view = await renderWithQueryClient(
    <LiveHomeScreen
      bootstrap={bootstrap}
      loadToday={(options) => {
        receivedOptions = options;
        requestStarted.resolve();
        return new Promise<MobileToday>((_resolve, reject) => {
          options.signal.addEventListener(
            'abort',
            () => {
              const error = new Error('Request was cancelled');
              error.name = 'AbortError';
              reject(error);
            },
            { once: true },
          );
        });
      }}
    />,
    queryClient,
  );
  await requestStarted.promise;
  expect(receivedOptions).toEqual({ signal: expect.any(AbortSignal) });
  expect(receivedOptions?.signal.aborted).toBe(false);

  await view.unmount();

  expect(receivedOptions?.signal.aborted).toBe(true);
});

it('does not save an old-scope Today snapshot after query cancellation and cleanup', async () => {
  const today = deferred<MobileToday>();
  const requestStarted = deferred<void>();
  const save = jest.fn().mockResolvedValue(Date.now());
  const queryClient = createTestQueryClient({ gcTime: Infinity, staleTime: 30_000 });
  await renderWithQueryClient(
    <LiveHomeScreen
      bootstrap={bootstrap}
      loadToday={() => {
        requestStarted.resolve();
        return today.promise;
      }}
      snapshots={{ read: jest.fn(), save }}
    />,
    queryClient,
  );
  await requestStarted.promise;

  await queryClient.cancelQueries();
  queryClient.removeQueries();
  today.resolve(healthyToday);
  await drainAsyncWork();

  expect(save).not.toHaveBeenCalled();
});

it('does not read an old-scope Today snapshot when cancellation wins an offline failure', async () => {
  const today = deferred<MobileToday>();
  const requestStarted = deferred<void>();
  const read = jest.fn().mockResolvedValue(null);
  const queryClient = createTestQueryClient({ gcTime: Infinity, staleTime: 30_000 });
  await renderWithQueryClient(
    <LiveHomeScreen
      bootstrap={bootstrap}
      loadToday={() => {
        requestStarted.resolve();
        return today.promise;
      }}
      snapshots={{ read, save: jest.fn() }}
    />,
    queryClient,
  );
  await requestStarted.promise;

  await queryClient.cancelQueries();
  queryClient.removeQueries();
  today.reject({ kind: 'offline', message: 'You appear to be offline' });
  await drainAsyncWork();

  expect(read).not.toHaveBeenCalled();
});

it('renders an error with one retry action and recovers', async () => {
  const loader = jest
    .fn<Promise<MobileToday>, []>()
    .mockRejectedValueOnce({ kind: 'server', status: 500, message: 'Today is unavailable' })
    .mockResolvedValueOnce(healthyToday);
  await renderLive(loader);

  expect(await screen.findByText('Today is unavailable')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByText("You're all caught up")).toBeTruthy();
  expect(loader).toHaveBeenCalledTimes(2);
});

it('keeps source-backed data visible with a stale offline banner and retry', async () => {
  const loader = jest
    .fn<Promise<MobileToday>, []>()
    .mockResolvedValueOnce(healthyToday)
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' });
  await renderLive(loader);
  expect(await screen.findByText("You're all caught up")).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Refresh Home' }));

  expect(await screen.findByText("You're offline")).toBeTruthy();
  expect(screen.getByText(/Showing the last verified Home update\. Last updated /)).toBeTruthy();
  expect(screen.getByText("You're all caught up")).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

it('uses the exact scoped Today snapshot with truthful timeout copy', async () => {
  const read = jest.fn().mockResolvedValue({
    savedAt: Date.parse('2026-07-31T11:45:00.000Z'),
    source: 'snapshot',
    today: healthyToday,
  });
  const queryClient = createTestQueryClient({ gcTime: 0, staleTime: 30_000 });
  await renderWithQueryClient(
    <LiveHomeScreen
      bootstrap={bootstrap}
      loadToday={() => Promise.reject({ kind: 'timeout', message: 'The request timed out' })}
      snapshots={{ read, save: jest.fn() }}
    />,
    queryClient,
  );

  expect(await screen.findByText('Home request timed out')).toBeTruthy();
  expect(
    screen.getByText(/Showing the last verified Home update after the request timed out/),
  ).toBeTruthy();
  expect(screen.getByText("You're all caught up")).toBeTruthy();
  expect(read).toHaveBeenCalledWith({ userId: 'user-1', organizationId: 'org-1' });
});

it('does not fall back to a snapshot for a server response failure', async () => {
  const read = jest.fn().mockResolvedValue({
    savedAt: Date.now(),
    source: 'snapshot',
    today: healthyToday,
  });
  const queryClient = createTestQueryClient({ gcTime: 0, staleTime: 30_000 });
  await renderWithQueryClient(
    <LiveHomeScreen
      bootstrap={bootstrap}
      loadToday={() =>
        Promise.reject({ kind: 'server', status: 500, message: 'Today is unavailable' })
      }
      snapshots={{ read, save: jest.fn() }}
    />,
    queryClient,
  );

  expect(await screen.findByText('Today is unavailable')).toBeTruthy();
  expect(read).not.toHaveBeenCalled();
  expect(screen.queryByText("You're all caught up")).toBeNull();
});

it('refreshes the exact scoped Today snapshot after a live success', async () => {
  const save = jest.fn().mockResolvedValue(Date.parse('2026-07-31T12:00:00.000Z'));
  await renderWithQueryClient(
    <LiveHomeScreen
      bootstrap={bootstrap}
      loadToday={() => Promise.resolve(healthyToday)}
      snapshots={{ read: jest.fn(), save }}
    />,
    createTestQueryClient({ gcTime: 0, staleTime: 30_000 }),
  );

  expect(await screen.findByText("You're all caught up")).toBeTruthy();
  expect(save).toHaveBeenCalledWith({ userId: 'user-1', organizationId: 'org-1' }, healthyToday);
});

it('keeps verified data visible when a background refresh fails', async () => {
  const loader = jest
    .fn<Promise<MobileToday>, []>()
    .mockResolvedValueOnce(healthyToday)
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Refresh unavailable' });
  await renderLive(loader);
  expect(await screen.findByText("You're all caught up")).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Refresh Home' }));

  expect(await screen.findByText('Home may be out of date')).toBeTruthy();
  expect(screen.getByText(/Refresh unavailable\. Last updated /)).toBeTruthy();
  expect(screen.getByText("You're all caught up")).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

it.each([
  {
    bootstrap: {
      ...bootstrap,
      user: { ...bootstrap.user, id: 'user-2', email: 'bea@example.com' },
    },
    transition: 'a different user in the same organization',
  },
  {
    bootstrap: {
      ...bootstrap,
      organization: { ...bootstrap.organization, id: 'org-2', name: 'Maple Park' },
      onboarding: { ...bootstrap.onboarding, organizationId: 'org-2' },
    },
    transition: 'the same user in a different organization',
  },
  {
    bootstrap: {
      ...bootstrap,
      user: { ...bootstrap.user, id: 'user-3', email: 'cal@example.com' },
      organization: { ...bootstrap.organization, id: 'org-3', name: 'Harbor Annex' },
      onboarding: { ...bootstrap.onboarding, organizationId: 'org-3' },
    },
    transition: 'a different user in a different organization',
  },
] as const)(
  'never renders prior Home data while loading $transition',
  async ({ bootstrap: nextBootstrap }) => {
    const firstToday = {
      ...healthyToday,
      cards: [
        {
          ...actionToday.cards[0]!,
          title: 'User A private room',
        },
      ],
    } satisfies MobileToday;
    const nextToday = {
      ...healthyToday,
      generatedAt: '2026-07-31T12:01:00.000Z',
      cards: [
        {
          ...actionToday.cards[0]!,
          title: 'Current user room',
        },
      ],
    } satisfies MobileToday;
    const nextResult = deferred<MobileToday>();
    const queryClient = createTestQueryClient({ staleTime: 0 });
    const firstView = await renderWithQueryClient(
      <LiveHomeScreen bootstrap={bootstrap} loadToday={() => Promise.resolve(firstToday)} />,
      queryClient,
    );
    expect(await screen.findByText('User A private room')).toBeTruthy();
    await firstView.unmount();

    const nextLoader = jest.fn(() => nextResult.promise);
    await renderWithQueryClient(
      <LiveHomeScreen bootstrap={nextBootstrap} loadToday={nextLoader} />,
      queryClient,
    );
    await waitFor(() => expect(nextLoader).toHaveBeenCalledTimes(1));
    const priorDataWasVisibleBeforeResolve = screen.queryByText('User A private room') !== null;
    const loadingWasVisibleBeforeResolve = screen.queryByLabelText("Loading today's work") !== null;

    nextResult.resolve(nextToday);
    expect(await screen.findByText('Current user room')).toBeTruthy();
    expect(priorDataWasVisibleBeforeResolve).toBe(false);
    expect(loadingWasVisibleBeforeResolve).toBe(true);
  },
);

it('formats the source timestamp deterministically for a requested time zone', () => {
  expect(formatHomeUpdatedAt('2026-07-31T12:00:00.000Z', 'UTC')).toBe('Jul 31 at 12:00 PM UTC');
});

it('stops production polling after an offline API problem', () => {
  expect(
    getHomeRefetchInterval({
      state: { error: { kind: 'offline', message: 'You appear to be offline' } },
    }),
  ).toBe(false);
  expect(getHomeRefetchInterval({ state: { error: null } })).toBe(30_000);
});

async function renderLive(
  loader: (options: Readonly<{ signal: AbortSignal }>) => Promise<MobileToday>,
) {
  const queryClient = createTestQueryClient({ gcTime: 0, staleTime: 30_000 });
  return renderWithQueryClient(
    <LiveHomeScreen bootstrap={bootstrap} loadToday={loader} />,
    queryClient,
  );
}

function createTestQueryClient(options: Readonly<{ gcTime?: number; staleTime: number }>) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { ...options, retry: false } },
  });
  testQueryClients.add(queryClient);
  return queryClient;
}

function renderWithQueryClient(element: React.ReactElement, queryClient: QueryClient) {
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  return render(element, { wrapper: Wrapper });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((nextResolve, nextReject) => {
    resolve = nextResolve;
    reject = nextReject;
  });
  return { promise, reject, resolve };
}

async function drainAsyncWork() {
  await new Promise((resolve) => setTimeout(resolve, 0));
}
