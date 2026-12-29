import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileLocationsResponse,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadInventory } from '../../../lib/api/inventory';
import { loadLocations } from '../../../lib/api/locations';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import { inventoryPage, locationsResponse } from '../../../test/tracking-fixtures';
import { TrackScreen } from '../track-screen';

const mockReplace = jest.fn();
const mockSetParams = jest.fn();
const mockPush = jest.fn();
const mockDismissTo = jest.fn();
// The Track stack as the forward sees it: `index` alone on a first arrival,
// with a Review screen already beneath it on a repeat summons.
let mockTrackStackRoutes: readonly Readonly<{ name: string }>[] = [{ name: 'index' }];

jest.mock('expo-router', () => ({
  useNavigation: () => ({ getState: () => ({ routes: mockTrackStackRoutes }) }),
  useRouter: () => ({
    dismissTo: mockDismissTo,
    push: mockPush,
    replace: mockReplace,
    setParams: mockSetParams,
  }),
}));

jest.mock('../../../lib/api/inventory', () => ({
  loadInventory: jest.fn(),
  loadItemDetail: jest.fn(),
}));
jest.mock('../../../lib/api/locations', () => ({ loadLocations: jest.fn() }));

const loadInventoryMock = jest.mocked(loadInventory);
const loadLocationsMock = jest.mocked(loadLocations);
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
  mockReplace.mockReset();
  mockSetParams.mockReset();
  mockPush.mockReset();
  mockDismissTo.mockReset();
  mockTrackStackRoutes = [{ name: 'index' }];
  loadInventoryMock.mockReset().mockResolvedValue(inventoryPage);
  loadLocationsMock.mockReset().mockResolvedValue(locationsResponse);
});

