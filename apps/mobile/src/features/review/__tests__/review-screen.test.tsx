import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileReviewPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadInventory } from '../../../lib/api/inventory';
import { decideReview, loadReviewPage } from '../../../lib/api/review';
import {
  ambiguousReviewItem,
  ids,
  inventoryPage,
  questionReviewItem,
  reviewItem,
  webcamReviewItem,
} from '../../../test/tracking-fixtures';
import { ReviewScreen } from '../review-screen';

// The camera card's extras answer as a server without them does (a 404), so
// these cards are today's; `camera-card-extras.test.tsx` covers the extras.
jest.mock('../../../lib/api/review', () => ({
  addReviewToRoom: jest.fn(),
  decideReview: jest.fn(),
  loadReviewExtras: jest.fn(() =>
    Promise.reject({ kind: 'not_found', status: 404, message: 'Not found' }),
  ),
  loadReviewItem: jest.fn(),
  loadReviewPage: jest.fn(),
}));
jest.mock('../../../lib/api/inventory', () => ({ loadInventory: jest.fn() }));

const loadReviewPageMock = jest.mocked(loadReviewPage);
const decideReviewMock = jest.mocked(decideReview);
const loadInventoryMock = jest.mocked(loadInventory);
const testQueryClients = new Set<QueryClient>();

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'homeless_shelter' },
  role: 'staff',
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

const readOnlyBootstrap = {
  ...bootstrap,
  capabilities: { ...bootstrap.capabilities, review_decision: false },
} as const satisfies MobileBootstrap;

const scope = ['mobile', 'product', 'user-1', 'org-1'] as const;

function page(
  items: MobileReviewPage['items'],
  nextCursor: string | null = null,
): MobileReviewPage {
  return { items, nextCursor, total: items.length };
}

beforeEach(() => {
  loadReviewPageMock.mockReset();
  decideReviewMock.mockReset();
  loadInventoryMock.mockReset().mockResolvedValue(inventoryPage);
});

afterEach(() => {
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('renders both camera sources: a photo-backed webcam capture and a queued detection', async () => {
  loadReviewPageMock.mockResolvedValue(page([webcamReviewItem, reviewItem]));

  await renderScreen();

  expect(await screen.findByText('Review')).toBeTruthy();
  expect(await screen.findByText('2 waiting')).toBeTruthy();
  expect(screen.getByText('+3 Gloves')).toBeTruthy();
  expect(screen.getByText('2 Gloves taken')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  const rows = await screen.findAllByRole('button', { name: /^Review change:/ });
  await fireEvent.press(rows[0]!);
  expect(screen.getByRole('header', { name: 'Review a change' })).toBeTruthy();
  expect(screen.getByLabelText('Camera photo of Supply')).toBeTruthy();
  expect(screen.queryByText(/No review picture is available on this phone/)).toBeNull();
  expect(screen.getByText('Very sure')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Confirm' })).toHaveLength(1);
  await fireEvent.press(screen.getByRole('button', { name: 'Back to reviews' }));
  await fireEvent.press((await screen.findAllByRole('button', { name: /^Review change:/ }))[1]!);
  expect(screen.getByText('Fairly sure')).toBeTruthy();
  expect(screen.getAllByRole('button', { name: 'Confirm' })).toHaveLength(1);
  expect(loadReviewPageMock).toHaveBeenCalledWith(
    { cursor: undefined },
    { signal: expect.any(AbortSignal) },
  );
});

it('shows a text-v1 record as its question, with Name the item as the only way forward', async () => {
  loadReviewPageMock.mockResolvedValue(page([questionReviewItem]));

  await renderScreen();
  await openFirstReview();

  expect(
    await screen.findByText('2 moved at Supply. What was it, and did it arrive or leave?'),
  ).toBeTruthy();
  expect(screen.queryByLabelText(/Camera photo of/)).toBeNull();
  expect(screen.getByText(/Check the shelf or review on the facility/)).toBeTruthy();
  expect(screen.getByText('2 Unidentified item — taken or added?')).toBeTruthy();
  expect(screen.getByText('Needs your answer')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Name the item' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
});

it('confirms a queued detection with the exact approve_items body and removes the card', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  decideReviewMock.mockResolvedValue({ status: 'approved' });

  const { queryClient } = await renderScreen();
  await openFirstReview();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
  });

  expect(decideReviewMock).toHaveBeenCalledWith({
    source: 'inference_result',
    id: ids.inference,
    decision: {
      action: 'approve_items',
      items: [{ source_index: 0, inventory_item_id: ids.item, quantity: -2 }],
    },
  });
  await waitFor(() => expect(screen.queryByText('2 Gloves taken')).toBeNull());
  expect(await screen.findByText("You're all caught up")).toBeTruthy();
  for (const family of ['review', 'review-item', 'today', 'inventory', 'inventory-item']) {
    expect(invalidate).toHaveBeenCalledWith({ queryKey: [...scope, family] });
  }
});

it('confirms a webcam capture with the exact whole-record approve body', async () => {
  loadReviewPageMock.mockResolvedValue(page([webcamReviewItem]));
  decideReviewMock.mockResolvedValue({ status: 'approved' });

  await renderScreen();
  await openFirstReview();

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
  });

  expect(decideReviewMock).toHaveBeenCalledWith({
    source: 'camera_event',
    id: ids.cameraEvent,
    decision: {
      action: 'approve',
      detections: [
        { inventory_item_id: ids.item, quantity: 3, confidence: 0.91, user_confirmed: true },
      ],
    },
  });
});

