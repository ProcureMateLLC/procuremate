import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadNotifications } from '../../../lib/api/notifications';
import { LiveMoreScreen } from '../live-more-screen';

jest.mock('../../../lib/api/notifications', () => ({
  loadNotifications: jest.fn(),
}));

const mockedLoad = jest.mocked(loadNotifications);
const testQueryClients = new Set<QueryClient>();
const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: true,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 2,
  serverTime: '2026-08-01T12:00:00.000Z',
} as const satisfies MobileBootstrap;

afterEach(async () => {
  await cleanup();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
  mockedLoad.mockReset();
});

it('replaces bootstrap fallback with the shared scoped feed count', async () => {
  let resolveFeed!: (value: Awaited<ReturnType<typeof loadNotifications>>) => void;
  mockedLoad.mockReturnValue(
    new Promise((resolve) => {
      resolveFeed = resolve;
    }),
  );
  const feed = {
    rows: [],
    unread: 4,
    unreadIds: [],
    nextCursor: null,
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  await render(<LiveMoreScreen bootstrap={bootstrap} onNotificationsPress={jest.fn()} />, {
    wrapper: Wrapper,
  });

  expect(screen.getByText('2 unread notifications need your attention.')).toBeTruthy();
  resolveFeed(feed);
  expect(await screen.findByText('4 unread notifications need your attention.')).toBeTruthy();
  expect(mockedLoad).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
});
