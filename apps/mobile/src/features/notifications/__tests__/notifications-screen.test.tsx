import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileNotificationAction,
  type MobileNotificationsPage,
} from '@procuremate/shared-types';
import { focusManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadNotifications, markNotificationsRead } from '../../../lib/api/notifications';
import { mobileProductQueryKey } from '../../../lib/query/query-key';
import { NotificationsScreen } from '../notifications-screen';

jest.mock('../../../lib/api/notifications', () => ({
  ...jest.requireActual('../../../lib/api/notifications'),
  loadNotifications: jest.fn(),
  markNotificationsRead: jest.fn(),
}));

const mockedLoad = jest.mocked(loadNotifications);
const mockedMarkRead = jest.mocked(markNotificationsRead);
const testQueryClients = new Set<QueryClient>();
const ID = '11111111-1111-4111-8111-111111111111';
const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: true,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 1,
  serverTime: '2026-08-01T12:00:00.000Z',
} as const satisfies MobileBootstrap;
const requestAction: MobileNotificationAction = {
  kind: 'native',
  destination: { screen: 'requests' },
};
const item = {
  id: ID,
  kind: 'request_asked' as const,
  title: 'Alex asked for gloves',
  context: 'Pantry · Harbor',
  createdAt: '2026-08-01T12:00:00.000Z',
  readAt: null,
  action: requestAction,
};
const unreadPage: MobileNotificationsPage = {
  rows: [{ type: 'item', item }],
  unread: 1,
  unreadIds: [ID],
  nextCursor: null,
};

beforeEach(() => {
  jest.clearAllMocks();
  mockedLoad.mockResolvedValue(unreadPage);
  mockedMarkRead.mockResolvedValue({ updated: 1 });
});

afterEach(async () => {
  await cleanup();
  await Promise.all([...testQueryClients].map((queryClient) => queryClient.cancelQueries()));
  for (const queryClient of testQueryClients) {
    queryClient.clear();
  }
  testQueryClients.clear();
  focusManager.setFocused(undefined);
});

it('renders loading, marks the returned page read optimistically, and keeps rows tappable', async () => {
  const feed = deferred<MobileNotificationsPage>();
  const pending = deferred<{ updated: number }>();
  mockedLoad.mockReturnValueOnce(feed.promise);
  mockedMarkRead.mockReturnValueOnce(pending.promise);
  const onAction = jest.fn();
  const { queryClient } = await renderScreen(onAction);

  expect(screen.getByLabelText('Loading notifications')).toBeTruthy();
  feed.resolve(unreadPage);
  expect(await screen.findByText('Marking notifications read…')).toBeTruthy();
  expect(screen.getByText("You're caught up · newest first")).toBeTruthy();
  const row = screen.getByRole('button', { name: /Alex asked for gloves/ });
  await fireEvent.press(row);
  expect(onAction).toHaveBeenCalledWith(requestAction);
  await waitFor(() => expect(row.props.accessibilityState).toMatchObject({ busy: false }));
  expect(
    queryClient.getQueryData<MobileNotificationsPage>(
      mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'notifications'),
    ),
  ).toMatchObject({
    unread: 0,
    unreadIds: [],
    rows: [{ type: 'item', item: { readAt: expect.any(String) } }],
  });

  pending.resolve({ updated: 1 });
  await waitFor(() => expect(queryClient.isMutating()).toBe(0));
});

it('keeps an offline-cached feed readable without attempting a mark-read write', async () => {
  await renderScreen(jest.fn(), true, false);

  expect(await screen.findByText('Alex asked for gloves')).toBeTruthy();
  expect(mockedMarkRead).not.toHaveBeenCalled();
  expect(screen.queryByText('Marking notifications read…')).toBeNull();
});

it('rolls back the exact page once, avoids an automatic loop, and retries explicitly', async () => {
  mockedMarkRead.mockRejectedValueOnce(new Error('Could not update read state'));
  await renderScreen(jest.fn());

  expect(await screen.findByText('Notifications stayed unread')).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByText('1 unread · newest first')).toBeTruthy();
  expect(screen.getByRole('button', { name: /Unread\. Alex asked for gloves/ })).toBeTruthy();
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(mockedMarkRead).toHaveBeenCalledTimes(1);

  mockedMarkRead.mockResolvedValueOnce({ updated: 1 });
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(mockedMarkRead).toHaveBeenCalledTimes(2));
});

it('rewards an empty feed and shows truthful cold offline recovery', async () => {
  mockedLoad.mockResolvedValueOnce({ rows: [], unread: 0, unreadIds: [], nextCursor: null });
  const empty = await renderScreen(jest.fn());
  expect(await screen.findByText("You're all caught up")).toBeTruthy();
  expect(mockedMarkRead).not.toHaveBeenCalled();
  await empty.view.unmount();

  mockedLoad.mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' });
  await renderScreen(jest.fn());
  expect(await screen.findByText('Notifications need a connection')).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.getByText('Connect to load your private notification history.')).toBeTruthy();
});

