import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileRequest,
  type MobileRequestDetail,
  type MobileRequestsPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import RequestDetailRoute from '../../../../app/requests/[requestId]';
import RequestsRoute from '../../../../app/requests';
import { loadRequestDetail, loadRequests } from '../../../lib/api/requests';

let mockParams: Record<string, string | string[] | undefined> = {};
let mockCanGoBack = true;
const mockBack = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();
const mockSetParams = jest.fn();

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({
    back: mockBack,
    canGoBack: () => mockCanGoBack,
    push: mockPush,
    replace: mockReplace,
    setParams: mockSetParams,
  }),
}));

let mockSessionState: Readonly<{ status: string; bootstrap?: MobileBootstrap }>;
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockSessionState }),
}));
jest.mock('../../../lib/api/requests', () => ({
  loadRequests: jest.fn(),
  loadRequestDetail: jest.fn(),
}));

const loadRequestsMock = jest.mocked(loadRequests);
const loadRequestDetailMock = jest.mocked(loadRequestDetail);
const requestId = '11111111-1111-4111-8111-111111111111';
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
const request: MobileRequest = {
  id: requestId,
  productName: 'Gloves',
  destination: 'Harbor · Pantry',
  requestedQuantity: 4,
  requestedBy: 'Alex Stone',
  requestedAt: '2026-07-31T12:00:00.000Z',
  status: 'requested',
  coverage: { available: 8, shortfall: 0 },
  allowedActions: ['approve', 'decline'],
  denialReason: null,
  receivedQuantity: null,
};
const page: MobileRequestsPage = {
  waiting: 1,
  items: [request],
  compose: { sources: [], defaultSourceId: null, usuals: [], catalog: [] },
};
const detail: MobileRequestDetail = {
  request,
  note: null,
  isFreeform: false,
  destination: {
    roomId: '22222222-2222-4222-8222-222222222222',
    roomName: 'Pantry',
    buildingId: '33333333-3333-4333-8333-333333333333',
    buildingName: 'Harbor',
  },
  lifecycle: { decidedAt: null, sentAt: null, receivedAt: null },
};
const testQueryClients = new Set<QueryClient>();

beforeEach(() => {
  mockParams = {};
  mockCanGoBack = true;
  mockSessionState = { status: 'ready', bootstrap };
  mockBack.mockReset();
  mockPush.mockReset();
  mockReplace.mockReset();
  mockSetParams.mockReset();
  loadRequestsMock.mockReset().mockResolvedValue(page);
  loadRequestDetailMock.mockReset().mockResolvedValue(detail);
});

afterEach(() => {
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('keeps search/status in route params and opens the exact request route', async () => {
  await renderRoute(<RequestsRoute />);
  expect(await screen.findByText('Gloves')).toBeTruthy();

  await fireEvent.changeText(screen.getByLabelText('Search visible requests'), 'gloves');
  expect(mockSetParams).toHaveBeenCalledWith({ query: 'gloves', status: undefined });
  await fireEvent.press(screen.getByRole('tab', { name: 'Recent complete' }));
  expect(mockSetParams).toHaveBeenCalledWith({ query: undefined, status: 'complete' });
  await fireEvent.press(screen.getByRole('button', { name: /Gloves, 4 requested/ }));
  expect(mockPush).toHaveBeenCalledWith({ pathname: `/requests/${requestId}` });
});

it('returns detail to the retained list stack and safely falls back to Requests', async () => {
  mockParams = { requestId };
  const retained = await renderRoute(<RequestDetailRoute />);
  expect(await screen.findByText('Gloves')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(mockBack).toHaveBeenCalledTimes(1);
  await retained.unmount();

  mockCanGoBack = false;
  await renderRoute(<RequestDetailRoute />);
  expect(await screen.findByText('Gloves')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(mockReplace).toHaveBeenCalledWith('/requests');
});

function renderRoute(element: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(element, { wrapper: Wrapper });
}
