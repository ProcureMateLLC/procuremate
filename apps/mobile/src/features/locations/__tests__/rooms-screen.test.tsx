import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileLocationsResponse,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadLocations } from '../../../lib/api/locations';
import { loadRecountPlan } from '../../../lib/api/recount';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import { emptyRoom, ids, locationsResponse, recountPlan } from '../../../test/tracking-fixtures';
import { flushVirtualizedListBatches } from '../../../test/virtualized-list-act';
import { RoomsScreen } from '../rooms-screen';

jest.mock('../../../lib/api/locations', () => ({ loadLocations: jest.fn() }));
jest.mock('../../../lib/api/recount', () => ({ loadRecountPlan: jest.fn() }));

const loadLocationsMock = jest.mocked(loadLocations);
const loadRecountPlanMock = jest.mocked(loadRecountPlan);
const testQueryClients = new Set<QueryClient>();
let latestQueryClient: QueryClient | undefined;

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
  loadLocationsMock.mockReset();
  loadRecountPlanMock.mockReset().mockResolvedValue(recountPlan);
});

afterEach(async () => {
  await settleRoomsList();
  await cleanup();
  await Promise.all([...testQueryClients].map((queryClient) => queryClient.cancelQueries()));
  await flushQueryNotificationActs();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('groups rooms by building with server-owned attention and camera signal copy', async () => {
  loadLocationsMock.mockResolvedValue(locationsResponse);
  const onRoomPress = jest.fn();

  const rendered = await renderRooms({ onRoomPress });

  expect(await screen.findAllByText('Main Building')).toBeTruthy();
  expect(screen.getByText('Supply')).toBeTruthy();
  expect(screen.getAllByText('1 move')).not.toHaveLength(0);
  expect(screen.getAllByText('Live camera signal')).not.toHaveLength(0);
  expect(screen.getByText('No live camera signal')).toBeTruthy();
  expect(screen.queryByText(/fully stocked/i)).toBeNull();
  await fireEvent.press(
    screen.getByRole('button', { name: /Supply.*1 move.*Live camera signal/i }),
  );
  expect(onRoomPress).toHaveBeenCalledWith(ids.room);
  expect(loadLocationsMock).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
  expect(screen.queryByRole('button', { name: /capture|assign|add building/i })).toBeNull();
  expect(rendered.getByTestId('rooms-list')).toBeTruthy();
});

it('keeps reserved rooms visible without implying a camera control', async () => {
  const reservedLocations: MobileLocationsResponse = {
    buildings: [
      {
        ...locationsResponse.buildings[0]!,
        rooms: [
          {
            ...emptyRoom,
            name: 'Unassigned',
            reservedKind: 'unassigned',
            canCapture: false,
          },
        ],
      },
    ],
  };
  loadLocationsMock.mockResolvedValue(reservedLocations);
  const onRoomPress = jest.fn();

  await renderRooms({ onRoomPress });

  expect(await screen.findByText('Unassigned')).toBeTruthy();
  expect(screen.getByText('Unassigned room')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: /Unassigned.*Unassigned room/i }));
  expect(onRoomPress).toHaveBeenCalledWith(emptyRoom.id);
  expect(screen.queryByText(/camera (assigned|unassigned|offline)/i)).toBeNull();
});

it('renders a loading shell and an empty buildings state', async () => {
  loadLocationsMock.mockReturnValue(new Promise<MobileLocationsResponse>(() => undefined));

  const loading = await renderRooms();
  expect(screen.getByLabelText('Loading rooms')).toBeTruthy();
  await loading.unmount();
  await settleRoomsList();

  loadLocationsMock.mockReset();
  loadLocationsMock.mockResolvedValue({ buildings: [] });
  await renderRooms();
  expect(await screen.findByText('No rooms yet')).toBeTruthy();
});

it('renders a typed offline error with a retry action', async () => {
  loadLocationsMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(locationsResponse);

  await renderRooms();

  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await settleRoomsList();
  expect(screen.getByText('Supply')).toBeTruthy();
});