it('names the item from the capture-time room and sends a negative quantity for Taken', async () => {
  loadReviewPageMock.mockResolvedValue(page([questionReviewItem]));
  decideReviewMock.mockResolvedValue({ status: 'approved' });

  await renderScreen();
  await openFirstReview();

  await fireEvent.press(await screen.findByRole('button', { name: 'Name the item' }));
  // The search key follows the settled text: type and let the debounce fire
  // inside one act, so the settled update is not an orphaned render.
  await act(async () => {
    await fireEvent.changeText(screen.getByLabelText('Search products'), 'Glo');
    await new Promise((resolve) => setTimeout(resolve, 300));
  });
  await waitFor(() =>
    expect(loadInventoryMock).toHaveBeenCalledWith(
      { room: ids.room, q: 'Glo', limit: 8 },
      { signal: expect.any(AbortSignal) },
    ),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Taken' }));
  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Gloves · Supply' }));
  });
  expect(decideReviewMock).not.toHaveBeenCalled();
  await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));

  expect(decideReviewMock).toHaveBeenCalledWith({
    source: 'inference_result',
    id: ids.textResult,
    decision: {
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: ids.item, quantity: -2 }],
    },
  });
});

it('sends a positive quantity for Added and needs no toggle when the direction is known', async () => {
  loadReviewPageMock.mockResolvedValue(page([questionReviewItem, ambiguousReviewItem]));
  decideReviewMock.mockResolvedValue({ status: 'approved' });

  await renderScreen();
  await openFirstReview();

  await fireEvent.press(await screen.findByRole('button', { name: 'Name the item' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Added' }));
  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Gloves · Supply' }));
  });
  await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
  expect(decideReviewMock).toHaveBeenLastCalledWith({
    source: 'inference_result',
    id: ids.textResult,
    decision: {
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: ids.item, quantity: 2 }],
    },
  });

  await openFirstReview();
  await fireEvent.press(await screen.findByRole('button', { name: 'Name the item' }));
  expect(screen.queryByRole('button', { name: 'Taken' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Added' })).toBeNull();
  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Gloves · Supply' }));
  });
  await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
  expect(decideReviewMock).toHaveBeenLastCalledWith({
    source: 'inference_result',
    id: ids.inference,
    decision: {
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: ids.item, quantity: -2 }],
    },
  });
});

it('asks for a direction before a pick when the record did not state one', async () => {
  loadReviewPageMock.mockResolvedValue(page([questionReviewItem]));

  await renderScreen();
  await openFirstReview();

  await fireEvent.press(await screen.findByRole('button', { name: 'Name the item' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Gloves · Supply' }));

  expect(screen.getByRole('alert')).toHaveTextContent('Choose Taken or Added first.');
  expect(decideReviewMock).not.toHaveBeenCalled();
});

it('rejects the whole record as Nothing changed, only after an inline confirm', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  decideReviewMock.mockResolvedValue({ status: 'rejected' });

  await renderScreen();
  await openFirstReview();

  await fireEvent.press(await screen.findByRole('button', { name: 'Dismiss' }));
  expect(decideReviewMock).not.toHaveBeenCalled();
  expect(screen.getByText('Close this without changing any counts?')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Keep it open' }));
  expect(screen.queryByText('Close this without changing any counts?')).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: 'Dismiss' }));
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Yes, dismiss' }));
  });

  expect(decideReviewMock).toHaveBeenCalledWith({
    source: 'inference_result',
    id: ids.inference,
    decision: { action: 'reject' },
  });
  await waitFor(() => expect(screen.queryByText('2 Gloves taken')).toBeNull());
});

