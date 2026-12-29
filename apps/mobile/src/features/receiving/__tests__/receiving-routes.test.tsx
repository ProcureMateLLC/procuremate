import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileReceivingDetail,
  type MobileReceivingPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import ReceivingDetailRoute from '../../../../app/receiving/[receivingId]';
import ReceivingRoute from '../../../../app/receiving';
import { loadReceiving, loadReceivingDetail } from '../../../lib/api/receiving';

let mockParams: Record<string, string | string[] | undefined> = {};
let mockCanGoBack = true;
const mockBack = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({
    back: mockBack,
    canGoBack: () => mockCanGoBack,
    push: mockPush,
    replace: mockReplace,
  }),
}));

let mockSessionState: Readonly<{ status: string; bootstrap?: MobileBootstrap }>;
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockSessionState }),
}));
jest.mock('../../../lib/api/receiving', () => ({
  loadReceiving: jest.fn(),
  loadReceivingDetail: jest.fn(),
}));

const loadReceivingMock = jest.mocked(loadReceiving);
const loadDetailMock = jest.mocked(loadReceivingDetail);
const deliveryId = '11111111-1111-4111-8111-111111111111';
const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'staff',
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
const delivery = {
  id: deliveryId,
  inventoryItemId: '44444444-4444-4444-8444-444444444444',
  productName: 'Nitrile gloves',
  expectedQuantity: 12,
  category: 'PPE',
};
const page: MobileReceivingPage = {
  deliveries: [delivery],
  receivingStock: [],
  destinations: [],
  receivingRoom: null,
};
const detail: MobileReceivingDetail = { kind: 'delivery', delivery };
const clients = new Set<QueryClient>();

beforeEach(() => {
  mockParams = {};
  mockCanGoBack = true;
  mockSessionState = { status: 'ready', bootstrap };
  mockBack.mockReset();
  mockPush.mockReset();
  mockReplace.mockReset();
  loadReceivingMock.mockReset().mockResolvedValue(page);
  loadDetailMock.mockReset().mockResolvedValue(detail);
});
afterEach(() => {
  for (const client of clients) client.clear();
  clients.clear();
});

it('opens the exact Receiving detail route from a source-backed row', async () => {
  await renderRoute(<ReceivingRoute />);
  expect(await screen.findByText('Nitrile gloves')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: /Nitrile gloves/ }));
  expect(mockPush).toHaveBeenCalledWith({ pathname: `/receiving/${deliveryId}` });
});

it('returns detail to the retained stack and safely falls back to Receiving', async () => {
  mockParams = { receivingId: deliveryId };
  const retained = await renderRoute(<ReceivingDetailRoute />);
  expect(await screen.findByText('Nitrile gloves')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(mockBack).toHaveBeenCalledTimes(1);
  await retained.unmount();

  mockCanGoBack = false;
  await renderRoute(<ReceivingDetailRoute />);
  expect(await screen.findByText('Nitrile gloves')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(mockReplace).toHaveBeenCalledWith('/receiving');
});

it('keeps offline-cached routes readable while all mutations remain absent', async () => {
  mockSessionState = { status: 'offline_cached', bootstrap };
  await renderRoute(<ReceivingRoute />);
  expect(await screen.findByText('Nitrile gloves')).toBeTruthy();
  for (const action of ['Check in delivery', 'Place stock', 'Scan pallet']) {
    expect(screen.queryByRole('button', { name: action })).toBeNull();
  }
});

function renderRoute(element: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(element, { wrapper: Wrapper });
}
