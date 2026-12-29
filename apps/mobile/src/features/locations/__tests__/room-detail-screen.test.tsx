import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileInventoryItem,
  type MobileInventoryPage,
  type MobileLocationsResponse,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { createRoomItems, loadInventory } from '../../../lib/api/inventory';
import { loadLocations } from '../../../lib/api/locations';
import { loadRecountPlan } from '../../../lib/api/recount';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import { flushVirtualizedListBatches } from '../../../test/virtualized-list-act';
import {
  emptyRoom,
  ids,
  inventoryPage,
  locationsResponse,
  moveInventoryItem,
  recountPlan,
  stockedRoom,
} from '../../../test/tracking-fixtures';
import { RoomDetailScreen } from '../room-detail-screen';

jest.mock('../../../lib/api/inventory', () => ({
  createRoomItems: jest.fn(),
  loadInventory: jest.fn(),
}));
jest.mock('../../../lib/api/locations', () => ({ loadLocations: jest.fn() }));
jest.mock('../../../lib/api/recount', () => ({ loadRecountPlan: jest.fn() }));

const createRoomItemsMock = jest.mocked(createRoomItems);
const loadInventoryMock = jest.mocked(loadInventory);
const loadLocationsMock = jest.mocked(loadLocations);
const loadRecountPlanMock = jest.mocked(loadRecountPlan);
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
  loadLocationsMock.mockReset();
  loadLocationsMock.mockResolvedValue(locationsResponse);
  loadRecountPlanMock.mockReset().mockResolvedValue(recountPlan);
});

afterEach(async () => {
  await settleRoomList();
  await cleanup();
  await Promise.all([...testQueryClients].map((queryClient) => queryClient.cancelQueries()));
  await flushQueryNotificationActs();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('renders a room signal and one actionable stock badge', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);

  const rendered = await renderRoom();

  expect(await screen.findByText('Supply')).toBeTruthy();
  expect(screen.getByText('Live camera signal')).toBeTruthy();
  expect(screen.queryByText('Critical')).toBeNull();
  expect(screen.getByText('Move')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /buy now|move now|capture|assign/i })).toBeNull();
  expect(screen.queryByRole('button', { name: /Gloves/i })).toBeNull();
  expect(screen.getByLabelText('Gloves, 4 box on hand · target level 8 box, Move')).toBeTruthy();
  expect(rendered.getByTestId('room-inventory-list')).toBeTruthy();
  expect(loadInventoryMock).toHaveBeenCalledWith(
    { room: ids.room, cursor: undefined },
    { signal: expect.any(AbortSignal) },
  );
});

it('distinguishes an empty room from a stocked healthy room and reports signal presence only', async () => {
  const rooms: MobileLocationsResponse = {
    buildings: [
      {
        ...locationsResponse.buildings[0]!,
        rooms: [emptyRoom, stockedRoom],
      },
    ],
  };
  loadLocationsMock.mockResolvedValue(rooms);
  loadInventoryMock.mockResolvedValue({ items: [], nextCursor: null, total: 0 });

  await renderRoom(emptyRoom.id);

  expect(await screen.findByText('No inventory yet')).toBeTruthy();
  expect(screen.getByText('No live camera signal')).toBeTruthy();
  expect(screen.queryByText(/fully stocked/i)).toBeNull();
  expect(screen.queryByText(/camera (assigned|unassigned|offline)/i)).toBeNull();
});