it('shows the issues on a blocked record and offers only Nothing changed', async () => {
  loadReviewPageMock.mockResolvedValue(
    page([{ ...reviewItem, issues: ['The camera moved rooms after this was captured.'] }]),
  );

  await renderScreen();
  await openFirstReview();

  expect(await screen.findByText('The camera moved rooms after this was captured.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Name the item' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
});

it('still offers Nothing changed when no change can apply and none needs naming', async () => {
  loadReviewPageMock.mockResolvedValue(
    page([
      {
        ...reviewItem,
        changes: [{ ...reviewItem.changes[0]!, quantity: 0, willApply: false }],
      },
    ]),
  );

  await renderScreen();
  await openFirstReview();

  expect(await screen.findByText('Gloves — how many?')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
});

it('is read-only without the review_decision capability', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem, questionReviewItem]));

  await renderScreen({ bootstrap: readOnlyBootstrap });
  await openFirstReview();

  expect(await screen.findByText('2 Gloves taken')).toBeTruthy();
  expect(screen.getAllByText('Deciding happens on the web for now.')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Confirm' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Name the item' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
});

it('treats an already-decided conflict as done: the card leaves and the caches refresh', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  decideReviewMock.mockRejectedValue({
    kind: 'conflict',
    status: 409,
    message: 'Already reviewed',
    code: 'already_reviewed',
  });

  const { queryClient } = await renderScreen();
  await openFirstReview();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
  });

  await waitFor(() => expect(screen.queryByText('2 Gloves taken')).toBeNull());
  expect(screen.getByText('Someone else already decided that one.')).toBeTruthy();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: [...scope, 'review'] });
  expect(invalidate).toHaveBeenCalledWith({ queryKey: [...scope, 'today'] });
});

// The RPCs refuse a decision with the same 409 status — removal exceeds
// quantity on hand, result source room unavailable — but nothing was applied
// and the record is still waiting. That is a refusal to show, not a
// colleague's decision to hide. The server (apps/web/lib/review/decide.ts)
// already says it in plain words with what to do next; the phone relays that
// sentence as-is and never reads the message itself.
it('keeps the card and relays what to do next when the server refuses the decision itself', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  decideReviewMock.mockRejectedValue({
    kind: 'conflict',
    status: 409,
    message:
      'The room’s count is lower than what was taken. Count the item now, then choose Nothing changed.',
    code: 'conflict',
  });

  const { queryClient } = await renderScreen();
  await openFirstReview();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
  });

  expect(screen.getByRole('alert')).toHaveTextContent(
    'The room’s count is lower than what was taken. Count the item now, then choose Nothing changed.',
  );
  expect(screen.getByText('2 Gloves taken')).toBeTruthy();
  expect(screen.queryByText('Someone else already decided that one.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Confirm' }).props.accessibilityState?.disabled).toBe(
    false,
  );
  expect(invalidate).not.toHaveBeenCalled();
});

it('keeps the card with an alert when a decision fails for any other reason', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  decideReviewMock.mockRejectedValueOnce({ kind: 'server', status: 500, message: 'boom' });
  decideReviewMock.mockResolvedValue({ status: 'approved' });

  const { queryClient } = await renderScreen();
  await openFirstReview();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
  });

  expect(screen.getByRole('alert')).toHaveTextContent('Could not save that decision. Try again.');
  expect(screen.getByText('2 Gloves taken')).toBeTruthy();
  expect(invalidate).not.toHaveBeenCalled();

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
  });
  expect(decideReviewMock).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(screen.queryByText('2 Gloves taken')).toBeNull());
});

it('says so plainly when the phone is offline for a decision', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  decideReviewMock.mockRejectedValue({ kind: 'offline', message: 'You appear to be offline' });

  await renderScreen();
  await openFirstReview();

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
  });

  expect(screen.getByRole('alert')).toHaveTextContent(
    "You're offline. Connect to the internet to decide this.",
  );
  expect(screen.getByText('2 Gloves taken')).toBeTruthy();
});

