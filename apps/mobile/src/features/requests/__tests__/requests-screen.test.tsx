import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileRequestsPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import { useState, type PropsWithChildren } from 'react';

import { loadRequests } from '../../../lib/api/requests';
import { mobileProductQueryKey } from '../../../lib/query/query-key';
import type { RequestListStatus } from '../presentation';
import { RequestsScreen } from '../requests-screen';

jest.mock('../../../lib/api/requests', () => ({
  loadRequests: jest.fn(),
  loadRequestDetail: jest.fn(),
}));

const loadRequestsMock = jest.mocked(loadRequests);
const testQueryClients = new Set<QueryClient>();
const requestId = '11111111-1111-4111-8111-111111111111';
const approvedId = '22222222-2222-4222-8222-222222222222';
const deniedId = '33333333-3333-4333-8333-333333333333';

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

const page: MobileRequestsPage = {
  waiting: 2,
  items: [
    {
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
    {
      id: approvedId,
      productName: 'Soap',
      destination: 'Harbor · Supply room',
      requestedQuantity: 2,
      requestedBy: 'Maya Green',
      requestedAt: '2026-07-31T11:00:00.000Z',
      status: 'approved',
      coverage: null,
      allowedActions: ['send'],
      denialReason: null,
      receivedQuantity: null,
    },
    {
      id: deniedId,
      productName: 'Cups',
      destination: 'North · Kitchen',
      requestedQuantity: 10,
      requestedBy: 'Sam Lee',
      requestedAt: '2026-07-30T12:00:00.000Z',
      status: 'denied',
      coverage: null,
      allowedActions: [],
      denialReason: 'Use reusable cups.',
      receivedQuantity: null,
    },
  ],
  compose: { sources: [], defaultSourceId: null, usuals: [], catalog: [] },
};

beforeEach(() => {
  loadRequestsMock.mockReset();
});

afterEach(() => {
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('shows source-backed requests and opens the exact record without lifecycle controls', async () => {
  const onRequestPress = jest.fn();
  loadRequestsMock.mockResolvedValue(page);
  await renderRequests({ onRequestPress });

  expect(await screen.findByText(/2 open requests · recent completed history/)).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
  expect(screen.getByText('Soap')).toBeTruthy();
  expect(screen.getByText('Cups')).toBeTruthy();
  await fireEvent.press(
    screen.getByRole('button', {
      name: /Gloves, 4 requested by Alex Stone for Harbor · Pantry, Requested/,
    }),
  );
  expect(onRequestPress).toHaveBeenCalledWith(requestId);
  for (const action of ['Approve request', 'Decline request', 'Send request', 'Receive request']) {
    expect(screen.queryByRole('button', { name: action })).toBeNull();
  }
});

it('filters by source-backed text and lifecycle status', async () => {
  loadRequestsMock.mockResolvedValue(page);
  await renderRequests();
  expect(await screen.findByText('Gloves')).toBeTruthy();

  await fireEvent.changeText(screen.getByLabelText('Search visible requests'), 'Maya');
  expect(screen.getByText('Soap')).toBeTruthy();
  expect(screen.queryByText('Gloves')).toBeNull();

  await fireEvent.changeText(screen.getByLabelText('Search visible requests'), '');
  await fireEvent.press(screen.getByRole('tab', { name: 'Recent complete' }));
  expect(screen.getByText('Cups')).toBeTruthy();
  expect(screen.queryByText('Soap')).toBeNull();
});

it('renders loading, empty, offline, retry, and retained stale states', async () => {
  loadRequestsMock.mockReturnValueOnce(new Promise<MobileRequestsPage>(() => undefined));
  const loading = await renderRequests();
  expect(screen.getByLabelText('Loading requests')).toBeTruthy();
  await loading.view.unmount();

  loadRequestsMock.mockResolvedValueOnce({ ...page, waiting: 0, items: [] });
  const empty = await renderRequests();
  expect(await screen.findByText('No requests yet')).toBeTruthy();
  await empty.view.unmount();

  loadRequestsMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(page);
  const recovered = await renderRequests();
  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Gloves')).toBeTruthy();
  await recovered.view.unmount();

  loadRequestsMock
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Requests unavailable' });
  const stale = await renderRequests();
  expect(await screen.findByText('Gloves')).toBeTruthy();
  await act(async () => {
    await stale.queryClient.refetchQueries({
      queryKey: mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'requests'),
    });
  });
  expect(await screen.findByText('Requests may be out of date')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
});

it('keeps cached requests readable but hides request creation when the session is offline', async () => {
  loadRequestsMock.mockResolvedValue(page);
  await renderRequests({
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, request_actions: true },
    },
    mutationsEnabled: false,
  });

  expect(await screen.findByText('Connect to continue')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'New request' })).toBeNull();
});

it('turns retained requests read-only after the list query reports an offline failure', async () => {
  loadRequestsMock
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' });
  const rendered = await renderRequests({
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, request_actions: true },
    },
  });
  expect(await screen.findByRole('button', { name: 'New request' })).toBeTruthy();

  await act(async () => {
    await rendered.queryClient.refetchQueries({
      queryKey: mobileProductQueryKey(
        { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
        'requests',
      ),
    });
  });

  expect(await screen.findByText('Connect to continue')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'New request' })).toBeNull();
});

async function renderRequests({
  bootstrap: selectedBootstrap = bootstrap,
  mutationsEnabled = true,
  onRequestPress = jest.fn(),
}: {
  bootstrap?: MobileBootstrap;
  mutationsEnabled?: boolean;
  onRequestPress?: (requestId: string) => void;
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  function Harness() {
    const [filters, setFilters] = useState<{ query: string; status: RequestListStatus }>({
      query: '',
      status: 'all',
    });
    return (
      <RequestsScreen
        bootstrap={selectedBootstrap as typeof bootstrap}
        filters={filters}
        mutationsEnabled={mutationsEnabled}
        onBack={jest.fn()}
        onFiltersChange={setFilters}
        onRequestPress={onRequestPress}
      />
    );
  }
  return { queryClient, view: await render(<Harness />, { wrapper: Wrapper }) };
}
