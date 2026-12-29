import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileTimelinePage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import * as ReactNative from 'react-native';
import { StyleSheet } from 'react-native';

import { loadTimeline } from '../../../lib/api/timeline';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import { flushVirtualizedListBatches } from '../../../test/virtualized-list-act';
import { mobileProductQueryKey } from '../../../lib/query/query-key';
import { getPalette } from '../../../theme/tokens';
import { AppThemeProvider } from '../../../theme/use-app-theme';
import { TimelineScreen } from '../timeline-screen';

jest.mock('../../../lib/api/timeline', () => ({ loadTimeline: jest.fn() }));

const loadTimelineMock = jest.mocked(loadTimeline);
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

const timelinePage: MobileTimelinePage = {
  events: [
    {
      id: 'event-received',
      when: '2026-07-31T12:00:00.000Z',
      event: 'received',
      source: 'delivery',
      item: 'Gloves',
      quantity: 12,
      delta: 12,
      room: 'Supply',
      fromRoom: null,
      toRoom: null,
      who: 'Alex Stone',
      count: 1,
    },
    {
      id: 'event-moved',
      when: '2026-07-31T11:00:00.000Z',
      event: 'moved',
      source: 'move',
      item: 'Masks',
      quantity: 4,
      delta: null,
      room: null,
      fromRoom: 'Supply',
      toRoom: 'Clinic',
      who: null,
      count: 2,
    },
  ],
  matchedRoom: null,
  matchedPerson: null,
  availableRooms: [],
  availablePeople: [],
  truncated: false,
};

beforeEach(() => {
  loadTimelineMock.mockReset();
});

