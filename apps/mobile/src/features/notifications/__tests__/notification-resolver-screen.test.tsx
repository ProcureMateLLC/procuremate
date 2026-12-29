import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileNotificationAction,
  type MobileNotificationsPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadNotificationDetail, markNotificationsRead } from '../../../lib/api/notifications';
import { mobileProductQueryKey } from '../../../lib/query/query-key';
import { NotificationResolverScreen } from '../notification-resolver-screen';

jest.mock('../../../lib/api/notifications', () => ({
  ...jest.requireActual('../../../lib/api/notifications'),
  loadNotificationDetail: jest.fn(),
  markNotificationsRead: jest.fn(),
}));

const mockedLoad = jest.mocked(loadNotificationDetail);
const mockedMarkRead = jest.mocked(markNotificationsRead);
const testQueryClients = new Set<QueryClient>();
const ID = '11111111-1111-4111-8111-111111111111';
const action: MobileNotificationAction = {
  kind: 'native',
  destination: { screen: 'track', filter: 'inventory' },
};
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
const detail = {
  item: {
    id: ID,
    kind: 'low_stock' as const,
    title: '1 item is running low',
    context: null,
    createdAt: '2026-08-01T12:00:00.000Z',
    readAt: null,
    action,
  },
};

beforeEach(() => {
  jest.clearAllMocks();
  mockedLoad.mockResolvedValue(detail);
  mockedMarkRead.mockResolvedValue({ updated: 1 });
});

afterEach(() => {
  for (const queryClient of testQueryClients) {
    queryClient.clear();
  }
  testQueryClients.clear();
});

it('rejects an invalid route id without IO', async () => {
  await renderResolver('not-a-uuid', jest.fn());

  expect(screen.getByText('Notification unavailable')).toBeTruthy();
  expect(mockedLoad).not.toHaveBeenCalled();
});

it('loads the exact source record, marks it read, and resolves its typed action', async () => {
  const onResolve = jest.fn();
  const { onBack } = await renderResolver(ID, onResolve);

  const progress = screen.getByLabelText('Opening notification');
  expect(within(progress).queryByRole('button')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Back to notifications' }));
  expect(onBack).toHaveBeenCalledTimes(1);
  await waitFor(() => expect(onResolve).toHaveBeenCalledWith(action));
  expect(mockedLoad).toHaveBeenCalledWith(ID, { signal: expect.any(AbortSignal) });
  expect(mockedMarkRead).toHaveBeenCalledWith([ID]);
});

it('resolves a native offline-cached action without attempting a mark-read write', async () => {
  const onResolve = jest.fn();
  await renderResolver(ID, onResolve, undefined, true, false);

  await waitFor(() => expect(onResolve).toHaveBeenCalledWith(action));
  expect(mockedMarkRead).not.toHaveBeenCalled();
});

it('does not block the source action when mark-read fails', async () => {
  mockedMarkRead.mockRejectedValueOnce(new Error('offline'));
  const onResolve = jest.fn();
  const page: MobileNotificationsPage = {
    rows: [{ type: 'item', item: detail.item }],
    unread: 1,
    unreadIds: [ID],
    nextCursor: null,
  };
  const { queryClient } = await renderResolver(ID, onResolve, page);

  await waitFor(() => expect(onResolve).toHaveBeenCalledWith(action));
  await waitFor(() =>
    expect(
      queryClient.getQueryData<MobileNotificationsPage>(
        mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'notifications'),
      ),
    ).toEqual(page),
  );
});

it('marks a web notification read but does not resolve it without an online capable session', async () => {
  const webAction: MobileNotificationAction = { kind: 'web_handoff', destination: 'camera' };
  mockedLoad.mockResolvedValueOnce({
    item: { ...detail.item, action: webAction, kind: 'camera_offline', title: 'Camera offline' },
  });
  const onResolve = jest.fn();
  await renderResolver(ID, onResolve, undefined, false);

  expect(await screen.findByText('Camera action unavailable')).toBeTruthy();
  expect(screen.getByText('Open this notification from an online manager session.')).toBeTruthy();
  expect(mockedMarkRead).toHaveBeenCalledWith([ID]);
  expect(onResolve).not.toHaveBeenCalled();
});

it('resolves a blocked web notification once the session becomes online and capable', async () => {
  const webAction: MobileNotificationAction = { kind: 'web_handoff', destination: 'camera' };
  mockedLoad.mockResolvedValueOnce({
    item: { ...detail.item, action: webAction, kind: 'camera_offline', title: 'Camera offline' },
  });
  const onResolve = jest.fn();
  const { onBack, view } = await renderResolver(ID, onResolve, undefined, false);
  await screen.findByText('Camera action unavailable');

  await view.rerender(
    <NotificationResolverScreen
      bootstrap={bootstrap}
      mutationsEnabled
      notificationId={ID}
      onBack={onBack}
      onResolve={onResolve}
      webHandoffAvailable
    />,
  );

  await waitFor(() => expect(onResolve).toHaveBeenCalledWith(webAction));
  expect(mockedMarkRead).toHaveBeenCalledTimes(1);
});

it('shows a safe unavailable state for missing or foreign records', async () => {
  mockedLoad.mockRejectedValueOnce({ kind: 'not_found', status: 404, message: 'Not found' });
  await renderResolver(ID, jest.fn());

  expect(await screen.findByText('Notification unavailable')).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByText('It may have expired or is not visible in this workspace.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('offers one retry when opening the projected action fails', async () => {
  const onResolve = jest
    .fn()
    .mockImplementationOnce(() => {
      throw new Error('Browser unavailable');
    })
    .mockResolvedValueOnce(undefined);
  await renderResolver(ID, onResolve);

  expect(await screen.findByText('Notification could not open')).toBeTruthy();
  expect(screen.getByRole('alert')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.getByText('Browser unavailable')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(2));
});

it('resolves consecutive exact route ids when Expo reuses the route component', async () => {
  const secondId = '22222222-2222-4222-8222-222222222222';
  mockedLoad.mockImplementation(async (notificationId) => ({
    item: { ...detail.item, id: notificationId, title: `Notice ${notificationId}` },
  }));
  const onResolve = jest.fn();
  const { view } = await renderResolver(ID, onResolve);
  await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(1));

  await view.rerender(
    <NotificationResolverScreen
      bootstrap={bootstrap}
      mutationsEnabled
      notificationId={secondId}
      onBack={jest.fn()}
      onResolve={onResolve}
      webHandoffAvailable
    />,
  );

  await waitFor(() => expect(onResolve).toHaveBeenCalledTimes(2));
  expect(mockedLoad).toHaveBeenCalledWith(secondId, { signal: expect.any(AbortSignal) });
});

async function renderResolver(
  notificationId: string,
  onResolve: (action: MobileNotificationAction) => void | Promise<void>,
  initialPage?: MobileNotificationsPage,
  webHandoffAvailable = true,
  mutationsEnabled = true,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onBack = jest.fn();
  testQueryClients.add(queryClient);
  if (initialPage !== undefined) {
    queryClient.setQueryData(
      mobileProductQueryKey(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        'notifications',
      ),
      initialPage,
    );
  }
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(
    <NotificationResolverScreen
      bootstrap={bootstrap}
      mutationsEnabled={mutationsEnabled}
      notificationId={notificationId}
      onBack={onBack}
      onResolve={onResolve}
      webHandoffAvailable={webHandoffAvailable}
    />,
    { wrapper: Wrapper },
  );
  return { onBack, queryClient, view };
}
