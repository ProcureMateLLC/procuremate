import {
  MOBILE_API_VERSION,
  type MobileTimelineChangeDetail,
  type MobileTimelineEvent,
  type MobileTimelineEventDetail,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { ComponentProps, PropsWithChildren } from 'react';

import { undoChange } from '../../../lib/api/inventory';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import { AppThemeProvider } from '../../../theme/use-app-theme';
import { TimelineEventDetails } from '../timeline-event-details';

jest.mock('../../../lib/api/inventory', () => ({ undoChange: jest.fn() }));

const mockedUndo = jest.mocked(undoChange);
const clients = new Set<QueryClient>();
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
    item_edit: true,
  },
  unreadNotifications: 0,
  serverTime: '2026-09-15T12:00:00.000Z',
} as const satisfies ReadyMobileBootstrap;

const detail: MobileTimelineEventDetail = {
  kind: 'change',
  state: 'applied',
  before: 9,
  after: 12,
  unit: 'boxes',
  itemId: 'item-1',
  roomId: 'room-1',
  fromRoomId: null,
  toRoomId: null,
  actorId: 'user-1',
  note: 'Shelf count checked',
  rawChangeIds: ['change-1'],
  undoOfChangeId: null,
  undoneByChangeId: null,
  undoable: true,
  children: [],
};

const event: MobileTimelineEvent = {
  id: 'change-1',
  when: '2026-09-15T12:00:00.000Z',
  event: 'adjusted',
  source: 'manual',
  item: 'Gloves',
  quantity: 3,
  delta: 3,
  room: 'Supply',
  fromRoom: null,
  toRoom: null,
  who: 'Alex Stone',
  count: 1,
  detail,
};

beforeEach(() => mockedUndo.mockReset());

afterEach(async () => {
  await flushQueryNotificationActs();
  await cleanup();
  for (const client of clients) client.clear();
  clients.clear();
});

it('shows recorded balances and notes without inventing zero for unknown counts', async () => {
  const view = await renderDetails();
  expect(screen.getByText('9')).toBeTruthy();
  expect(screen.getByText('12')).toBeTruthy();
  expect(screen.getByText('Shelf count checked')).toBeTruthy();

  await view.rerender(
    <TimelineEventDetails
      {...view.props}
      event={{ ...event, detail: { ...detail, before: null, after: null } }}
    />,
  );
  expect(screen.getAllByText('Unavailable')).toHaveLength(2);
  expect(screen.queryByText('0')).toBeNull();
});