afterEach(async () => {
  await settleTimelineUpdates();
  await Promise.all([...testQueryClients].map((queryClient) => queryClient.cancelQueries()));
  await cleanup();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('loads real timeline data and describes moves and missing attribution in words', async () => {
  loadTimelineMock.mockResolvedValue(timelinePage);

  await renderTimeline();

  expect(await screen.findByText('Gloves')).toBeTruthy();
  expect(screen.getByText('Supply to Clinic')).toBeTruthy();
  expect(screen.getByText('Received')).toBeTruthy();
  expect(screen.getByText('Moved')).toBeTruthy();
  expect(screen.getByText('Person not recorded')).toBeTruthy();
  expect(
    screen.getByLabelText(/Moved Masks, 4 units, from Supply to Clinic, person not recorded/i),
  ).toBeTruthy();
  expect(loadTimelineMock).toHaveBeenCalledWith(
    { days: 30, direction: 'all', source: 'all' },
    { signal: expect.any(AbortSignal) },
  );
});

it('derives usable room and person choices from a normal initial event page', async () => {
  loadTimelineMock.mockResolvedValue(timelinePage);

  await renderTimeline();

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  expect(await screen.findByRole('button', { name: 'Room, Supply' })).toBeTruthy();
  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  expect(screen.getByRole('button', { name: 'Room, Clinic' })).toBeTruthy();
  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  expect(screen.getByRole('button', { name: 'Person, Alex Stone' })).toBeTruthy();
});

it('preserves discovered filter choices after a scoped response becomes empty', async () => {
  loadTimelineMock
    .mockResolvedValueOnce(timelinePage)
    .mockResolvedValueOnce({ ...timelinePage, events: [] });
  await renderTimeline();
  await screen.findByText('Gloves');

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Room, Supply' }));
  await settleTimelineUpdates();

  expect(await screen.findByText('No activity in this view')).toBeTruthy();
  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  expect(screen.getByRole('button', { name: 'Room, Supply' }).props.accessibilityState).toEqual({
    selected: true,
  });
  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  expect(screen.getByRole('button', { name: 'Person, Alex Stone' })).toBeTruthy();
});

it('visibly names every inventory event kind', async () => {
  loadTimelineMock.mockResolvedValue({
    ...timelinePage,
    events: [
      timelinePage.events[0]!,
      { ...timelinePage.events[0]!, id: 'consumed', event: 'consumed', delta: -2 },
      { ...timelinePage.events[0]!, id: 'adjusted', event: 'adjusted', delta: 1 },
      { ...timelinePage.events[0]!, id: 'waste', event: 'waste', delta: -1 },
      { ...timelinePage.events[0]!, id: 'sample', event: 'sample', delta: -1 },
      timelinePage.events[1]!,
    ],
  });

  await renderTimeline();

  expect(await screen.findByText('Received')).toBeTruthy();
  expect(screen.getByText('Consumed')).toBeTruthy();
  expect(screen.getByText('Adjusted')).toBeTruthy();
  expect(screen.getByText('Waste recorded')).toBeTruthy();
  expect(screen.getByText('Sample recorded')).toBeTruthy();
  expect(screen.getByText('Moved')).toBeTruthy();
});

it('does not claim a deleted or anonymized actor was automation', async () => {
  loadTimelineMock.mockResolvedValue({
    ...timelinePage,
    events: [
      {
        ...timelinePage.events[0]!,
        id: 'deleted-actor',
        event: 'adjusted',
        source: 'manual',
        who: null,
      },
    ],
  });

  await renderTimeline();

  expect(await screen.findByText('Person not recorded')).toBeTruthy();
  expect(screen.queryByText(/automatic/i)).toBeNull();
  expect(screen.getByLabelText(/Adjusted Gloves.*Person not recorded/)).toBeTruthy();
});

it('changes every visible filter in both the scoped query and request', async () => {
  loadTimelineMock.mockResolvedValue(timelinePage);
  const { queryClient } = await renderTimeline();
  await screen.findByText('Gloves');

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Period, 7 days' }));
  await settleTimelineUpdates();
  await waitFor(() =>
    expect(loadTimelineMock).toHaveBeenLastCalledWith(
      { days: 7, direction: 'all', source: 'all' },
      { signal: expect.any(AbortSignal) },
    ),
  );
  expect(
    queryClient.getQueryState(
      mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'timeline', {
        days: 7,
        direction: 'all',
        source: 'all',
      }),
    ),
  ).toBeDefined();

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Direction, Stock out' }));
  await settleTimelineUpdates();
  await waitFor(() =>
    expect(loadTimelineMock).toHaveBeenLastCalledWith(
      { days: 7, direction: 'out', source: 'all' },
      { signal: expect.any(AbortSignal) },
    ),
  );

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Source, Cameras' }));
  await settleTimelineUpdates();
  await waitFor(() =>
    expect(loadTimelineMock).toHaveBeenLastCalledWith(
      { days: 7, direction: 'out', source: 'camera' },
      { signal: expect.any(AbortSignal) },
    ),
  );

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Room, Supply' }));
  await settleTimelineUpdates();
  await waitFor(() =>
    expect(loadTimelineMock).toHaveBeenLastCalledWith(
      { days: 7, direction: 'out', location: 'Supply', source: 'camera' },
      { signal: expect.any(AbortSignal) },
    ),
  );

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Person, Alex Stone' }));
  await settleTimelineUpdates();
  await waitFor(() =>
    expect(loadTimelineMock).toHaveBeenLastCalledWith(
      { days: 7, direction: 'out', location: 'Supply', person: 'Alex Stone', source: 'camera' },
      { signal: expect.any(AbortSignal) },
    ),
  );

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.changeText(screen.getByLabelText('Find an item'), 'Gloves');
  await settleTimelineUpdates();
  await waitFor(() =>
    expect(loadTimelineMock).toHaveBeenLastCalledWith(
      {
        days: 7,
        direction: 'out',
        item: 'Gloves',
        location: 'Supply',
        person: 'Alex Stone',
        source: 'camera',
      },
      { signal: expect.any(AbortSignal) },
    ),
  );
});

it('labels retained rows while a newly selected filter is still loading', async () => {
  let finishFilterLoad: ((page: MobileTimelinePage) => void) | undefined;
  loadTimelineMock.mockResolvedValueOnce(timelinePage).mockReturnValueOnce(
    new Promise<MobileTimelinePage>((resolve) => {
      finishFilterLoad = resolve;
    }),
  );
  await renderTimeline();
  expect(await screen.findByText('Gloves')).toBeTruthy();

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Period, 7 days' }));
  await settleTimelineUpdates();

  expect(await screen.findByText('Updating activity')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  expect(screen.getByRole('button', { name: 'Direction, Stock out' })).toBeTruthy();
  await act(async () => {
    finishFilterLoad?.(timelinePage);
  });
  await settleTimelineUpdates();
  await waitFor(() => expect(screen.queryByText('Updating activity')).toBeNull());
});

it('does not show the healthy empty state behind an updating placeholder', async () => {
  let finishFilterLoad: ((page: MobileTimelinePage) => void) | undefined;
  const emptyPage = { ...timelinePage, events: [] };
  loadTimelineMock.mockResolvedValueOnce(emptyPage).mockReturnValueOnce(
    new Promise<MobileTimelinePage>((resolve) => {
      finishFilterLoad = resolve;
    }),
  );
  await renderTimeline();
  expect(await screen.findByText('No activity in this view')).toBeTruthy();

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Period, 7 days' }));
  await settleTimelineUpdates();

  expect(await screen.findByText('Updating activity')).toBeTruthy();
  expect(screen.queryByText('No activity in this view')).toBeNull();
  await act(async () => {
    finishFilterLoad?.(emptyPage);
  });
  await settleTimelineUpdates();
  await waitFor(() => expect(screen.queryByText('Updating activity')).toBeNull());
});

it('never carries a prior identity placeholder into a newly scoped timeline', async () => {
  loadTimelineMock
    .mockResolvedValueOnce(timelinePage)
    .mockReturnValueOnce(new Promise<MobileTimelinePage>(() => undefined));
  const rendered = await renderTimeline();
  expect(await screen.findByText('Gloves')).toBeTruthy();
  const nextBootstrap = {
    ...bootstrap,
    user: { id: 'user-2', email: 'bea@example.com' },
    organization: { ...bootstrap.organization, id: 'org-2', name: 'Maple Park' },
    onboarding: { state: 'ready', organizationId: 'org-2' },
  } as const satisfies MobileBootstrap;

  await rendered.rerender(<TimelineScreen bootstrap={nextBootstrap} onBack={jest.fn()} />);
  await settleTimelineUpdates();

  expect(await screen.findByLabelText('Loading activity')).toBeTruthy();
  expect(screen.queryByText('Gloves')).toBeNull();
  expect(screen.queryByText('Updating activity')).toBeNull();
});

it.each([
  ['Direction, Stock in', 'in'],
  ['Direction, Moves', 'moves'],
  ['Direction, All activity', 'all'],
] as const)('offers the complete direction filter %s', async (label, direction) => {
  loadTimelineMock.mockResolvedValue(timelinePage);
  await renderTimeline();
  await screen.findByText('Gloves');

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: label }));
  await settleTimelineUpdates();

  await waitFor(() =>
    expect(loadTimelineMock).toHaveBeenLastCalledWith(
      { days: 30, direction, source: 'all' },
      { signal: expect.any(AbortSignal) },
    ),
  );
});