afterEach(async () => {
  await cleanup();
  await Promise.all([...testQueryClients].map((queryClient) => queryClient.cancelQueries()));
  await flushQueryNotificationActs();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('composes Inventory from strict URL filters and the complete shared locations response', async () => {
  await renderTrack({ tab: 'inventory' });
  await screen.findByText('Gloves');

  await fireEvent.press(await screen.findByRole('button', { name: 'More filters' }));
  expect(await screen.findByRole('button', { name: 'Room, Empty Closet' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Room, Stocked Closet' })).toBeEnabled();
  expect(loadLocationsMock).toHaveBeenCalledTimes(1);
  expect(loadLocationsMock).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
  expect(loadInventoryMock).toHaveBeenCalledWith(
    { cursor: undefined },
    {
      signal: expect.any(AbortSignal),
    },
  );
  expect(
    within(screen.getByRole('tab', { name: 'Inventory' })).getByText('Inventory').props
      .numberOfLines,
  ).toBeUndefined();

  await fireEvent.press(screen.getByRole('tab', { name: 'Rooms' }));
  expect(mockSetParams).toHaveBeenCalledWith(
    expect.objectContaining({ tab: 'rooms', q: undefined, room: undefined }),
  );
  expect(mockReplace).not.toHaveBeenCalled();
});

it('gets filter choices from every building and room, not the current inventory page', async () => {
  const remoteRoomId = '99999999-9999-4999-8999-999999999999';
  const allLocations: MobileLocationsResponse = {
    buildings: [
      ...locationsResponse.buildings,
      {
        ...locationsResponse.buildings[0]!,
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        name: 'Remote Warehouse',
        rooms: [
          {
            ...locationsResponse.buildings[0]!.rooms[0]!,
            id: remoteRoomId,
            buildingId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
            name: 'Remote Closet',
          },
        ],
      },
    ],
  };
  loadLocationsMock.mockResolvedValue(allLocations);

  await renderTrack({ tab: 'inventory' });

  await fireEvent.press(await screen.findByRole('button', { name: 'More filters' }));
  expect(await screen.findByRole('button', { name: 'Building, Remote Warehouse' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Room, Remote Closet' })).toBeEnabled();
});

it('uses the established offline state when Track location filters cannot connect', async () => {
  loadLocationsMock.mockRejectedValue({ kind: 'offline', message: 'You appear to be offline' });

  await renderTrack({ tab: 'inventory' });

  expect(await screen.findByRole('header', { name: "You're offline" })).toBeTruthy();
  expect(screen.getByText('Reconnect to load room filters, then try again.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

it('removes Inventory-only filters when changing tabs', async () => {
  await renderTrack({
    tab: 'inventory',
    q: 'gloves',
    building: '33333333-3333-4333-8333-333333333333',
    room: '44444444-4444-4444-8444-444444444444',
    status: 'running_low',
    verdict: 'move',
    review: 'needs_review',
  });
  await screen.findByText('Gloves');

  await fireEvent.press(screen.getByRole('tab', { name: 'Rooms' }));

  expect(mockSetParams).toHaveBeenCalledWith(
    expect.objectContaining({
      tab: 'rooms',
      q: undefined,
      building: undefined,
      room: undefined,
      status: undefined,
      verdict: undefined,
      review: undefined,
    }),
  );
});

it('serializes Inventory filter changes back to the URL without local mirror state', async () => {
  await renderTrack({ tab: 'inventory', verdict: 'move' });
  await screen.findByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Review, Needs review' }));

  expect(mockSetParams).toHaveBeenCalledWith(
    expect.objectContaining({ tab: 'inventory', verdict: 'move', review: 'needs_review' }),
  );
});

it('opens item and room routes without exposing dead Buy or Move CTAs', async () => {
  const inventory = await renderTrack({ tab: 'inventory' });
  await screen.findByText('Gloves');
  await fireEvent.press(screen.getByRole('button', { name: /Gloves.*Move/i }));
  expect(mockPush).toHaveBeenCalledWith('/track/item/11111111-1111-4111-8111-111111111111');
  expect(screen.queryByRole('button', { name: /buy now|move now/i })).toBeNull();
  await inventory.unmount();

  const rooms = await renderTrack({ tab: 'rooms' });
  await fireEvent.press(
    await screen.findByRole('button', { name: /Supply.*1 move.*Live camera signal/i }),
  );
  expect(mockPush).toHaveBeenCalledWith('/track/room/44444444-4444-4444-8444-444444444444');
  await rooms.unmount();
});

it('lands a needs_review deep link on the inventory list rather than a dead tab', async () => {
  await renderTrack({ tab: 'needs_review' });

  await screen.findByText('Gloves');
  expect(screen.queryByRole('tab', { name: 'Needs review' })).toBeNull();
  expect(loadInventoryMock).toHaveBeenCalledWith(
    { review: 'needs_review', cursor: undefined },
    { signal: expect.any(AbortSignal) },
  );
});

// A needs-review push summons the person here; the summons must come with a
// way to answer. Deciding stays the web's job while review_decision is off,
// so the banner bridges there — and degrades to an explanation (no button)
// when the hand-off is unavailable rather than offering a press that fails.
it('offers the web review hand-off from the needs_review list, or explains its absence', async () => {
  const onOpenReviewHandoff = jest.fn().mockResolvedValue(undefined);
  const withHandoff = await renderTrack({ tab: 'needs_review' }, { onOpenReviewHandoff });
  await screen.findByText('Gloves');
  await fireEvent.press(screen.getByRole('button', { name: 'Review on the web' }));
  expect(onOpenReviewHandoff).toHaveBeenCalledTimes(1);
  expect(mockReplace).not.toHaveBeenCalled();
  await withHandoff.unmount();

  await renderTrack({ tab: 'needs_review' });
  await screen.findByText('Gloves');
  expect(screen.queryByRole('button', { name: 'Review on the web' })).toBeNull();
  expect(screen.getByText(/Deciding them happens on the web — reconnect/)).toBeTruthy();
  expect(mockReplace).not.toHaveBeenCalled();
});

// With review_decision on, the same summons (push, Today card, deep link)
// goes straight to the phone's own Review screen: one replace, nothing to tap
// through, and no hand-off panel — the server keeps sending the Track
// destination so an older build still lands on the list above.
it('forwards a needs_review arrival to the native Review screen when deciding is on', async () => {
  const onOpenReviewHandoff = jest.fn().mockResolvedValue(undefined);
  const deciding = {
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, review_decision: true, web_handoff: true },
  } as const satisfies MobileBootstrap;

  const queryClient = newQueryClient();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  await renderTrack(
    { tab: 'needs_review' },
    { bootstrap: deciding, onOpenReviewHandoff },
    queryClient,
  );

  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/track/review'));
  await flushQueryNotificationActs();
  expect(mockReplace).toHaveBeenCalledTimes(1);
  expect(mockDismissTo).not.toHaveBeenCalled();
  // A Review screen remounted within the query client's stale window would
  // render the cached page, so the forward refreshes the review family before
  // replacing — the record the person was summoned for must be on the list.
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: ['mobile', 'product', 'user-1', 'org-1', 'review'],
  });
  expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(
    mockReplace.mock.invocationCallOrder[0]!,
  );
  expect(screen.queryByRole('header', { name: 'Needs review' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Review on the web' })).toBeNull();
  expect(screen.queryByRole('tablist', { name: 'Track views' })).toBeNull();
  expect(screen.queryByText('Gloves')).toBeNull();
  expect(loadInventoryMock).not.toHaveBeenCalled();
  expect(onOpenReviewHandoff).not.toHaveBeenCalled();
});

// After a forward the Track stack is [review] with no `index` underneath. A
// second summons that lands while another tab is focused (a Today card from
// Home, another push tap) pushes a fresh `index` on top of that Review screen;
// replacing it would stack a second Review screen, and "Back to Track" would
// then land on the first one. The forward instead dismisses back to the Review
// screen already there, so there is only ever one. That screen was mounted
// before this summons, and its queue does not refetch on focus — so the
// forward refreshes the review family first, or the new record it was
// summoned for would not be on the list it reveals.
it('returns to the Review screen already on the stack instead of stacking a second one', async () => {
  const deciding = {
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, review_decision: true },
  } as const satisfies MobileBootstrap;
  mockTrackStackRoutes = [{ name: 'review/index' }, { name: 'index' }];

  const queryClient = newQueryClient();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  await renderTrack({ tab: 'needs_review' }, { bootstrap: deciding }, queryClient);

  await waitFor(() => expect(mockDismissTo).toHaveBeenCalledWith('/track/review'));
  await flushQueryNotificationActs();
  expect(mockDismissTo).toHaveBeenCalledTimes(1);
  expect(mockReplace).not.toHaveBeenCalled();
  expect(mockPush).not.toHaveBeenCalled();
  expect(invalidate).toHaveBeenCalledWith({
    queryKey: ['mobile', 'product', 'user-1', 'org-1', 'review'],
  });
  expect(invalidate.mock.invocationCallOrder[0]).toBeLessThan(
    mockDismissTo.mock.invocationCallOrder[0]!,
  );
  expect(screen.queryByRole('header', { name: 'Needs review' })).toBeNull();
  expect(screen.queryByRole('tablist', { name: 'Track views' })).toBeNull();
  expect(loadInventoryMock).not.toHaveBeenCalled();
});

it('still forwards with a replace when the stack holds other screens but no Review', async () => {
  const deciding = {
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, review_decision: true },
  } as const satisfies MobileBootstrap;
  mockTrackStackRoutes = [{ name: 'item/[id]' }, { name: 'index' }];

  await renderTrack({ tab: 'needs_review' }, { bootstrap: deciding });

  await waitFor(() => expect(mockReplace).toHaveBeenCalledWith('/track/review'));
  await flushQueryNotificationActs();
  expect(mockReplace).toHaveBeenCalledTimes(1);
  expect(mockDismissTo).not.toHaveBeenCalled();
});

it('keeps the inventory and rooms tabs on the phone when deciding is on', async () => {
  const deciding = {
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, review_decision: true },
  } as const satisfies MobileBootstrap;

  await renderTrack({ tab: 'inventory' }, { bootstrap: deciding });

  await screen.findByText('Gloves');
  expect(mockReplace).not.toHaveBeenCalled();
});

it('shares the exact user and organization locations query across Inventory and Rooms', async () => {
  const { rerenderTrack } = await renderTrack({ tab: 'inventory' });
  await screen.findByText('Gloves');

  await rerenderTrack({ tab: 'rooms' });
  await screen.findAllByText('Main Building');

  await waitFor(() => expect(loadLocationsMock).toHaveBeenCalledTimes(1));
});

function newQueryClient() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  return queryClient;
}

async function renderTrack(
  params: React.ComponentProps<typeof TrackScreen>['params'],
  extra: Partial<React.ComponentProps<typeof TrackScreen>> = {},
  queryClient = newQueryClient(),
) {
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const output = await render(<TrackScreen bootstrap={bootstrap} params={params} {...extra} />, {
    wrapper: Wrapper,
  });
  return {
    ...output,
    rerenderTrack: (nextParams: React.ComponentProps<typeof TrackScreen>['params']) =>
      output.rerender(<TrackScreen bootstrap={bootstrap} params={nextParams} {...extra} />),
  };
}
