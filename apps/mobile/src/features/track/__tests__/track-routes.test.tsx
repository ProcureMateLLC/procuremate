import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileItemDetail,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import ItemRoute from '../../../../app/(tabs)/track/item/[itemId]';
import RoomRoute from '../../../../app/(tabs)/track/room/[roomId]';
import TrackRoute from '../../../../app/(tabs)/track/index';
import { loadItemBuying } from '../../../lib/api/buying';
import { loadInventory, loadItemDetail } from '../../../lib/api/inventory';
import { loadLocations } from '../../../lib/api/locations';
import { ids, locationsResponse } from '../../../test/tracking-fixtures';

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

jest.mock('../../../lib/api/inventory', () => ({
  loadInventory: jest.fn(),
  loadItemDetail: jest.fn(),
}));
jest.mock('../../../lib/api/locations', () => ({ loadLocations: jest.fn() }));
jest.mock('../../../lib/api/buying', () => ({
  loadItemBuying: jest.fn(),
  saveWatchedStores: jest.fn(),
}));

const loadInventoryMock = jest.mocked(loadInventory);
const loadItemBuyingMock = jest.mocked(loadItemBuying);
const loadItemDetailMock = jest.mocked(loadItemDetail);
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
  mockParams = {};
  mockSessionState = { status: 'ready', bootstrap };
  mockBack.mockReset();
  mockCanDismiss.mockReset().mockReturnValue(false);
  mockReplace.mockReset();
  mockPush.mockReset();
  loadInventoryMock.mockReset();
  loadItemDetailMock.mockReset();
  loadLocationsMock.mockReset().mockResolvedValue(locationsResponse);
  loadItemBuyingMock.mockReset().mockRejectedValue({
    kind: 'forbidden',
    status: 403,
    code: 'restock_unavailable',
    message: 'Restock is not available for this workspace yet',
  });
});

afterEach(() => {
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it.each([
  [
    'item',
    ItemRoute,
    { itemId: 'not-a-uuid' },
    'Item unavailable',
    { pathname: '/track', params: { tab: 'inventory' } },
  ],
  [
    'room',
    RoomRoute,
    { roomId: ['not', 'unique'] },
    'Room unavailable',
    { pathname: '/track', params: { tab: 'rooms' } },
  ],
] as const)(
  'renders a safe unavailable state for malformed %s with a cold-link exit',
  async (_label, Route, params, title, fallback) => {
    mockParams = Object.fromEntries(
      Object.entries(params).map(([key, value]) => [
        key,
        Array.isArray(value) ? [...value] : value,
      ]),
    ) as Record<string, string | string[] | undefined>;

    await renderRoute(<Route />);

    expect(screen.getByText(title)).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
    expect(mockBack).not.toHaveBeenCalled();
    expect(mockReplace).toHaveBeenCalledWith(fallback);
    expect(loadItemDetailMock).not.toHaveBeenCalled();
    expect(loadLocationsMock).not.toHaveBeenCalled();
    expect(loadInventoryMock).not.toHaveBeenCalled();
  },
);

it('does not mount a product query until bootstrap is explicitly ready', async () => {
  mockParams = { itemId: ids.item };
  mockSessionState = { status: 'checking' };

  const output = await renderRoute(<ItemRoute />);

  expect(output.toJSON()).toBeNull();
  expect(loadItemDetailMock).not.toHaveBeenCalled();
});

const glovesDetail: MobileItemDetail = {
  item: {
    id: ids.item,
    canonicalItemId: ids.canonical,
    displayName: 'Gloves',
    unit: 'box',
    category: 'PPE',
    brand: null,
    quantityOnHand: 4,
    par: 8,
    status: 'running_low',
    verdict: 'move',
    building: { id: ids.building, name: 'Main Building' },
    room: { id: ids.room, name: 'Supply' },
    pendingReviewCount: 0,
    conflictOpenId: null,
    lastUpdatedAt: '2026-07-31T12:00:00.000Z',
  },
  bestOffer: null,
  recentActivity: [],
};

it('opens the exact landed Move and Timeline destinations from an item verdict', async () => {
  mockParams = { itemId: ids.item };
  loadItemDetailMock.mockResolvedValue(glovesDetail);

  await renderRoute(<ItemRoute />);

  await fireEvent.press(await screen.findByRole('button', { name: 'Review internal move' }));
  await fireEvent.press(screen.getByRole('button', { name: 'View item timeline' }));
  expect(mockPush).toHaveBeenNthCalledWith(1, { pathname: '/buy', params: { tab: 'move' } });
  expect(mockPush).toHaveBeenNthCalledWith(2, { pathname: '/timeline' });
});

it('opens Compare stores for the item and Argus with an editable restock draft', async () => {
  mockParams = { itemId: ids.item };
  loadItemDetailMock.mockResolvedValue({
    ...glovesDetail,
    item: { ...glovesDetail.item, verdict: 'restock' },
  });
  loadItemBuyingMock.mockResolvedValue({
    price: null,
    timing: null,
    reorderBy: null,
    stores: {
      stores: [],
      hiddenWatchedVendorIds: [],
      canWatch: false,
      scheduleLine: 'Watched stores are checked about once a week.',
      costLine: 'Each store check runs one AI web search, paid from your AI credit.',
    },
  });

  await renderRoute(<ItemRoute />);

  await fireEvent.press(await screen.findByRole('button', { name: 'Compare stores' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Ask Argus about this' }));
  expect(mockPush).toHaveBeenNthCalledWith(1, { pathname: `/compare/${ids.item}` });
  // A draft the person can edit before sending — never an automatic question.
  expect(mockPush).toHaveBeenNthCalledWith(2, {
    pathname: '/argus',
    params: {
      query:
        'Find the best option to restock Gloves for Main Building that arrives before we run out.',
    },
  });
});

it('canonicalizes invalid root URL state instead of retaining an ambiguous filter mirror', async () => {
  mockParams = { tab: ['inventory', 'rooms'] };
  loadInventoryMock.mockResolvedValue({ items: [], nextCursor: null, total: 0 });

  await renderRoute(<TrackRoute />);

  await waitFor(() =>
    expect(mockReplace).toHaveBeenCalledWith({
      pathname: '/track',
      params: { tab: 'inventory' },
    }),
  );
});

function renderRoute(element: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(element, { wrapper: Wrapper });
}