it('keeps warm rows actionable when a foreground refresh fails', async () => {
  const readItem = { ...item, readAt: '2026-08-01T12:30:00.000Z' };
  const cached: MobileNotificationsPage = {
    rows: [{ type: 'item', item: readItem }],
    unread: 0,
    unreadIds: [],
    nextCursor: null,
  };
  mockedLoad.mockRejectedValue({ kind: 'offline', message: 'You appear to be offline' });
  const queryClient = createQueryClient();
  queryClient.setQueryData(
    mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'notifications',
    ),
    cached,
  );
  const onAction = jest.fn();
  await renderWithClient(
    <NotificationsScreen
      bootstrap={bootstrap}
      mutationsEnabled
      onAction={onAction}
      onBack={jest.fn()}
      webHandoffAvailable
    />,
    queryClient,
  );

  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: /Read\. Alex asked for gloves/ }));
  expect(onAction).toHaveBeenCalledWith(requestAction);
});

it('keeps web handoffs visible but unavailable outside an online capable session', async () => {
  const cameraAction: MobileNotificationAction = { kind: 'web_handoff', destination: 'camera' };
  mockedLoad.mockResolvedValueOnce({
    rows: [
      {
        type: 'item',
        item: { ...item, action: cameraAction, kind: 'camera_offline', title: 'Camera offline' },
      },
      {
        type: 'more',
        collapseKey: 'camera:offline',
        count: 2,
        action: cameraAction,
      },
    ],
    unread: 1,
    unreadIds: [ID],
    nextCursor: null,
  });
  const onAction = jest.fn();
  await renderScreen(onAction, false);

  const itemAction = await screen.findByRole('button', {
    name: /Camera offline.*Camera action needs an online manager session/,
  });
  const foldedAction = screen.getByRole('button', {
    name: /2 more notifications.*Camera action needs an online manager session/,
  });
  expect(itemAction.props.accessibilityState).toMatchObject({ disabled: true });
  expect(foldedAction.props.accessibilityState).toMatchObject({ disabled: true });
  expect(screen.queryByText('Manage cameras on the web')).toBeNull();

  await fireEvent.press(itemAction);
  await fireEvent.press(foldedAction);
  expect(onAction).not.toHaveBeenCalled();
});

it('opens every projected item and fold through its exact typed action', async () => {
  const actions: MobileNotificationAction[] = [
    requestAction,
    { kind: 'native', destination: { screen: 'requests' } },
    { kind: 'native', destination: { screen: 'track', filter: 'inventory' } },
    { kind: 'native', destination: { screen: 'track', filter: 'needs_review' } },
    { kind: 'web_handoff', destination: 'camera' },
  ];
  const items = actions.map((action, index) => ({
    ...item,
    id: `${index + 1}1111111-1111-4111-8111-111111111111`.slice(0, 36),
    kind: (
      ['request_asked', 'request_answered', 'low_stock', 'needs_review', 'camera_offline'] as const
    )[index]!,
    readAt: '2026-08-01T12:30:00.000Z',
    title: `Notice ${index + 1}`,
    action,
  }));
  mockedLoad.mockResolvedValueOnce({
    rows: [
      ...items.map((next) => ({ type: 'item' as const, item: next })),
      { type: 'more', collapseKey: 'ask:room-1', count: 3, action: requestAction },
    ],
    unread: 0,
    unreadIds: [],
    nextCursor: null,
  });
  const onAction = jest.fn();
  await renderScreen(onAction);

  for (let index = 0; index < actions.length; index += 1) {
    await fireEvent.press(
      await screen.findByRole('button', { name: new RegExp(`Notice ${index + 1}`) }),
    );
  }
  await fireEvent.press(
    screen.getByRole('button', { name: '3 more notifications. Open requests.' }),
  );
  expect(onAction.mock.calls.map(([action]) => action)).toEqual([...actions, requestAction]);
});

it('catches a synchronous action failure and retries without crashing the row event', async () => {
  const onAction = jest.fn().mockImplementationOnce(() => {
    throw new Error('Navigation unavailable');
  });
  await renderScreen(onAction);

  await fireEvent.press(await screen.findByRole('button', { name: /Alex asked for gloves/ }));
  expect(await screen.findByText('Notification could not open')).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByText('Navigation unavailable')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(onAction).toHaveBeenCalledTimes(2));
});