it('keeps last-known rooms visible and marked stale when refresh fails', async () => {
  loadLocationsMock
    .mockResolvedValueOnce(locationsResponse)
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Rooms are unavailable' });

  await renderRooms();
  const queryClient = latestQueryClient;
  if (queryClient === undefined) throw new Error('Expected a query client');
  expect(await screen.findByText('Supply')).toBeTruthy();

  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: mobileProductQueryKey(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        'locations',
      ),
    });
  });
  await settleRoomsList();

  expect(screen.getByText('Supply')).toBeTruthy();
  expect(screen.getByText('Rooms may be out of date')).toBeTruthy();
  expect(screen.getByText('Rooms are unavailable')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

it('suppresses the empty state when retained empty locations become offline', async () => {
  loadLocationsMock
    .mockResolvedValueOnce({ buildings: [] })
    .mockRejectedValueOnce({ kind: 'offline', message: 'Locations are unavailable' });

  await renderRooms();
  expect(await screen.findByText('No rooms yet')).toBeTruthy();
  const queryClient = latestQueryClient;
  if (queryClient === undefined) throw new Error('Expected a query client');

  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: mobileProductQueryKey(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        'locations',
      ),
    });
  });
  await settleRoomsList();

  expect(screen.getByText("You're offline")).toBeTruthy();
  expect(screen.queryByText('No rooms yet')).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

// The recount nudge (spec C2): above the list only while the server's plan
// suggests rooms and the phone can save a count; the healthy state stays calm.
const countingBootstrap: ReadyMobileBootstrap = {
  ...bootstrap,
  capabilities: { ...bootstrap.capabilities, atomic_scan_commit: true },
};

it('asks for a count above the list when the plan suggests rooms', async () => {
  loadLocationsMock.mockResolvedValue(locationsResponse);
  const onCountRooms = jest.fn();

  await renderRooms({ bootstrap: countingBootstrap, onCountRooms });

  expect(await screen.findByText('1 room needs a count')).toBeTruthy();
  expect(screen.getByText('Confirm what is on the shelves before it drifts.')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Count rooms' }));
  expect(onCountRooms).toHaveBeenCalledTimes(1);
  expect(loadRecountPlanMock).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
});

it('uses the plural when several rooms are suggested', async () => {
  loadLocationsMock.mockResolvedValue(locationsResponse);
  loadRecountPlanMock.mockResolvedValue({
    ...recountPlan,
    rooms: recountPlan.rooms.map((room) => ({ ...room, suggested: true })),
  });

  await renderRooms({ bootstrap: countingBootstrap });

  expect(await screen.findByText('2 rooms need a count')).toBeTruthy();
});

it('stays calm when nothing is suggested, the plan fails, or the phone cannot save a count', async () => {
  loadLocationsMock.mockResolvedValue(locationsResponse);
  loadRecountPlanMock.mockResolvedValue({
    ...recountPlan,
    rooms: recountPlan.rooms.map((room) => ({ ...room, suggested: false })),
  });
  await renderRooms({ bootstrap: countingBootstrap });
  expect(await screen.findByText('Supply')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Count rooms' })).toBeNull();
  await cleanup();

  loadRecountPlanMock.mockRejectedValue({ kind: 'server', status: 503, message: 'Unavailable' });
  await renderRooms({ bootstrap: countingBootstrap });
  expect(await screen.findByText('Supply')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Count rooms' })).toBeNull();
  await cleanup();

  loadRecountPlanMock.mockReset().mockResolvedValue(recountPlan);
  await renderRooms();
  expect(await screen.findByText('Supply')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Count rooms' })).toBeNull();
  expect(loadRecountPlanMock).not.toHaveBeenCalled();
});

type RenderOptions = Readonly<{
  bootstrap?: ReadyMobileBootstrap;
  onCountRooms?: jest.Mock;
  onRoomPress?: jest.Mock;
}>;

async function renderRooms({
  bootstrap: renderedBootstrap = bootstrap,
  onCountRooms = jest.fn(),
  onRoomPress = jest.fn(),
}: RenderOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const output = render(
    <RoomsScreen
      bootstrap={renderedBootstrap}
      onCountRooms={onCountRooms}
      onRoomPress={onRoomPress}
    />,
    { wrapper: Wrapper },
  );
  latestQueryClient = queryClient;
  await settleRoomsList();
  return output;
}

async function settleRoomsList(): Promise<void> {
  await flushQueryNotificationActs();
  await flushVirtualizedListBatches();
}