it('fails closed for an invalid room without starting a network request', async () => {
  const { onBack } = await renderRoom('not-a-room-id');
  expect(screen.getByText('Invalid room link')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Back to rooms' }));
  expect(onBack).toHaveBeenCalledTimes(1);
  expect(loadLocationsMock).not.toHaveBeenCalled();
  expect(loadInventoryMock).not.toHaveBeenCalled();
});

it('shows Room not found only after a successful locations result', async () => {
  await renderRoom('99999999-9999-4999-8999-999999999999');
  expect(await screen.findByText('Room not found')).toBeTruthy();
  expect(loadInventoryMock).not.toHaveBeenCalled();
});

it('keeps a retained empty locations response in loading then offline failure, not Room not found', async () => {
  let rejectLocations: ((error: unknown) => void) | undefined;
  loadLocationsMock.mockReturnValue(
    new Promise<MobileLocationsResponse>((_resolve, reject) => {
      rejectLocations = reject;
    }),
  );

  await renderRoom('99999999-9999-4999-8999-999999999999', {
    initialLocations: { buildings: [] },
  });
  const progress = screen.getByLabelText('Loading room details');
  expect(within(progress).queryByRole('button')).toBeNull();

  await act(async () => {
    rejectLocations?.({ kind: 'offline', message: 'Locations are unavailable' });
  });

  expect(await screen.findByText("You're offline")).toBeTruthy();
  expect(screen.queryByText('Room not found')).toBeNull();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(loadInventoryMock).not.toHaveBeenCalled();
});

it('shows a typed offline locations error and retries', async () => {
  loadLocationsMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(locationsResponse);
  loadInventoryMock.mockResolvedValue(inventoryPage);

  await renderRoom();

  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await settleRoomList();
  expect(screen.getByText('Supply')).toBeTruthy();
});

it('retries a typed offline inventory error for the selected room', async () => {
  loadInventoryMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(inventoryPage);

  await renderRoom();

  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await settleRoomList();
  expect(screen.getByText('Gloves')).toBeTruthy();
  expect(loadInventoryMock).toHaveBeenLastCalledWith(
    { room: ids.room, cursor: undefined },
    { signal: expect.any(AbortSignal) },
  );
});

it('loads and retries the next page without treating it as a full-screen failure', async () => {
  const masks: MobileInventoryItem = {
    ...moveInventoryItem,
    id: '11111111-1111-4111-8111-111111111119',
    displayName: 'Masks',
    status: 'plenty',
    verdict: 'ok',
  };
  loadInventoryMock
    .mockResolvedValueOnce({ ...inventoryPage, nextCursor: 'next-page', total: 2 })
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'More items are unavailable' })
    .mockResolvedValueOnce({ items: [masks], nextCursor: null, total: 2 });

  await renderRoom();

  await screen.findByText('Gloves');
  await fireEvent.press(screen.getByRole('button', { name: 'Load more' }));
  await settleRoomList();
  expect(screen.getByText('Could not load more items')).toBeTruthy();
  expect(screen.queryByText('Room inventory may be out of date')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await settleRoomList();
  expect(screen.getByText('Masks')).toBeTruthy();
  await waitFor(() =>
    expect(loadInventoryMock.mock.calls.map(([query]) => query.cursor)).toEqual([
      undefined,
      'next-page',
      'next-page',
    ]),
  );
});

it('retains an empty cached inventory error without showing an empty state or load-more control', async () => {
  loadInventoryMock.mockRejectedValue({ kind: 'offline', message: 'Inventory is unavailable' });

  await renderRoom(ids.room, {
    initialInventoryPage: { items: [], nextCursor: 'next-page', total: 0 },
  });

  expect(await screen.findByText("You're offline")).toBeTruthy();
  expect(screen.queryByText('Nothing tracked in this room')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

it('retains cached inventory rows during a base refresh failure with one refetch retry', async () => {
  loadInventoryMock.mockRejectedValue({
    kind: 'server',
    status: 503,
    message: 'Inventory is unavailable',
  });

  await renderRoom(ids.room, {
    initialInventoryPage: { ...inventoryPage, nextCursor: 'next-page' },
  });

  expect(await screen.findByText('Gloves')).toBeTruthy();
  expect(await screen.findByText('Room inventory may be out of date')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

type RenderOptions = Readonly<{
  onCountRoom?: jest.Mock;
  bootstrap?: ReadyMobileBootstrap;
  initialInventoryPage?: MobileInventoryPage;
  initialLocations?: MobileLocationsResponse;
}>;

async function renderRoom(roomId: string = ids.room, options: RenderOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onBack = jest.fn();
  testQueryClients.add(queryClient);
  const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };
  if (options.initialLocations !== undefined) {
    queryClient.setQueryData(mobileProductQueryKey(scope, 'locations'), options.initialLocations);
  }
  if (options.initialInventoryPage !== undefined) {
    queryClient.setQueryData(mobileProductQueryKey(scope, 'inventory', { room: roomId }), {
      pageParams: [undefined],
      pages: [options.initialInventoryPage],
    });
  }
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const rendered = await render(
    <RoomDetailScreen
      bootstrap={options.bootstrap ?? bootstrap}
      onBack={onBack}
      onCountRoom={options.onCountRoom}
      roomId={roomId}
    />,
    { wrapper: Wrapper },
  );
  await settleRoomList();
  if (rendered.queryByTestId('room-inventory-list') !== null) {
    await settleRoomList();
  }
  return { ...rendered, onBack };
}

async function settleRoomList(): Promise<void> {
  await flushQueryNotificationActs();
  await flushVirtualizedListBatches();
}

const captureBootstrap: ReadyMobileBootstrap = {
  ...bootstrap,
  capabilities: { ...bootstrap.capabilities, onboarding_capture: true },
};

// The room-scoped add entry: gated on the item-create capability, absent on
// reserved rooms (staging areas the product nudges people to EMPTY), and
// writing through createRoomItems under the form's replay key (the form holds
// it stable across retries — see typed-items-form.test).
it('adds typed items to this room through the create seam when capture is enabled', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  createRoomItemsMock.mockResolvedValue({ lines_applied: 1, item_ids: [ids.item] });

  await renderRoom(ids.room, { bootstrap: captureBootstrap });

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Add items to this room' }));
  });
  await fireEvent.press(screen.getByRole('button', { name: 'Type items instead' }));
  await fireEvent.changeText(screen.getByLabelText('Item 1 name'), 'Canned soup');
  await fireEvent.changeText(screen.getByLabelText('Item 1 quantity'), '12');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save 1 item' }));
  });

  expect(createRoomItemsMock).toHaveBeenCalledWith({
    roomId: ids.room,
    lines: [{ display_name: 'Canned soup', quantity: 12 }],
    requestKey: expect.stringMatching(/^typed-items-/),
  });
  // The panel collapses after a save — the refreshed list is the confirmation.
  expect(screen.queryByLabelText('Item 1 name')).toBeNull();
  await settleRoomList();
});