it('explains missing details from an older server and offers no correction', async () => {
  const legacyEvent = { ...event };
  delete legacyEvent.detail;
  await renderDetails({ event: legacyEvent });
  expect(screen.getByText('More details unavailable')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Undo this change' })).toBeNull();
  expect(screen.queryByRole('button', { name: /View item/ })).toBeNull();
});

it('requires confirmation, submits a pending undo once, and refreshes only this account', async () => {
  let resolveUndo!: (receipt: { correction_change_id: string }) => void;
  mockedUndo.mockReturnValue(
    new Promise((resolve) => {
      resolveUndo = resolve;
    }),
  );
  const { queryClient, props } = await renderDetails();
  const scope = { userId: 'user-1', organizationId: 'org-1' };
  const timelineKey = mobileProductQueryKey(scope, 'timeline');
  const inventoryKey = mobileProductQueryKey(scope, 'inventory');
  const otherKey = mobileProductQueryKey({ userId: 'user-2', organizationId: 'org-2' }, 'timeline');
  queryClient.setQueryData(timelineKey, { events: [] });
  queryClient.setQueryData(inventoryKey, { items: [] });
  queryClient.setQueryData(otherKey, { events: [] });

  await fireEvent.press(screen.getByRole('button', { name: 'Undo this change' }));
  expect(mockedUndo).not.toHaveBeenCalled();
  expect(screen.getByText('Undo this recorded change?')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm undo' }));
  const pendingButton = screen.getByRole('button', { name: 'Loading Confirm undo' });
  expect(pendingButton.props.accessibilityState.disabled).toBe(true);
  await fireEvent.press(pendingButton);
  expect(mockedUndo).toHaveBeenCalledTimes(1);
  expect(mockedUndo).toHaveBeenCalledWith({ changeId: 'change-1' });
  expect(props.onClose).not.toHaveBeenCalled();

  await act(async () => resolveUndo({ correction_change_id: 'correction-1' }));
  await waitFor(() => expect(queryClient.getQueryState(timelineKey)?.isInvalidated).toBe(true));
  expect(queryClient.getQueryState(inventoryKey)?.isInvalidated).toBe(true);
  expect(queryClient.getQueryState(otherKey)?.isInvalidated).toBe(false);
  expect(props.onClose).toHaveBeenCalledTimes(1);
});

it('blocks an already-open confirmation when the activity becomes stale', async () => {
  const view = await renderDetails();
  await fireEvent.press(screen.getByRole('button', { name: 'Undo this change' }));
  await view.rerender(<TimelineEventDetails {...view.props} stale />);
  const confirm = screen.getByRole('button', { name: 'Confirm undo' });
  expect(confirm.props.accessibilityState.disabled).toBe(true);
  await fireEvent.press(confirm);
  expect(mockedUndo).not.toHaveBeenCalled();
});

it('keeps the original when confirmation is cancelled', async () => {
  await renderDetails();
  await fireEvent.press(screen.getByRole('button', { name: 'Undo this change' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Keep change' }));
  expect(screen.queryByText('Undo this recorded change?')).toBeNull();
  expect(mockedUndo).not.toHaveBeenCalled();
});

it('shows a failed correction without claiming it was applied', async () => {
  mockedUndo.mockRejectedValue(new Error('Conflict'));
  const { props } = await renderDetails();
  await fireEvent.press(screen.getByRole('button', { name: 'Undo this change' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm undo' }));
  expect(
    await screen.findByText('Could not undo this change. Refresh activity and try again.'),
  ).toBeTruthy();
  expect(props.onClose).not.toHaveBeenCalled();
});

it('disables corrections for stale events and hides them when the capability is off', async () => {
  const view = await renderDetails({ stale: true });
  const undoButton = screen.getByRole('button', { name: 'Undo this change' });
  expect(undoButton.props.accessibilityState.disabled).toBe(true);
  await fireEvent.press(undoButton);
  expect(screen.queryByText('Undo this recorded change?')).toBeNull();
  expect(mockedUndo).not.toHaveBeenCalled();

  await view.rerender(
    <TimelineEventDetails
      {...view.props}
      stale={false}
      bootstrap={{ ...bootstrap, capabilities: { ...bootstrap.capabilities, item_edit: false } }}
    />,
  );
  expect(screen.queryByRole('button', { name: 'Undo this change' })).toBeNull();
});

it('shows grouped raw changes and undoes only the eligible child', async () => {
  mockedUndo.mockResolvedValue({ correction_change_id: 'correction-1' });
  const child: MobileTimelineChangeDetail = {
    id: 'child-1',
    when: event.when,
    delta: 3,
    before: 9,
    after: 12,
    source: 'manual',
    actorId: 'user-1',
    who: 'Alex Stone',
    note: 'First count',
    undoOfChangeId: null,
    undoneByChangeId: null,
    undoable: true,
  };
  await renderDetails({
    event: {
      ...event,
      id: 'group-1',
      count: 3,
      detail: {
        ...detail,
        undoable: false,
        rawChangeIds: ['child-1', 'child-2', 'child-3'],
        children: [
          child,
          {
            ...child,
            id: 'child-2',
            note: 'Already corrected',
            undoneByChangeId: 'child-3',
            undoable: false,
          },
          {
            ...child,
            id: 'child-3',
            note: 'Correction record',
            undoOfChangeId: 'child-2',
            undoable: false,
          },
        ],
      },
    },
  });
  expect(screen.getByText('Changes in this group')).toBeTruthy();
  expect(screen.getByText('First count')).toBeTruthy();
  expect(screen.getByText('Already corrected')).toBeTruthy();
  expect(screen.getByText('Correction record')).toBeTruthy();
  expect(screen.getByText('Reversed by a later correction.')).toBeTruthy();
  expect(screen.getByText('Reverses an earlier change.')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Undo this change' })).toHaveLength(1);
  await fireEvent.press(screen.getByRole('button', { name: 'Undo this change' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm undo' }));
  expect(mockedUndo).toHaveBeenCalledWith({ changeId: 'child-1' });
});

it('closes a group after one undo so other eligible children cannot use stale counts', async () => {
  mockedUndo.mockResolvedValue({ correction_change_id: 'correction-1' });
  const child: MobileTimelineChangeDetail = {
    id: 'child-1',
    when: event.when,
    delta: 3,
    before: 9,
    after: 12,
    source: 'manual',
    actorId: 'user-1',
    who: 'Alex Stone',
    note: null,
    undoOfChangeId: null,
    undoneByChangeId: null,
    undoable: true,
  };
  const { props } = await renderDetails({
    event: {
      ...event,
      id: 'group-1',
      count: 2,
      detail: {
        ...detail,
        undoable: false,
        rawChangeIds: ['child-1', 'child-2'],
        children: [child, { ...child, id: 'child-2', before: 12, after: 15 }],
      },
    },
  });
  const childActions = screen.getAllByRole('button', { name: 'Undo this change' });
  expect(childActions).toHaveLength(2);
  await fireEvent.press(childActions[0]!);
  await fireEvent.press(screen.getByRole('button', { name: 'Confirm undo' }));
  await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
  expect(mockedUndo).toHaveBeenCalledTimes(1);
  expect(mockedUndo).toHaveBeenCalledWith({ changeId: 'child-1' });
});

it.each([
  ['corrected', 'Corrected', 'A later correction reversed this change.'],
  [
    'correction',
    'Correction',
    'This correction reverses an earlier change. Both records stay in history.',
  ],
] as const)(
  'describes a %s record and preserves correction history',
  async (state, label, explanation) => {
    await renderDetails({
      event: {
        ...event,
        detail: {
          ...detail,
          state,
          undoable: false,
          undoneByChangeId: state === 'corrected' ? 'correction-1' : null,
          undoOfChangeId: state === 'correction' ? 'original-1' : null,
        },
      },
    });
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.getByText(explanation)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Undo this change' })).toBeNull();
  },
);

it('navigates using recorded item and room IDs', async () => {
  const view = await renderDetails();
  await fireEvent.press(screen.getByRole('button', { name: /View item/ }));
  await fireEvent.press(screen.getByRole('button', { name: /View room/ }));
  expect(view.props.onItemPress).toHaveBeenCalledWith('item-1');
  expect(view.props.onRoomPress).toHaveBeenCalledWith('room-1');
  expect(view.props.onClose).toHaveBeenCalledTimes(2);
});

it('opens the recorded source and destination rooms for an internal move', async () => {
  const view = await renderDetails({
    event: {
      ...event,
      event: 'moved',
      source: 'move',
      room: null,
      fromRoom: 'Supply',
      toRoom: 'Clinic',
      detail: {
        ...detail,
        kind: 'transfer',
        roomId: null,
        fromRoomId: 'source-id',
        toRoomId: 'destination-id',
        undoable: false,
      },
    },
  });
  expect(screen.getByText('Total stock did not change.')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: /View source room/ }));
  await fireEvent.press(screen.getByRole('button', { name: /View destination room/ }));
  expect(view.props.onRoomPress).toHaveBeenNthCalledWith(1, 'source-id');
  expect(view.props.onRoomPress).toHaveBeenNthCalledWith(2, 'destination-id');
});

async function renderDetails(overrides: Partial<ComponentProps<typeof TimelineEventDetails>> = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(queryClient);
  const props = {
    event,
    bootstrap,
    stale: false,
    onClose: jest.fn(),
    onItemPress: jest.fn(),
    onRoomPress: jest.fn(),
    ...overrides,
  };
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
  const result = await render(<TimelineEventDetails {...props} />, { wrapper: Wrapper });
  return { ...result, props, queryClient };
}