it.each([
  ['Source, Manual', 'manual'],
  ['Source, Deliveries', 'deliveries'],
  ['Source, All sources', 'all'],
] as const)('offers the complete source filter %s', async (label, source) => {
  loadTimelineMock.mockResolvedValue(timelinePage);
  await renderTimeline();
  await screen.findByText('Gloves');

  if (screen.queryByRole('button', { name: 'Filters' }))
    await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: label }));
  await settleTimelineUpdates();

  await waitFor(() =>
    expect(loadTimelineMock).toHaveBeenLastCalledWith(
      { days: 30, direction: 'all', source },
      { signal: expect.any(AbortSignal) },
    ),
  );
});

it('distinguishes loading, empty, and bounded-result states', async () => {
  loadTimelineMock.mockReturnValue(new Promise<MobileTimelinePage>(() => undefined));
  const loading = await renderTimeline();
  expect(screen.getByLabelText('Loading activity')).toBeTruthy();
  await loading.unmount();

  loadTimelineMock.mockResolvedValue({ ...timelinePage, events: [], truncated: false });
  const empty = await renderTimeline();
  expect(await screen.findByText('No activity in this view')).toBeTruthy();
  await empty.unmount();

  loadTimelineMock.mockResolvedValue({ ...timelinePage, truncated: true });
  await renderTimeline();
  expect(await screen.findByText('Showing the most recent activity')).toBeTruthy();
});

