import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import AiUsageRoute from '../../../../app/ai-usage';
import { loadAiUsage, type AiUsage } from '../../../lib/api/ai-usage';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../../lib/query/query-key';
import type { SessionBootstrapState } from '../../../providers/session-bootstrap-provider';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import { AppThemeProvider } from '../../../theme/use-app-theme';

const mockBack = jest.fn();
const mockReplace = jest.fn();
const mockCanDismiss = jest.fn(() => false);
const mockRetry = jest.fn();
let mockState: SessionBootstrapState;

jest.mock('expo-router', () => ({
  useRouter: () => ({ back: mockBack, replace: mockReplace, canDismiss: mockCanDismiss }),
}));
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockState, retry: mockRetry }),
}));
jest.mock('../../../lib/api/ai-usage', () => ({
  ...jest.requireActual('../../../lib/api/ai-usage'),
  loadAiUsage: jest.fn(),
}));

const mockedLoad = jest.mocked(loadAiUsage);
const clients = new Set<QueryClient>();
const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com', displayName: 'Alex Stone' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'homeless_shelter' },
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
  serverTime: '2026-09-15T12:00:00.000Z',
} as const satisfies ReadyMobileBootstrap;
const usage: AiUsage = {
  included_micros: 10_000_000,
  included_used_micros: 4_300_000,
  available_micros: 5_700_000,
  pct_used: 43,
  blocked: false,
  period_start: '2026-09-01T00:00:00.000Z',
};
const queryKey = mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'ai-usage');

beforeEach(() => {
  jest.clearAllMocks();
  mockCanDismiss.mockReturnValue(false);
  mockedLoad.mockReset();
  mockState = { status: 'ready', bootstrap };
});

afterEach(async () => {
  await flushQueryNotificationActs();
  await cleanup();
  for (const client of clients) client.clear();
  clients.clear();
});

it('loads actual workspace usage for staff through the scoped Profile query', async () => {
  let resolveLoad!: (value: AiUsage) => void;
  mockedLoad.mockReturnValue(
    new Promise((resolve) => {
      resolveLoad = resolve;
    }),
  );
  const { queryClient } = await renderRoute();
  expect(screen.getByText('Loading AI usage')).toBeTruthy();
  expect(screen.getByText('Harbor Housing')).toBeTruthy();
  expect(screen.queryByText('0%')).toBeNull();

  await act(async () => resolveLoad(usage));
  expect(await screen.findByText('430 of 1,000 monthly Argus tokens used')).toBeTruthy();
  expect(screen.getByLabelText('43% of monthly AI usage used')).toBeTruthy();
  expect(queryClient.getQueryData(queryKey)).toEqual(usage);
  expect(mockedLoad).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
});

it('offers a working retry after a failed load', async () => {
  mockedLoad.mockRejectedValueOnce(new Error('Network failure')).mockResolvedValueOnce(usage);
  await renderRoute();
  expect(await screen.findByText('AI usage could not load')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('43%')).toBeTruthy();
  expect(mockedLoad).toHaveBeenCalledTimes(2);
});

it('marks cached usage as saved while offline and retries the connection', async () => {
  mockState = { status: 'offline_cached', bootstrap, message: 'Offline', reason: 'offline' };
  const queryClient = makeClient();
  queryClient.setQueryData(queryKey, usage);
  await renderRoute(queryClient);
  expect(screen.getByText('Showing saved AI usage')).toBeTruthy();
  expect(screen.getByText('43%')).toBeTruthy();
  expect(mockedLoad).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(mockRetry).toHaveBeenCalledTimes(1);
});

it('shows an offline explanation without inventing usage when nothing is cached', async () => {
  mockState = { status: 'offline_cached', bootstrap, message: 'Offline', reason: 'offline' };
  await renderRoute();
  expect(screen.getByText('AI usage is unavailable offline')).toBeTruthy();
  expect(screen.queryByText('Loading AI usage')).toBeNull();
  expect(screen.queryByText('0%')).toBeNull();
  expect(mockedLoad).not.toHaveBeenCalled();
});

it('does not display another workspace cache after an account change', async () => {
  mockState = {
    status: 'offline_cached',
    bootstrap: {
      ...bootstrap,
      user: { ...bootstrap.user, id: 'user-2' },
      organization: {
        ...bootstrap.organization,
        id: 'org-2',
        name: 'Second workspace',
      },
    },
    message: 'Offline',
    reason: 'offline',
  };
  const queryClient = makeClient();
  queryClient.setQueryData(queryKey, usage);
  await renderRoute(queryClient);
  expect(screen.getByText('Second workspace')).toBeTruthy();
  expect(screen.getByText('AI usage is unavailable offline')).toBeTruthy();
  expect(screen.queryByText('43%')).toBeNull();
});

it('labels cached results when a background refresh fails', async () => {
  mockedLoad.mockRejectedValue(new Error('Unavailable'));
  const queryClient = makeClient();
  queryClient.setQueryData(queryKey, usage);
  await renderRoute(queryClient);
  expect(await screen.findByText('Showing saved AI usage')).toBeTruthy();
  expect(screen.getByText('43%')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

it('preserves the blocked-credit explanation', async () => {
  mockedLoad.mockResolvedValue({ ...usage, blocked: true, pct_used: 100 });
  await renderRoute();
  expect(
    await screen.findByText('AI features are paused until credit is added or the month resets.'),
  ).toBeTruthy();
});

it('returns to Settings without a back stack and pops the current stack when available', async () => {
  mockedLoad.mockResolvedValue(usage);
  await renderRoute();
  await screen.findByText('43%');
  await fireEvent.press(screen.getByRole('button', { name: 'Back to Settings' }));
  expect(mockReplace).toHaveBeenCalledWith('/settings');
  expect(mockBack).not.toHaveBeenCalled();
  mockCanDismiss.mockReturnValue(true);
  await fireEvent.press(screen.getByRole('button', { name: 'Back to Settings' }));
  expect(mockBack).toHaveBeenCalledTimes(1);
});

it('does not fetch before a signed-in workspace is ready', async () => {
  mockState = { status: 'signed_out' };
  await renderRoute();
  await waitFor(() => expect(mockedLoad).not.toHaveBeenCalled());
  expect(screen.queryByText('AI usage')).toBeNull();
});

function makeClient() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(client);
  return client;
}

async function renderRoute(queryClient = makeClient()) {
  function Wrapper({ children }: PropsWithChildren) {
    return (
      <QueryClientProvider client={queryClient}>
        <AppThemeProvider
          preferences={{ colorMode: 'dark', reduceMotion: true, textSize: 'large' }}
        >
          {children}
        </AppThemeProvider>
      </QueryClientProvider>
    );
  }
  const result = await render(<AiUsageRoute />, { wrapper: Wrapper });
  return { ...result, queryClient };
}
