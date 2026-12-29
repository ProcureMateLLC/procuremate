import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import RecountRoute from '../../../../app/(tabs)/track/recount';
import { loadInventory } from '../../../lib/api/inventory';
import { loadRecountPlan } from '../../../lib/api/recount';
import { commitScanCount } from '../../../lib/api/scan';
import { toRouterHref } from '../../../lib/navigation/destination';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import { ids, inventoryPage, recountPlan } from '../../../test/tracking-fixtures';
jest.mock('../shelf-capture', () => ({ ShelfCapture: () => null }));

let mockParams: Record<string, string | string[] | undefined> = {};
const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockBack = jest.fn();
const mockCanDismiss = jest.fn(() => false);

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({
    back: mockBack,
    canDismiss: mockCanDismiss,
    push: mockPush,
    replace: mockReplace,
  }),
}));

let mockSessionState: Readonly<{ status: string; bootstrap?: MobileBootstrap }>;
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockSessionState }),
}));

jest.mock('../../../lib/api/inventory', () => ({ loadInventory: jest.fn() }));
jest.mock('../../../lib/api/recount', () => ({ loadRecountPlan: jest.fn() }));
jest.mock('../../../lib/api/scan', () => ({ commitScanCount: jest.fn() }));

const loadInventoryMock = jest.mocked(loadInventory);
const loadRecountPlanMock = jest.mocked(loadRecountPlan);
const commitScanCountMock = jest.mocked(commitScanCount);
const testQueryClients = new Set<QueryClient>();
const toRooms = { pathname: '/track', params: { tab: 'rooms' } };

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'homeless_shelter' },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: true,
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
  mockParams = {};
  mockSessionState = { status: 'ready', bootstrap };
  mockBack.mockReset();
  mockCanDismiss.mockReset().mockReturnValue(false);
  mockReplace.mockReset();
  mockPush.mockReset();
  loadInventoryMock.mockReset().mockResolvedValue(inventoryPage);
  loadRecountPlanMock.mockReset().mockResolvedValue(recountPlan);
  commitScanCountMock.mockReset();
});

afterEach(async () => {
  await flushQueryNotificationActs();
  await cleanup();
  await Promise.all([...testQueryClients].map((queryClient) => queryClient.cancelQueries()));
  await flushQueryNotificationActs();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('is where the Today count card lands', () => {
  expect(toRouterHref({ screen: 'recount' })).toEqual({ pathname: '/track/recount' });
});

it('walks the whole plan without a room param and lands on Track Rooms when done', async () => {
  await renderRoute();

  expect(await screen.findByText('Room 1 of 2 · Supply')).toBeTruthy();
  await screen.findByLabelText('Gloves count');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Skip this room' }));
  });
  await screen.findByLabelText('Gloves count');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Skip this room' }));
  });

  expect(mockReplace).toHaveBeenCalledWith(toRooms);
});

it('counts the one room a room param names', async () => {
  mockParams = { room: ids.room };

  await renderRoute();

  expect(await screen.findByText('Room 1 of 1 · Supply')).toBeTruthy();
  expect(screen.queryByText('Stocked Closet')).toBeNull();
});

it('reviews every existing count before confirming it through the same retry-safe commit', async () => {
  mockParams = { room: ids.room, mode: 'review' };
  commitScanCountMock.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({
    commit_id: 'commit-1',
    room_id: ids.room,
    line_count: 1,
    applied: [],
    replayed: true,
  });
  await renderRoute();
  await screen.findByRole('button', { name: 'Yes, counts are accurate' });
  expect(commitScanCountMock).not.toHaveBeenCalled();
  expect(screen.queryByLabelText('Gloves count')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Yes, counts are accurate' }));
  await screen.findByText('response lost');
  await fireEvent.press(screen.getByRole('button', { name: 'Yes, counts are accurate' }));
  const first = commitScanCountMock.mock.calls[0]?.[0];
  expect(first?.lines).toEqual([
    { inventory_item_id: ids.item, counted_quantity: inventoryPage.items[0]?.quantityOnHand },
  ]);
  expect(commitScanCountMock.mock.calls[1]?.[0]).toEqual(first);
});

it('opens editable counts directly from the room edit action', async () => {
  mockParams = { room: ids.room, mode: 'edit' };
  await renderRoute();
  expect(await screen.findByLabelText('Gloves count')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Yes, counts are accurate' })).toBeNull();
  expect(commitScanCountMock).not.toHaveBeenCalled();
});

it('treats a room param that is not a room id as a missing room, not the whole plan', async () => {
  mockParams = { room: 'not-a-room' };

  await renderRoute();

  expect(await screen.findByText('That room is not here')).toBeTruthy();
  expect(loadInventoryMock).not.toHaveBeenCalled();
});

it('backs out to Track Rooms when nothing is underneath on the stack', async () => {
  await renderRoute();
  await screen.findByText('Room 1 of 2 · Supply');

  await fireEvent.press(screen.getByRole('button', { name: 'Back to rooms' }));

  expect(mockBack).not.toHaveBeenCalled();
  expect(mockReplace).toHaveBeenCalledWith(toRooms);
});

it('renders nothing until the session is ready', async () => {
  mockSessionState = { status: 'loading' };

  const rendered = await renderRoute();

  expect(rendered.toJSON()).toBeNull();
});

async function renderRoute() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const rendered = await render(<RecountRoute />, { wrapper: Wrapper });
  await flushQueryNotificationActs();
  return rendered;
}
