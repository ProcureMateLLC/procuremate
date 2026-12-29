import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileRequestDetail,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import {
  approveRequest,
  declineRequest,
  loadRequestDetail,
  receiveRequest,
  sendRequest,
} from '../../../lib/api/requests';
import { RequestDetailScreen } from '../request-detail-screen';

jest.mock('../../../lib/api/requests', () => ({
  loadRequests: jest.fn(),
  loadRequestDetail: jest.fn(),
  approveRequest: jest.fn(),
  declineRequest: jest.fn(),
  receiveRequest: jest.fn(),
  sendRequest: jest.fn(),
}));

const loadRequestDetailMock = jest.mocked(loadRequestDetail);
const approveRequestMock = jest.mocked(approveRequest);
const declineRequestMock = jest.mocked(declineRequest);
const receiveRequestMock = jest.mocked(receiveRequest);
const sendRequestMock = jest.mocked(sendRequest);
const testQueryClients = new Set<QueryClient>();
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

const detail: MobileRequestDetail = {
  request: {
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
  },
  note: 'Needed for evening rounds.',
  isFreeform: false,
  destination: {
    roomId: '22222222-2222-4222-8222-222222222222',
    roomName: 'Pantry',
    buildingId: '33333333-3333-4333-8333-333333333333',
    buildingName: 'Harbor',
  },
  lifecycle: { decidedAt: null, sentAt: null, receivedAt: null },
};

beforeEach(() => {
  loadRequestDetailMock.mockReset();
  approveRequestMock.mockReset();
  declineRequestMock.mockReset();
  receiveRequestMock.mockReset();
  sendRequestMock.mockReset();
});