it('keeps a different row usable while a slow handoff is pending', async () => {
  const handoff = deferred<void>();
  const cameraAction: MobileNotificationAction = { kind: 'web_handoff', destination: 'camera' };
  const inventoryAction: MobileNotificationAction = {
    kind: 'native',
    destination: { screen: 'track', filter: 'inventory' },
  };
  mockedLoad.mockResolvedValueOnce({
    rows: [
      {
        type: 'item',
        item: { ...item, action: cameraAction, readAt: item.createdAt, title: 'Camera offline' },
      },
      {
        type: 'item',
        item: {
          ...item,
          id: '22222222-2222-4222-8222-222222222222',
          action: inventoryAction,
          readAt: item.createdAt,
          title: 'Soap is low',
        },
      },
    ],
    unread: 0,
    unreadIds: [],
    nextCursor: null,
  });
  const onAction = jest.fn((nextAction: MobileNotificationAction) =>
    nextAction.kind === 'web_handoff' ? handoff.promise : undefined,
  );
  await renderScreen(onAction);

  await fireEvent.press(
    await screen.findByRole('button', { name: /Camera offline.*Manage cameras on the web/ }),
  );
  expect(
    screen.getByRole('button', { name: /Camera offline.*Manage cameras on the web/ }).props
      .accessibilityState,
  ).toMatchObject({ busy: true, disabled: true });
  await fireEvent.press(screen.getByRole('button', { name: /Soap is low.*View inventory/ }));

  expect(onAction).toHaveBeenCalledWith(cameraAction);
  expect(onAction).toHaveBeenCalledWith(inventoryAction);
  handoff.resolve();
  await waitFor(() =>
    expect(
      screen.getByRole('button', { name: /Camera offline.*Manage cameras on the web/ }).props
        .accessibilityState,
    ).toMatchObject({ busy: false, disabled: false }),
  );
});

it('loads older rows explicitly and marks only the newly displayed unread page', async () => {
  const olderId = '22222222-2222-4222-8222-222222222222';
  mockedLoad
    .mockResolvedValueOnce({
      ...unreadPage,
      unread: 2,
      nextCursor: { createdAt: item.createdAt, id: item.id },
    })
    .mockResolvedValueOnce({
      rows: [{ type: 'item', item: { ...item, id: olderId, title: 'Older request' } }],
      unread: 1,
      unreadIds: [olderId],
      nextCursor: null,
    });
  await renderScreen(jest.fn());
  await waitFor(() => expect(mockedMarkRead).toHaveBeenCalledWith([ID]));

  await fireEvent.press(screen.getByRole('button', { name: 'Load older notifications' }));
  expect(await screen.findByText('Older request')).toBeTruthy();
  await waitFor(() => expect(mockedMarkRead).toHaveBeenCalledWith([olderId]));
  expect(mockedLoad).toHaveBeenLastCalledWith({
    cursor: { createdAt: item.createdAt, id: item.id },
  });
});

it('recovers a displayed backlog in read batches that never exceed the API ceiling', async () => {
  const displayedIds = Array.from(
    { length: 240 },
    (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`,
  );
  mockedLoad.mockResolvedValueOnce({
    rows: [{ type: 'item', item }],
    unread: 240,
    unreadIds: displayedIds,
    nextCursor: null,
  });
  mockedMarkRead.mockRejectedValueOnce(new Error('offline'));
  await renderScreen(jest.fn());

  expect(await screen.findByText('Notifications stayed unread')).toBeTruthy();
  expect(mockedMarkRead).toHaveBeenNthCalledWith(1, displayedIds.slice(0, 200));

  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(mockedMarkRead).toHaveBeenCalledTimes(3));
  expect(mockedMarkRead).toHaveBeenNthCalledWith(2, displayedIds.slice(0, 200));
  expect(mockedMarkRead).toHaveBeenNthCalledWith(3, displayedIds.slice(200));
  expect(mockedMarkRead.mock.calls.every(([ids]) => ids.length <= 200)).toBe(true);
});

it('always reconciles the scoped feed when the app returns to foreground', async () => {
  mockedLoad.mockResolvedValue({ rows: [], unread: 0, unreadIds: [], nextCursor: null });
  await renderScreen(jest.fn());
  await screen.findByText("You're all caught up");
  expect(mockedLoad).toHaveBeenCalledTimes(1);

  focusManager.setFocused(false);
  focusManager.setFocused(true);

  await waitFor(() => expect(mockedLoad).toHaveBeenCalledTimes(2));
});

async function renderScreen(
  onAction: (action: MobileNotificationAction) => void | Promise<void>,
  webHandoffAvailable = true,
  mutationsEnabled = true,
) {
  const queryClient = createQueryClient();
  const view = await renderWithClient(
    <NotificationsScreen
      bootstrap={bootstrap}
      mutationsEnabled={mutationsEnabled}
      onAction={onAction}
      onBack={jest.fn()}
      webHandoffAvailable={webHandoffAvailable}
    />,
    queryClient,
  );
  return { queryClient, view };
}

function createQueryClient() {
  const queryClient = new QueryClient({
    defaultOptions: {
      mutations: { gcTime: 0, retry: false },
      queries: { gcTime: 0, retry: false, staleTime: 0 },
    },
  });
  testQueryClients.add(queryClient);
  return queryClient;
}

function renderWithClient(element: React.ReactElement, queryClient: QueryClient) {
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
