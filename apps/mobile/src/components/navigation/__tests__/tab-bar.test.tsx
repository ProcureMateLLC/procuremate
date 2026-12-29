import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileToday,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadToday } from '../../../lib/api/today';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import { MOBILE_TABS, TabBar, type TabBarProps } from '../tab-bar';

const mockUsePathname = jest.fn(() => '/track');
let mockSessionState: Readonly<{ status: string; bootstrap?: MobileBootstrap }> = {
  status: 'checking',
};

jest.mock('expo-router', () => ({ usePathname: () => mockUsePathname() }));
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockSessionState }),
}));
jest.mock('../../../lib/api/today', () => ({ loadToday: jest.fn() }));

const loadTodayMock = jest.mocked(loadToday);
const testQueryClients = new Set<QueryClient>();

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'homeless_shelter' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: true,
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

const quietToday: MobileToday = {
  generatedAt: '2026-07-31T12:00:00.000Z',
  cards: [],
  rooms: [],
};

function todayWithReviews(count: number): MobileToday {
  return {
    ...quietToday,
    cards: [
      {
        id: 'buy',
        kind: 'buy',
        title: '2 items to buy',
        detail: 'These items are short across the building.',
        count: 2,
        tone: 'err',
        destination: { screen: 'buy', filter: 'buy' },
      },
      {
        id: 'review',
        kind: 'review',
        title: `${count} camera changes to review`,
        detail: 'Check these before counts change.',
        count,
        tone: 'warn',
        destination: { screen: 'track', filter: 'needs_review' },
      },
    ],
  };
}

beforeEach(() => {
  mockUsePathname.mockReset().mockReturnValue('/track');
  mockSessionState = { status: 'checking' };
  loadTodayMock.mockReset().mockResolvedValue(quietToday);
});

afterEach(async () => {
  await cleanup();
  await Promise.all([...testQueryClients].map((queryClient) => queryClient.cancelQueries()));
  await flushQueryNotificationActs();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

async function renderTabBar(selectedIndex = 0) {
  const navigate = jest.fn();
  const props: TabBarProps = {
    insets: { bottom: 0, left: 0, right: 0, top: 0 },
    navigation: {
      emit: jest.fn(() => ({ defaultPrevented: false })),
      navigate,
    },
    state: {
      index: selectedIndex,
      routes: MOBILE_TABS.map((tab) => ({ key: tab.name, name: tab.name })),
    },
  };
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }

  return { navigate, queryClient, ...(await render(<TabBar {...props} />, { wrapper: Wrapper })) };
}

it('renders the five labeled native destinations with the selected tab announced', async () => {
  const { getAllByRole, getByRole } = await renderTabBar(2);

  expect(MOBILE_TABS.map((tab) => tab.label)).toEqual(['Home', 'Track', 'Scan', 'Buy', 'More']);
  expect(getByRole('tab', { name: 'Scan', selected: true })).toBeTruthy();
  expect(getAllByRole('tab')).toHaveLength(5);
});

it('navigates to an unselected tab', async () => {
  const { getByRole, navigate } = await renderTabBar();

  await fireEvent.press(getByRole('tab', { name: 'Buy' }));

  expect(navigate).toHaveBeenCalledWith('buy', undefined);
});

it.each([
  '/track/item/11111111-1111-4111-8111-111111111111',
  '/track/room/44444444-4444-4444-8444-444444444444',
  '/track/review/camera_event/66666666-6666-4666-8666-666666666666',
  '/track/review/inference_result/55555555-5555-4555-8555-555555555555',
])('hides the persistent custom tab bar on focused detail route %s', async (pathname) => {
  mockUsePathname.mockReturnValue(pathname);

  const { queryByRole } = await renderTabBar();

  expect(queryByRole('tablist')).toBeNull();
});

it('keeps the five-tab list on the Track root', async () => {
  mockUsePathname.mockReturnValue('/track');

  const { getAllByRole, getByLabelText } = await renderTabBar();

  expect(getByLabelText('Main navigation')).toHaveProp('accessibilityRole', 'tablist');
  expect(getAllByRole('tab')).toHaveLength(5);
});

it.each(['/track/item', '/track/item/id/extra', '/inventory/item/id', '/track/review/id'])(
  'keeps the main tab bar for non-detail shape %s',
  async (pathname) => {
    mockUsePathname.mockReturnValue(pathname);

    const { getByLabelText } = await renderTabBar();

    expect(getByLabelText('Main navigation')).toHaveProp('accessibilityRole', 'tablist');
  },
);

// The Android nudge: push stays iOS-only, so the Track tab itself carries how
// many camera changes are waiting, read from the same Today query Home keeps
// warm. A screen reader hears the count in the tab's name, not a stray digit.
describe('Track badge', () => {
  it('shows the Today review count on the Track tab and names it for a screen reader', async () => {
    mockSessionState = { status: 'ready', bootstrap };
    loadTodayMock.mockResolvedValue(todayWithReviews(3));

    await renderTabBar();

    const trackTab = await screen.findByRole('tab', { name: 'Track, 3 to review' });
    expect(within(trackTab).getByText('3')).toBeTruthy();
    expect(loadTodayMock).toHaveBeenCalledWith({ signal: expect.any(AbortSignal) });
    expect(screen.queryByRole('tab', { name: 'Track' })).toBeNull();
  });

  it('uses the singular for one waiting change', async () => {
    mockSessionState = { status: 'ready', bootstrap };
    loadTodayMock.mockResolvedValue(todayWithReviews(1));

    await renderTabBar();

    expect(await screen.findByRole('tab', { name: 'Track, 1 to review' })).toBeTruthy();
  });

  it('hides the badge when nothing is waiting', async () => {
    mockSessionState = { status: 'ready', bootstrap };
    loadTodayMock.mockResolvedValue(quietToday);

    await renderTabBar();

    await waitFor(() => expect(loadTodayMock).toHaveBeenCalledTimes(1));
    await flushQueryNotificationActs();
    const trackTab = screen.getByRole('tab', { name: 'Track' });
    expect(within(trackTab).queryByText('0')).toBeNull();
    expect(screen.queryByRole('tab', { name: /to review/ })).toBeNull();
  });

  it('asks nothing of the server and shows no badge until the session is ready', async () => {
    mockSessionState = { status: 'checking' };

    await renderTabBar();

    await flushQueryNotificationActs();
    expect(loadTodayMock).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: 'Track' })).toBeTruthy();
    expect(screen.queryByRole('tab', { name: /to review/ })).toBeNull();
  });

  it('shares the Today cache Home already filled, in the shape Home stores it', async () => {
    mockSessionState = { status: 'ready', bootstrap };
    const { queryClient } = await renderTabBar();
    await waitFor(() => expect(loadTodayMock).toHaveBeenCalledTimes(1));

    queryClient.setQueryData(['mobile', 'product', 'user-1', 'org-1', 'today'], {
      savedAt: Date.now(),
      source: 'live',
      today: todayWithReviews(4),
    });

    expect(await screen.findByRole('tab', { name: 'Track, 4 to review' })).toBeTruthy();
    expect(loadTodayMock).toHaveBeenCalledTimes(1);
  });
});