afterEach(async () => {
  await cleanup();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('shows exact request detail and no lifecycle controls', async () => {
  loadRequestDetailMock.mockResolvedValue(detail);
  await renderDetail(requestId);

  expect(await screen.findByText('Gloves')).toBeTruthy();
  expect(screen.getByText('4')).toBeTruthy();
  expect(screen.getByText('Harbor · Pantry')).toBeTruthy();
  expect(screen.getByText('8 available to cover this request.')).toBeTruthy();
  expect(screen.getByText('Needed for evening rounds.')).toBeTruthy();
  expect(loadRequestDetailMock).toHaveBeenCalledWith(requestId, {
    signal: expect.any(AbortSignal),
  });
  expect(screen.queryByRole('button', { name: /approve|decline|send|receive/i })).toBeNull();
});

it('fails closed for an invalid link without a network request', async () => {
  await renderDetail('not-a-uuid');

  expect(screen.getByText('Invalid request link')).toBeTruthy();
  expect(loadRequestDetailMock).not.toHaveBeenCalled();
});

it('renders loading, not-found, offline, and retry states', async () => {
  loadRequestDetailMock.mockReturnValueOnce(new Promise<MobileRequestDetail>(() => undefined));
  const loading = await renderDetail(requestId);
  expect(screen.getByLabelText('Loading request detail')).toBeTruthy();
  await loading.view.unmount();

  loadRequestDetailMock.mockRejectedValueOnce({
    kind: 'not_found',
    status: 404,
    message: 'Request not found',
  });
  const missing = await renderDetail(requestId);
  expect(await screen.findByText('Request not found')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  await missing.view.unmount();

  loadRequestDetailMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(detail);
  await renderDetail(requestId);
  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Gloves')).toBeTruthy();
});

it('confirms one approval, blocks double taps, and reconciles request caches', async () => {
  let finishApproval: (() => void) | undefined;
  loadRequestDetailMock.mockResolvedValue(detail);
  approveRequestMock.mockReturnValue(
    new Promise((resolve) => {
      finishApproval = () =>
        resolve({ action: 'approve', requestId, applied: 1, requested: 1, failed: 0 });
    }),
  );
  await renderDetail(requestId, true);

  await fireEvent.press(await screen.findByRole('button', { name: 'Approve request' }));
  const confirm = screen.getByRole('button', { name: 'Confirm approval' });
  await fireEvent.press(confirm);
  await fireEvent.press(confirm);
  expect(approveRequestMock).toHaveBeenCalledTimes(1);
  expect(approveRequestMock).toHaveBeenCalledWith(
    requestId,
    expect.stringMatching(/^request-approve-/),
  );

  await act(async () => finishApproval?.());
  expect(await screen.findByText('Request approved.')).toBeTruthy();
  await waitFor(() => expect(loadRequestDetailMock.mock.calls.length).toBeGreaterThan(1));
});

it('requires a denial reason and sends only the trimmed controlled value', async () => {
  loadRequestDetailMock.mockResolvedValue(detail);
  declineRequestMock.mockResolvedValue({ action: 'decline', requestId, denied: true });
  await renderDetail(requestId, true);

  await fireEvent.press(await screen.findByRole('button', { name: 'Decline request' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm decline' }));
  expect(screen.getByRole('alert')).toHaveTextContent(/add a short reason/i);
  expect(declineRequestMock).not.toHaveBeenCalled();

  await fireEvent.changeText(
    screen.getByLabelText('Reason for declining'),
    '  Use reserve stock  ',
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm decline' }));
  await waitFor(() =>
    expect(declineRequestMock).toHaveBeenCalledWith(
      requestId,
      'Use reserve stock',
      expect.stringMatching(/^request-decline-/),
    ),
  );
});

it('supports send and exact partial receipt actions only when server-authorized', async () => {
  const sentDetail: MobileRequestDetail = {
    ...detail,
    request: { ...detail.request, status: 'approved', allowedActions: ['send'] },
  };
  loadRequestDetailMock.mockResolvedValue(sentDetail);
  sendRequestMock.mockResolvedValue({
    action: 'send',
    requestId,
    applied: 1,
    requested: 1,
    failed: 0,
  });
  const sent = await renderDetail(requestId, true);
  await fireEvent.press(await screen.findByRole('button', { name: 'Mark as sent' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm sent' }));
  await waitFor(() => expect(sendRequestMock).toHaveBeenCalledTimes(1));
  await sent.view.unmount();

  const receiveDetail: MobileRequestDetail = {
    ...detail,
    request: {
      ...detail.request,
      status: 'in_transit',
      allowedActions: ['receive'],
    },
  };
  loadRequestDetailMock.mockResolvedValue(receiveDetail);
  receiveRequestMock.mockResolvedValue({ requestId, receivedQuantity: 2, transferId: null });
  await renderDetail(requestId, true);
  await fireEvent.press(await screen.findByRole('button', { name: 'Confirm arrival' }));
  await fireEvent.changeText(screen.getByLabelText('Quantity received'), '2');
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm received' }));
  await waitFor(() =>
    expect(receiveRequestMock).toHaveBeenCalledWith(
      requestId,
      2,
      expect.stringMatching(/^request-receive-/),
    ),
  );
});

it('keeps cached request detail readable but hides lifecycle mutations when the session is offline', async () => {
  loadRequestDetailMock.mockResolvedValue(detail);
  await renderDetail(requestId, true, false);

  expect(await screen.findByText('Connect to continue')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
  expect(screen.getByText('Needed for evening rounds.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /approve request|decline request/i })).toBeNull();
});

it('turns retained request detail read-only after its query reports an offline failure', async () => {
  loadRequestDetailMock
    .mockResolvedValueOnce(detail)
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' });
  const rendered = await renderDetail(requestId, true);
  expect(await screen.findByRole('button', { name: 'Approve request' })).toBeTruthy();

  await act(async () => {
    await rendered.queryClient.refetchQueries();
  });

  expect(await screen.findByText('Connect to continue')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Approve request' })).toBeNull();
});

async function renderDetail(id: string, actionsEnabled = false, mutationsEnabled = true) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(
    <RequestDetailScreen
      bootstrap={{
        ...bootstrap,
        capabilities: { ...bootstrap.capabilities, request_actions: actionsEnabled },
      }}
      mutationsEnabled={mutationsEnabled}
      onBack={jest.fn()}
      requestId={id}
    />,
    { wrapper: Wrapper },
  );
  return { queryClient, view };
}
