import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileInventoryItem,
  type MobileInventoryPage,
  type MobileRecountPlan,
  type MobileRecountRoom,
  type MobileScanCommitReceipt,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadInventory } from '../../../lib/api/inventory';
import { loadRecountPlan } from '../../../lib/api/recount';
import { commitScanCount } from '../../../lib/api/scan';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { flushQueryNotificationActs } from '../../../test/query-notification-act';
import {
  ids,
  inventoryPage,
  moveInventoryItem,
  recountPlan,
  stockedRoom,
} from '../../../test/tracking-fixtures';
import { RecountScreen } from '../recount-screen';
import type { RecountTarget } from '../route-params';
jest.mock('../shelf-capture', () => ({ ShelfCapture: () => null }));

jest.mock('../../../lib/api/inventory', () => ({ loadInventory: jest.fn() }));
jest.mock('../../../lib/api/recount', () => ({ loadRecountPlan: jest.fn() }));
jest.mock('../../../lib/api/scan', () => ({ commitScanCount: jest.fn() }));

const loadInventoryMock = jest.mocked(loadInventory);
const loadRecountPlanMock = jest.mocked(loadRecountPlan);
const commitScanCountMock = jest.mocked(commitScanCount);
const testQueryClients = new Set<QueryClient>();

const MASKS_ID = '11111111-1111-4111-8111-111111111112';
const masks: MobileInventoryItem = {
  ...moveInventoryItem,
  id: MASKS_ID,
  displayName: 'Masks',
  quantityOnHand: 9,
};

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'homeless_shelter' },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: true,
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

const scope = { userId: bootstrap.user.id, organizationId: bootstrap.organization.id };

function page(overrides: Partial<MobileInventoryPage>): MobileInventoryPage {
  return { items: [], nextCursor: null, total: 0, ...overrides };
}

function receipt(overrides: Partial<MobileScanCommitReceipt> = {}): MobileScanCommitReceipt {
  return {
    commit_id: '55555555-5555-4555-8555-555555555555',
    room_id: ids.room,
    line_count: 0,
    applied: [],
    replayed: false,
    ...overrides,
  };
}

beforeEach(() => {
  loadInventoryMock.mockReset();
  loadRecountPlanMock.mockReset().mockResolvedValue(recountPlan);
  commitScanCountMock.mockReset();
});

afterEach(async () => {
  await flushQueryNotificationActs();
  await cleanup();
  await Promise.all([...testQueryClients].map((queryClient) => queryClient.cancelQueries()));
  await flushQueryNotificationActs();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('loads every page of the room before showing a single line', async () => {
  let resolveSecondPage: (page: MobileInventoryPage) => void = () => undefined;
  loadInventoryMock
    .mockResolvedValueOnce(page({ items: [moveInventoryItem], nextCursor: 'cursor-1', total: 2 }))
    .mockImplementationOnce(
      () =>
        new Promise<MobileInventoryPage>((resolve) => {
          resolveSecondPage = resolve;
        }),
    );

  await renderRecount();

  expect(await screen.findByText('Room 1 of 2 · Supply')).toBeTruthy();
  expect(screen.getByText('Never counted')).toBeTruthy();
  expect(screen.getByLabelText('Loading what is in Supply')).toBeTruthy();
  expect(screen.queryByLabelText('Gloves count')).toBeNull();
  expect(loadInventoryMock.mock.calls.map(([query]) => query)).toEqual([
    { room: ids.room, limit: 100, cursor: undefined },
    { room: ids.room, limit: 100, cursor: 'cursor-1' },
  ]);

  await act(async () => {
    resolveSecondPage(page({ items: [masks], nextCursor: null, total: 2 }));
  });

  expect(screen.getByLabelText('Gloves count')).toBeTruthy();
  expect(screen.getByLabelText('Masks count')).toBeTruthy();
  expect(screen.getAllByText('Unchanged')).toHaveLength(2);
});

it('sends every line — edited or not — and shows what differed before moving on', async () => {
  loadInventoryMock.mockResolvedValue(page({ items: [moveInventoryItem, masks], total: 2 }));
  commitScanCountMock.mockResolvedValue(
    receipt({
      line_count: 2,
      applied: [
        {
          inventory_item_id: ids.item,
          change_id: '66666666-6666-4666-8666-666666666661',
          previous_quantity: 4,
          counted_quantity: 3,
        },
      ],
    }),
  );
  const { onDone, queryClient } = await renderRecount();
  queryClient.setQueryData(mobileProductQueryKey(scope, 'today'), { snapshot: true });
  await screen.findByLabelText('Gloves count');

  await fireEvent.changeText(screen.getByLabelText('Gloves count'), '3');
  expect(screen.getAllByText('Unchanged')).toHaveLength(1);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });
  await flushQueryNotificationActs();

  expect(commitScanCountMock).toHaveBeenCalledTimes(1);
  expect(commitScanCountMock).toHaveBeenCalledWith({
    idempotencyKey: expect.stringMatching(/^recount-[0-9a-f-]+$/),
    roomId: ids.room,
    lines: [
      { inventory_item_id: ids.item, counted_quantity: 3 },
      { inventory_item_id: MASKS_ID, counted_quantity: 9 },
    ],
  });
  expect(screen.getByRole('header', { name: '1 of 2 differed' })).toBeTruthy();
  expect(screen.getByText('Gloves 4 → 3 (−1)')).toBeTruthy();
  expect(screen.getByText('Every other line matched. The counts are updated.')).toBeTruthy();
  // A landed count refreshes the plan (freshness, re-read because this screen
  // watches it) and Today (the nudge, marked for its next reader).
  expect(loadRecountPlanMock).toHaveBeenCalledTimes(2);
  expect(queryClient.getQueryState(mobileProductQueryKey(scope, 'today'))?.isInvalidated).toBe(
    true,
  );

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Next room' }));
  });
  expect(await screen.findByText('Room 2 of 2 · Stocked Closet')).toBeTruthy();
  expect(screen.getByText('Counted 2 days ago · Last count matched')).toBeTruthy();
  expect(onDone).not.toHaveBeenCalled();
});