// The server lists readings oldest first, so the next page holds newer ones.
it('keeps newer observations reachable without claiming an empty page is all-clear', async () => {
  loadReviewPageMock
    .mockResolvedValueOnce(page([], '102'))
    .mockResolvedValueOnce(page([reviewItem]));
  await renderScreen();
  expect(await screen.findByText('More camera observations are waiting')).toBeTruthy();
  expect(screen.getByText('Load more to check newer camera observations.')).toBeTruthy();
  expect(screen.queryByText(/older/i)).toBeNull();
  expect(screen.queryByText("You're all caught up")).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Load more' }));
  expect(await screen.findByText('2 Gloves taken')).toBeTruthy();
  expect(loadReviewPageMock).toHaveBeenLastCalledWith(
    { cursor: '102' },
    { signal: expect.any(AbortSignal) },
  );
});

it('rewards an empty queue instead of showing a blank', async () => {
  loadReviewPageMock.mockResolvedValue(page([]));

  await renderScreen();

  expect(await screen.findByText("You're all caught up")).toBeTruthy();
  expect(
    screen.getByText('Nothing from the cameras is waiting on you. New changes will show up here.'),
  ).toBeTruthy();
  expect(screen.queryByText(/waiting$/)).toBeNull();
});

it('shows only the error panel when an empty cached list fails to refresh', async () => {
  loadReviewPageMock.mockResolvedValue(page([]));
  const { queryClient } = await renderScreen();
  expect(await screen.findByText("You're all caught up")).toBeTruthy();
  loadReviewPageMock.mockRejectedValue({ kind: 'server', status: 500, message: 'Unavailable' });

  await act(async () => {
    await queryClient.invalidateQueries({ queryKey: [...scope, 'review'] });
  });

  expect(await screen.findByText('This list may be out of date')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  expect(screen.queryByText("You're all caught up")).toBeNull();
});

it.each([
  [999, '999 waiting'],
  [1000, '1000+ waiting'],
  [3000, '1000+ waiting'],
])('labels a total of %i as %s', async (total, label) => {
  loadReviewPageMock.mockResolvedValue({ ...page([reviewItem]), total });
  await renderScreen();
  expect(await screen.findByText(label)).toBeTruthy();
});

it('separates the room and time with a readable middle dot', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  await renderScreen();
  expect(await screen.findByText(/^Supply · /)).toBeTruthy();
});

// The card opens in a screen with no pull-to-refresh, so it sends the person
// back to the list (which has one) instead of asking for a gesture that does nothing.
it('explains that a missing decision is no longer waiting', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  decideReviewMock.mockRejectedValue({ kind: 'not_found', status: 404, message: 'Not found' });
  await renderScreen();
  await openFirstReview();
  await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));

  expect(screen.getByRole('alert')).toHaveTextContent(
    "This change is no longer waiting. Go back to the list to see what's left.",
  );
  expect(screen.queryByText(/pull down/i)).toBeNull();
});

it('keeps an edited item confirmable without the retired photo enrollment', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  await renderScreen();
  await openFirstReview();
  await fireEvent.press(await screen.findByRole('button', { name: 'Edit' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Change item' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Gloves · Supply' }));

  expect(screen.queryByRole('button', { name: /reference\s+photo/i })).toBeNull();
  expect(screen.getByRole('button', { name: 'Confirm' })).toBeEnabled();
  expect(screen.getByRole('button', { name: 'Change item' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Dismiss' })).toBeTruthy();
});

it('loads the next page through the server cursor', async () => {
  loadReviewPageMock
    .mockResolvedValueOnce({ items: [reviewItem], nextCursor: '2', total: 2 })
    .mockResolvedValueOnce({ items: [webcamReviewItem], nextCursor: null, total: 2 });

  await renderScreen();

  await fireEvent.press(await screen.findByRole('button', { name: 'Load more' }));

  await waitFor(() =>
    expect(loadReviewPageMock).toHaveBeenLastCalledWith(
      { cursor: '2' },
      { signal: expect.any(AbortSignal) },
    ),
  );
  expect(await screen.findByText('+3 Gloves')).toBeTruthy();
  expect(screen.getByText('2 Gloves taken')).toBeTruthy();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull());
});

it.each([
  {
    label: 'offline',
    problem: { kind: 'offline', message: 'You appear to be offline' },
    title: "You're offline",
    description: 'Connect to the internet to see what the cameras noticed.',
  },
  {
    label: 'error',
    problem: { kind: 'server', status: 500, message: 'boom' },
    title: 'Changes could not load',
    description: 'boom',
  },
])('shows the $label state with a retry', async ({ problem, title, description }) => {
  loadReviewPageMock.mockRejectedValueOnce(problem).mockResolvedValue(page([reviewItem]));

  await renderScreen();

  expect(await screen.findByText(title)).toBeTruthy();
  expect(screen.getByText(description)).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('2 Gloves taken')).toBeTruthy();
  expect(loadReviewPageMock).toHaveBeenCalledTimes(2);
});