it('shows a typed offline state and retries the exact filters', async () => {
  loadTimelineMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(timelinePage);

  await renderTimeline();

  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  await settleTimelineUpdates();
  expect(await screen.findByText('Gloves')).toBeTruthy();
  expect(loadTimelineMock).toHaveBeenLastCalledWith(
    { days: 30, direction: 'all', source: 'all' },
    { signal: expect.any(AbortSignal) },
  );
});

it('keeps retained activity visible with one retry when refresh fails', async () => {
  loadTimelineMock
    .mockResolvedValueOnce(timelinePage)
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Timeline unavailable' });
  const { queryClient } = await renderTimeline();
  expect(await screen.findByText('Gloves')).toBeTruthy();

  await act(async () => {
    await queryClient.refetchQueries({
      queryKey: mobileProductQueryKey({ userId: 'user-1', organizationId: 'org-1' }, 'timeline', {
        days: 30,
        direction: 'all',
        source: 'all',
      }),
    });
  });
  await settleTimelineUpdates();

  expect(await screen.findByText('Activity may be out of date')).toBeTruthy();
  expect(screen.getByText('Timeline unavailable')).toBeTruthy();
  expect(screen.getByText('Gloves')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Try again' })).toHaveLength(1);
});

it('keeps timeline quantities readable in dark mode without relying on marker color', async () => {
  jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark');
  loadTimelineMock.mockResolvedValue(timelinePage);

  await renderTimeline({ withThemeProvider: true });

  const receivedQuantity = await screen.findByText('+12');
  expect(StyleSheet.flatten(receivedQuantity.props.style).color).toBe(getPalette('dark').text);
});

it('offers an explicit back action', async () => {
  loadTimelineMock.mockResolvedValue(timelinePage);
  const onBack = jest.fn();

  await renderTimeline({ onBack });
  await screen.findByText('Gloves');
  await fireEvent.press(await screen.findByRole('button', { name: 'Back' }));

  expect(onBack).toHaveBeenCalledTimes(1);
});

it('keeps search visible and preserves filters and the list while opening and closing event details', async () => {
  loadTimelineMock.mockResolvedValue(timelinePage);
  await renderTimeline();
  expect(await screen.findByLabelText('Find an item')).toBeTruthy();
  expect(screen.queryByText('Filter activity')).toBeNull();
  await fireEvent.changeText(screen.getByLabelText('Find an item'), 'Gloves');
  await settleTimelineUpdates();
  const listBefore = screen.getByTestId('timeline-list');
  await fireEvent.press(screen.getByRole('button', { name: /Received Gloves/ }));
  expect(screen.getByText('Event details')).toBeTruthy();
  expect(screen.getByText('More details unavailable')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Back to activity' }));
  expect(screen.queryByText('Event details')).toBeNull();
  expect(screen.getByLabelText('Find an item').props.value).toBe('Gloves');
  expect(screen.getByTestId('timeline-list')).toBe(listBefore);
  expect(screen.getAllByText('Friday, Jul 31')).toHaveLength(1);
});

it('closes the filter sheet without clearing selections and offers an explicit reset', async () => {
  loadTimelineMock.mockResolvedValue(timelinePage);
  await renderTimeline();
  await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Period, 7 days' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Show activity' }));
  await settleTimelineUpdates();
  expect(screen.queryByText('Filter activity')).toBeNull();
  expect(screen.getByText('7 days')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Filters' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Clear filters' }));
  await settleTimelineUpdates();
  expect(loadTimelineMock).toHaveBeenLastCalledWith(
    { days: 30, direction: 'all', source: 'all' },
    { signal: expect.any(AbortSignal) },
  );
});

async function renderTimeline({
  onBack = jest.fn(),
  withThemeProvider = false,
}: Readonly<{ onBack?: jest.Mock; withThemeProvider?: boolean }> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    const content = withThemeProvider ? (
      <AppThemeProvider
        preferences={{ colorMode: 'dark', reduceMotion: false, textSize: 'default' }}
      >
        {children}
      </AppThemeProvider>
    ) : (
      children
    );
    return <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>;
  }
  const rendered = await render(<TimelineScreen bootstrap={bootstrap} onBack={onBack} />, {
    wrapper: Wrapper,
  });
  await settleTimelineUpdates();
  return {
    ...rendered,
    queryClient,
  };
}

async function settleTimelineUpdates(): Promise<void> {
  await flushQueryNotificationActs();
  await flushVirtualizedListBatches();
}