it('keeps the walk in the order the plan first arrived, even when a save re-sorts the plan', async () => {
  // The server orders never → stale → aging → fresh, so a room that was just
  // saved becomes fresh and moves to the back of the list on the refetch.
  const [supply, stockedCloset] = recountPlan.rooms as [MobileRecountRoom, MobileRecountRoom];
  const reorderedPlan: MobileRecountPlan = {
    ...recountPlan,
    rooms: [
      stockedCloset,
      {
        ...supply,
        lastCountedAt: '2026-07-31T12:00:00.000Z',
        freshness: { tier: 'fresh', label: 'Counted today', sublabel: 'Last count matched' },
        suggested: false,
      },
    ],
  };
  loadRecountPlanMock
    .mockReset()
    .mockResolvedValueOnce(recountPlan)
    .mockResolvedValue(reorderedPlan);
  loadInventoryMock.mockResolvedValue(inventoryPage);
  commitScanCountMock.mockResolvedValue(receipt({ line_count: 1 }));
  const { onDone } = await renderRecount();
  await screen.findByLabelText('Gloves count');

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });
  await flushQueryNotificationActs();
  expect(loadRecountPlanMock).toHaveBeenCalledTimes(2);

  // The finding stays on screen for the room it belongs to…
  expect(screen.getByText('Room 1 of 2 · Supply')).toBeTruthy();
  expect(screen.getByRole('header', { name: 'Every line matched' })).toBeTruthy();
  // …while the freshness under the header is the live one.
  expect(screen.getByText('Counted today · Last count matched')).toBeTruthy();
  expect(screen.queryByText('Never counted')).toBeNull();

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Next room' }));
  });
  // The next room is the one that was second when the walk began — not
  // Supply again, and the walk finishes from it.
  expect(await screen.findByText('Room 2 of 2 · Stocked Closet')).toBeTruthy();
  await screen.findByLabelText('Gloves count');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Skip this room' }));
  });
  expect(onDone).toHaveBeenCalledTimes(1);
  expect(commitScanCountMock).toHaveBeenCalledTimes(1);
});

it('holds the replay key across a failed save and spends it only on success', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  commitScanCountMock
    .mockRejectedValueOnce({ kind: 'offline', status: 0, message: 'You appear to be offline' })
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Try later' })
    .mockResolvedValueOnce(receipt({ line_count: 1 }))
    .mockResolvedValueOnce(receipt({ line_count: 1, room_id: stockedRoom.id }));
  await renderRecount();
  await screen.findByLabelText('Gloves count');

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });
  expect(
    screen.getByRole('alert', { name: 'Reconnect to save this count. Your numbers are kept.' }),
  ).toBeTruthy();
  // Controls are back: the numbers stay editable and Save is offered again.
  expect(screen.getByLabelText('Gloves count').props.value).toBe('4');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });
  expect(
    screen.getByRole('alert', {
      name: 'Could not save this room. Your numbers are kept — try again.',
    }),
  ).toBeTruthy();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });
  expect(screen.getByRole('header', { name: 'Every line matched' })).toBeTruthy();
  expect(
    screen.getByText('Counted and saved. The shelves match what ProcureMate had.'),
  ).toBeTruthy();

  // Every attempt on the room rode ONE key; the next room's save is a new one.
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Next room' }));
  });
  await screen.findByLabelText('Gloves count');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });
  const keys = commitScanCountMock.mock.calls.map(([input]) => input.idempotencyKey);
  expect(keys).toHaveLength(4);
  expect(keys[0]).toMatch(/^recount-/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).toBe(keys[0]);
  expect(keys[3]).toMatch(/^recount-/);
  expect(keys[3]).not.toBe(keys[0]);
});