it('greys out Yes, nothing changed while another decision on the card is in flight', async () => {
  loadReviewPageMock.mockResolvedValue(page([reviewItem]));
  let settle: (receipt: { status: 'approved' }) => void = () => undefined;
  decideReviewMock.mockReturnValue(
    new Promise((resolve) => {
      settle = resolve;
    }),
  );

  await renderScreen();
  await openFirstReview();

  await fireEvent.press(await screen.findByRole('button', { name: 'Dismiss' }));
  // The press's own promise stays open until `settle`; awaiting it here would
  // wait on the very in-flight state the test is looking at.
  await act(async () => {
    void fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
  });

  const reject = screen.getByRole('button', { name: 'Yes, dismiss' });
  expect(reject.props.accessibilityState?.disabled).toBe(true);
  await fireEvent.press(reject);
  expect(decideReviewMock).toHaveBeenCalledTimes(1);
  expect(decideReviewMock).toHaveBeenCalledWith(
    expect.objectContaining({ decision: expect.objectContaining({ action: 'approve_items' }) }),
  );

  await act(async () => {
    settle({ status: 'approved' });
  });
  await waitFor(() => expect(screen.queryByText('2 Gloves taken')).toBeNull());
});

it('tells the truth when nothing in the room matches: the search stays in the room', async () => {
  loadReviewPageMock.mockResolvedValue(page([questionReviewItem]));
  loadInventoryMock.mockResolvedValue({ ...inventoryPage, items: [] });

  await renderScreen();
  await openFirstReview();

  await fireEvent.press(await screen.findByRole('button', { name: 'Name the item' }));
  expect(await screen.findByText('No matching product')).toBeTruthy();
  expect(
    screen.getByText(
      'Nothing is stocked in this room yet. Add the item to the room first, then come back to name it.',
    ),
  ).toBeTruthy();

  await act(async () => {
    await fireEvent.changeText(screen.getByLabelText('Search products'), 'Gloves');
    await new Promise((resolve) => setTimeout(resolve, 300));
  });

  expect(
    await screen.findByText(
      'No product by that name in this room. Check the spelling, or add it to the room first.',
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/search everywhere/)).toBeNull();
});

// A record with no room (the camera was never assigned one) searches the
// whole organisation, so the copy must not promise a room that is not there.
it('says the search covers every room when the record has no room', async () => {
  loadReviewPageMock.mockResolvedValue(
    page([{ ...questionReviewItem, roomId: null, roomName: null }]),
  );
  loadInventoryMock.mockResolvedValue({ ...inventoryPage, items: [] });

  await renderScreen();
  await openFirstReview();

  await fireEvent.press(await screen.findByRole('button', { name: 'Name the item' }));
  expect(await screen.findByText('No matching product')).toBeTruthy();
  expect(screen.getByText('Nothing is stocked yet. Add items from Track first.')).toBeTruthy();
  expect(loadInventoryMock).toHaveBeenCalledWith({ limit: 8 }, { signal: expect.any(AbortSignal) });

  await act(async () => {
    await fireEvent.changeText(screen.getByLabelText('Search products'), 'Gloves');
    await new Promise((resolve) => setTimeout(resolve, 300));
  });

  expect(
    await screen.findByText(
      'Nothing matches that name. This camera has no room yet, so the search covers every room.',
    ),
  ).toBeTruthy();
  expect(screen.queryByText(/in this room/)).toBeNull();
});

async function renderScreen(
  overrides: Readonly<{ bootstrap?: typeof bootstrap | typeof readOnlyBootstrap }> = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(<ReviewScreen bootstrap={overrides.bootstrap ?? bootstrap} />, {
    wrapper: Wrapper,
  });
  return { ...view, queryClient };
}

async function openFirstReview() {
  const rows = await screen.findAllByRole('button', { name: /^Review change:/ });
  await fireEvent.press(rows[0]!);
}