it('offers no add entry without the capability or on a reserved room', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);

  await renderRoom();
  expect(screen.queryByRole('button', { name: 'Add items to this room' })).toBeNull();
  await cleanup();

  const reserved: MobileLocationsResponse = {
    buildings: [
      {
        ...locationsResponse.buildings[0]!,
        rooms: [
          { ...locationsResponse.buildings[0]!.rooms[0]!, reservedKind: 'receiving' as const },
        ],
      },
    ],
  };
  loadLocationsMock.mockResolvedValue(reserved);
  await renderRoom(ids.room, { bootstrap: captureBootstrap });
  expect(screen.queryByRole('button', { name: 'Add items to this room' })).toBeNull();
});

// The recount entry (spec C2): the freshness line reads from the same plan the
// recount walks, and "Count this room" opens the stepper on this room only.
// Both need atomic_scan_commit; reserved rooms are never counted.
const countingBootstrap: ReadyMobileBootstrap = {
  ...bootstrap,
  capabilities: { ...bootstrap.capabilities, atomic_scan_commit: true },
};

it('shows how fresh the last count is and counts this one room', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  const onCountRoom = jest.fn();

  await renderRoom(ids.room, { bootstrap: countingBootstrap, onCountRoom });

  expect(await screen.findByText('Never counted')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Review room accuracy' }));
  expect(onCountRoom).toHaveBeenCalledWith(ids.room, 'review');
  expect(loadRecountPlanMock).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
});

it('pairs the freshness label with what the last count found', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);

  await renderRoom(stockedRoom.id, { bootstrap: countingBootstrap, onCountRoom: jest.fn() });

  expect(await screen.findByText('Counted 2 days ago · Last count matched')).toBeTruthy();
});

it('offers no count on a reserved room or when the phone cannot save one', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  await renderRoom(ids.room, { onCountRoom: jest.fn() });
  expect(await screen.findByText('Supply')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Review room accuracy' })).toBeNull();
  expect(screen.queryByText('Never counted')).toBeNull();
  expect(loadRecountPlanMock).not.toHaveBeenCalled();
  await cleanup();

  const reserved: MobileLocationsResponse = {
    buildings: [
      {
        ...locationsResponse.buildings[0]!,
        rooms: [
          { ...locationsResponse.buildings[0]!.rooms[0]!, reservedKind: 'unassigned' as const },
        ],
      },
    ],
  };
  loadLocationsMock.mockResolvedValue(reserved);
  loadRecountPlanMock.mockResolvedValue({ ...recountPlan, rooms: [] });
  await renderRoom(ids.room, { bootstrap: countingBootstrap, onCountRoom: jest.fn() });
  expect(await screen.findByText('Unassigned room')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Review room accuracy' })).toBeNull();
});