it('splits a room past the server cap into numbered chunks under one key and merges the receipts', async () => {
  const items = Array.from({ length: 101 }, (_, index) => ({
    ...moveInventoryItem,
    id: `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`,
    displayName: `Item ${index + 1}`,
    quantityOnHand: index,
  }));
  loadInventoryMock
    .mockResolvedValueOnce(page({ items: items.slice(0, 100), nextCursor: 'cursor-1', total: 101 }))
    .mockResolvedValueOnce(page({ items: items.slice(100), total: 101 }));
  commitScanCountMock.mockResolvedValueOnce(receipt({ line_count: 100 })).mockResolvedValueOnce(
    receipt({
      line_count: 1,
      applied: [
        {
          inventory_item_id: items[100]!.id,
          change_id: '66666666-6666-4666-8666-666666666661',
          previous_quantity: 100,
          counted_quantity: 102,
        },
      ],
    }),
  );
  await renderRecount();
  await screen.findByLabelText('Item 101 count');

  await fireEvent.changeText(screen.getByLabelText('Item 101 count'), '102');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });

  const calls = commitScanCountMock.mock.calls.map(([input]) => input);
  expect(calls.map((input) => input.lines.length)).toEqual([100, 1]);
  const stem = calls[0]!.idempotencyKey.replace(/:0$/, '');
  expect(stem).toMatch(/^recount-/);
  expect(calls.map((input) => input.idempotencyKey)).toEqual([`${stem}:0`, `${stem}:1`]);
  expect(calls[1]!.lines).toEqual([{ inventory_item_id: items[100]!.id, counted_quantity: 102 }]);
  expect(screen.getByRole('header', { name: '1 of 101 differed' })).toBeTruthy();
  expect(screen.getByText('Item 101 100 → 102 (+2)')).toBeTruthy();
});

it('skips a room without writing and finishes on the last room', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  const { onDone } = await renderRecount();
  await screen.findByLabelText('Gloves count');

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Skip this room' }));
  });
  expect(await screen.findByText('Room 2 of 2 · Stocked Closet')).toBeTruthy();
  await screen.findByLabelText('Gloves count');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Skip this room' }));
  });

  expect(commitScanCountMock).not.toHaveBeenCalled();
  expect(onDone).toHaveBeenCalledTimes(1);
});

it('counts one room when the target names it, and Done finishes from that room', async () => {
  loadInventoryMock.mockResolvedValue(inventoryPage);
  commitScanCountMock.mockResolvedValue(receipt({ line_count: 1 }));
  const { onDone } = await renderRecount({ target: { kind: 'room', roomId: ids.room } });

  expect(await screen.findByText('Room 1 of 1 · Supply')).toBeTruthy();
  await screen.findByLabelText('Gloves count');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save this room' }));
  });
  expect(screen.getByRole('header', { name: 'Every line matched' })).toBeTruthy();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Done' }));
  });

  expect(onDone).toHaveBeenCalledTimes(1);
});

it('reports a room the plan does not carry instead of widening to every room', async () => {
  const { onBack } = await renderRecount({
    target: { kind: 'room', roomId: '77777777-7777-4777-8777-777777777777' },
  });

  expect(await screen.findByText('That room is not here')).toBeTruthy();
  expect(screen.queryByLabelText('Gloves count')).toBeNull();
  expect(loadInventoryMock).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Choose another room' }));
  expect(onBack).toHaveBeenCalled();
});

it('never shows a blank: an empty room, no rooms at all, an offline plan, and a flag-off phone all say so', async () => {
  loadInventoryMock.mockResolvedValue(page({}));
  await renderRecount();
  expect(await screen.findByText('Nothing is stocked here yet')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Skip this room' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save this room' })).toBeNull();
  await cleanup();

  loadRecountPlanMock.mockResolvedValue({ ...recountPlan, rooms: [] });
  await renderRecount();
  expect(await screen.findByText('No rooms to count yet')).toBeTruthy();
  await cleanup();

  loadRecountPlanMock.mockRejectedValue({ kind: 'offline', message: 'You appear to be offline' });
  await renderRecount();
  expect(await screen.findByText("You're offline")).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  await cleanup();

  loadRecountPlanMock.mockResolvedValue(recountPlan);
  loadInventoryMock.mockClear();
  await renderRecount({
    bootstrap: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, atomic_scan_commit: false },
    },
  });
  expect(await screen.findByText('Counting is off on this phone')).toBeTruthy();
  expect(loadInventoryMock).not.toHaveBeenCalled();
});

it('offers a failed room load a retry and a way past it', async () => {
  loadInventoryMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(inventoryPage);
  await renderRecount();

  expect(await screen.findByText("You're offline")).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Skip this room' })).toBeTruthy();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  });
  expect(await screen.findByLabelText('Gloves count')).toBeTruthy();
});

type RenderOptions = Readonly<{
  bootstrap?: ReadyMobileBootstrap;
  plan?: MobileRecountPlan;
  target?: RecountTarget;
}>;

async function renderRecount(options: RenderOptions = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  const onBack = jest.fn();
  const onDone = jest.fn();
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const rendered = await render(
    <RecountScreen
      bootstrap={options.bootstrap ?? bootstrap}
      onBack={onBack}
      onDone={onDone}
      target={options.target ?? { kind: 'plan' }}
    />,
    { wrapper: Wrapper },
  );
  await flushQueryNotificationActs();
  return { ...rendered, onBack, onDone, queryClient };
}
