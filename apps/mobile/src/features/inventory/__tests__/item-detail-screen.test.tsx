import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileItemBuying,
  type MobileItemDetail,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';
import * as ReactNative from 'react-native';
import { StyleSheet } from 'react-native';

import { loadItemBuying, saveWatchedStores } from '../../../lib/api/buying';
import { loadItemDetail } from '../../../lib/api/inventory';
import { ids, moveInventoryItem } from '../../../test/tracking-fixtures';
import { getPalette } from '../../../theme/tokens';
import { AppThemeProvider } from '../../../theme/use-app-theme';
import { ItemDetailScreen } from '../item-detail-screen';

jest.mock('../../../lib/api/inventory', () => ({
  loadInventory: jest.fn(),
  loadItemDetail: jest.fn(),
  removeItem: jest.fn(),
  restoreItem: jest.fn(),
  undoChange: jest.fn(),
}));

jest.mock('../../../lib/api/scan', () => ({ commitScanCount: jest.fn() }));

jest.mock('../../../lib/api/buying', () => ({
  loadItemBuying: jest.fn(),
  saveWatchedStores: jest.fn(),
}));

const loadItemDetailMock = jest.mocked(loadItemDetail);
const loadItemBuyingMock = jest.mocked(loadItemBuying);
const saveWatchedStoresMock = jest.mocked(saveWatchedStores);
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

const editBootstrap = {
  ...bootstrap,
  capabilities: { ...bootstrap.capabilities, atomic_scan_commit: true, item_edit: true },
} as const satisfies MobileBootstrap;

const staffBootstrap = {
  ...editBootstrap,
  role: 'staff',
} as const satisfies MobileBootstrap;

const activity: MobileItemDetail['recentActivity'][number] = {
  id: 'activity-1',
  at: '2026-07-31T12:00:00.000Z',
  label: 'Camera count reviewed',
  detail: 'Count changed from 6 to 4',
  undoable: false,
};

const detail: MobileItemDetail = {
  item: moveInventoryItem,
  recentActivity: [activity],
  bestOffer: {
    vendorName: 'Care Supply',
    unitPrice: 12.5,
    sourceUrl: 'https://example.com/gloves',
  },
};

const vendors = {
  supplyCo: '22222222-2222-4222-8222-222222222222',
  careSupply: '33333333-3333-4333-8333-333333333333',
  hidden: '44444444-4444-4444-8444-444444444444',
} as const;

// What the server answers when Restock is not switched on for the workspace.
const restockUnavailable = {
  kind: 'forbidden',
  status: 403,
  code: 'restock_unavailable',
  message: 'Restock is not available for this workspace yet',
} as const;

const buying: MobileItemBuying = {
  price: {
    current: 1.17,
    priceDateLabel: 'Price from 3 days ago',
    vsUsualLabel: '12.5% below usual',
    sampleSize: 12,
  },
  timing: null,
  reorderBy: {
    headline: 'Order in 5 days',
    summary: 'About 12 days left. Delivery takes about 5 days.',
    detail: 'At this pace, your stock lasts about 12 days.',
    rows: [{ label: 'Usage window', value: 'Last 60 days · 18 recorded uses' }],
    footnote: 'This is an estimate.',
    nextAction: null,
  },
  stores: {
    stores: [
      {
        vendorId: vendors.supplyCo,
        vendorName: 'SupplyCo',
        unitPrice: 1.17,
        packSize: 24,
        packTotal: 28,
        shipping: 0,
        watching: true,
        freshness: { label: 'Checked today', detail: null, failed: false },
      },
      {
        vendorId: vendors.careSupply,
        vendorName: 'Care Supply',
        unitPrice: 12.5,
        packSize: 1,
        packTotal: 12.5,
        shipping: 0,
        watching: false,
        freshness: { label: 'Checked 3 days ago', detail: null, failed: false },
      },
    ],
    hiddenWatchedVendorIds: [vendors.hidden],
    canWatch: true,
    scheduleLine: 'Watched stores are checked about once a week.',
    costLine: 'Each store check runs one AI web search, paid from your AI credit.',
  },
};

const noTargetYet: MobileItemBuying = {
  ...buying,
  reorderBy: {
    headline: 'Not enough usage history yet',
    summary: null,
    detail: 'A reorder date will appear when there is enough reliable information.',
    rows: [],
    footnote: null,
    nextAction: { kind: 'set_target', label: 'Set a target' },
  },
};

const restockDetail: MobileItemDetail = {
  ...detail,
  item: { ...detail.item, verdict: 'restock' },
};

beforeEach(() => {
  loadItemDetailMock.mockReset();
  loadItemBuyingMock.mockReset().mockRejectedValue(restockUnavailable);
  saveWatchedStoresMock.mockReset();
});

afterEach(() => {
  jest.restoreAllMocks();
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('shows the server-owned operational status, recommendation, offer, and activity', async () => {
  loadItemDetailMock.mockResolvedValue(detail);

  const { onMovePress, onTimelinePress } = await renderDetail();

  expect(await screen.findAllByText('Gloves')).toBeTruthy();
  expect(screen.queryByText('Critical')).toBeNull();
  expect(screen.getByText('Move')).toBeTruthy();
  expect(screen.getByText('4 box on hand')).toBeTruthy();
  expect(screen.getByText('Minimum 8 box')).toBeTruthy();
  expect(screen.getByLabelText('Stock compared with minimum')).toHaveProp('accessibilityValue', {
    min: 0,
    max: 8,
    now: 4,
    text: '4 of 8',
  });
  expect(screen.getByText('Care Supply')).toBeTruthy();
  expect(screen.getByText('$12.50 per box')).toBeTruthy();
  expect(screen.getByText('Camera count reviewed')).toBeTruthy();
  expect(loadItemDetailMock).toHaveBeenCalledWith(ids.item, { signal: expect.any(AbortSignal) });
  expect(screen.queryByRole('button', { name: /buy now|move now/i })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Review purchase action' })).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: 'Review internal move' }));
  await fireEvent.press(screen.getByRole('button', { name: 'View item timeline' }));
  expect(onMovePress).toHaveBeenCalledTimes(1);
  expect(onTimelinePress).toHaveBeenCalledTimes(1);
});

it('derives the purchase next action directly from the source-backed restock verdict', async () => {
  loadItemDetailMock.mockResolvedValue({
    ...detail,
    item: { ...detail.item, verdict: 'restock' },
  });

  const { onBuyPress, onMovePress } = await renderDetail();

  await fireEvent.press(await screen.findByRole('button', { name: 'Review purchase action' }));
  expect(onBuyPress).toHaveBeenCalledTimes(1);
  expect(onMovePress).not.toHaveBeenCalled();
  expect(screen.queryByRole('button', { name: 'Review internal move' })).toBeNull();
});

it('keeps a healthy item out of Buy and Move while retaining its real timeline action', async () => {
  loadItemDetailMock.mockResolvedValue({
    ...detail,
    item: { ...detail.item, status: 'plenty', verdict: 'ok' },
  });

  const { onBuyPress, onMovePress, onTimelinePress } = await renderDetail();

  expect(await screen.findByText('Good')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Review purchase action' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Review internal move' })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'View item timeline' }));
  expect(onBuyPress).not.toHaveBeenCalled();
  expect(onMovePress).not.toHaveBeenCalled();
  expect(onTimelinePress).toHaveBeenCalledTimes(1);
});

it('uses a loading state before item details arrive', async () => {
  loadItemDetailMock.mockReturnValue(new Promise<MobileItemDetail>(() => undefined));

  const { onBack } = await renderDetail();

  const progress = screen.getByLabelText('Loading item details');
  expect(within(progress).queryByRole('button')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Back to inventory' }));
  expect(onBack).toHaveBeenCalledTimes(1);
});

it('explains that a missing verified offer is not a purchase action', async () => {
  loadItemDetailMock.mockResolvedValue({ ...detail, bestOffer: null });

  await renderDetail();

  expect(await screen.findByText('No verified offer yet')).toBeTruthy();
  expect(screen.queryByText('Care Supply')).toBeNull();
});

it('uses a dark-mode accessible foreground for the primary on-hand count', async () => {
  const useColorScheme = jest.spyOn(ReactNative, 'useColorScheme').mockReturnValue('dark');
  const dark = getPalette('dark');
  loadItemDetailMock.mockResolvedValue(detail);

  await renderDetail(ids.item, true);
  const count = await screen.findByText('4 box on hand');
  const countStyle = StyleSheet.flatten(count.props.style);
  const stockCard = screen.getByTestId('item-stock-summary');
  const stockCardStyle = StyleSheet.flatten(stockCard?.props.style);
  expect(useColorScheme).toHaveBeenCalled();
  expect(countStyle.color).toBe(dark.text);
  expect(stockCardStyle.backgroundColor).toBe(dark.canvas);
  expect(contrastRatio(countStyle.color, stockCardStyle.backgroundColor)).toBeGreaterThanOrEqual(
    4.5,
  );
});

it('fails closed for a malformed item ID without starting a network request', async () => {
  await renderDetail('not-an-item-id');

  expect(screen.getByText('Invalid item link')).toBeTruthy();
  expect(loadItemDetailMock).not.toHaveBeenCalled();
});

it('shows an offline item state', async () => {
  loadItemDetailMock.mockRejectedValue({ kind: 'offline', message: 'You appear to be offline' });

  await renderDetail();

  expect(await screen.findByText("You're offline")).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
});

it('shows a not-found state for a 404 item detail response', async () => {
  loadItemDetailMock.mockRejectedValue({
    kind: 'not_found',
    status: 404,
    message: 'Item not found',
  });

  await renderDetail();

  expect(await screen.findByText('Item not found')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
});

it('retries a generic item detail failure', async () => {
  loadItemDetailMock
    .mockRejectedValueOnce({ kind: 'server', status: 500, message: 'Could not load item' })
    .mockResolvedValueOnce(detail);

  await renderDetail();

  expect(await screen.findByText('Could not load item')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findAllByText('Gloves')).toBeTruthy();
});

it('corrects the count through the scan-commit seam with one line and one stable key', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  const onCorrectCount = jest
    .fn()
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValue({
      commit_id: 'commit-1',
      room_id: ids.room,
      line_count: 1,
      applied: [
        { inventory_item_id: ids.item, change_id: 'c1', previous_quantity: 4, counted_quantity: 9 },
      ],
    });
  await renderDetail(ids.item, false, { bootstrap: editBootstrap, onCorrectCount });
  await screen.findAllByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Correct count' }));
  await fireEvent.changeText(screen.getByLabelText('Count on hand for Gloves'), '9');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save count' }));
  });
  expect(screen.getByText('Could not save that count. Try again.')).toBeTruthy();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save count' }));
  });

  expect(onCorrectCount).toHaveBeenCalledTimes(2);
  const [first, retry] = onCorrectCount.mock.calls.map((call) => call[0]);
  expect(first).toEqual({
    idempotencyKey: expect.stringMatching(/^item-count-/),
    roomId: ids.room,
    lines: [{ inventory_item_id: ids.item, counted_quantity: 9 }],
  });
  expect(retry.idempotencyKey).toBe(first.idempotencyKey);
  expect(screen.getByText('Count saved')).toBeTruthy();

  // …and the key rotates once a save lands, so the NEXT logical correction is a
  // new command rather than a replay the server would answer from the receipt.
  // (Save is disabled while the draft equals the current count, so this needs a
  // different value; the refetch returns the same detail, so anything but 4 works.)
  await fireEvent.changeText(screen.getByLabelText('Count on hand for Gloves'), '10');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save count' }));
  });

  expect(onCorrectCount).toHaveBeenCalledTimes(3);
  expect(onCorrectCount.mock.calls[2][0].idempotencyKey).not.toBe(first.idempotencyKey);
});

it('offers no writes without the edit capability', async () => {
  loadItemDetailMock.mockResolvedValue({
    ...detail,
    recentActivity: [{ ...activity, undoable: true }],
  });

  await renderDetail();

  expect(await screen.findAllByText('Gloves')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save count' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Remove from this room' })).toBeNull();
  expect(screen.queryByRole('button', { name: /^Undo/ })).toBeNull();
});

it('offers no count correction for an item that is in no room', async () => {
  loadItemDetailMock.mockResolvedValue({ ...detail, item: { ...detail.item, room: null } });

  await renderDetail(ids.item, false, { bootstrap: editBootstrap });

  expect(await screen.findAllByText('Gloves')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Save count' })).toBeNull();
});

it('removes after a confirmation and can restore from the removed state', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  const onRemove = jest.fn().mockResolvedValue({ id: ids.item });
  const onRestore = jest.fn().mockResolvedValue({ id: ids.item });
  await renderDetail(ids.item, false, { bootstrap: editBootstrap, onRemove, onRestore });
  await screen.findAllByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Remove from this room' }));
  expect(onRemove).not.toHaveBeenCalled();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Remove Gloves' }));
  });
  expect(onRemove).toHaveBeenCalledWith({ itemId: ids.item });
  expect(screen.getByText(/Gloves was removed from Supply/)).toBeTruthy();
  // The detail read filters removed rows: refetching here would 404 the person
  // who just removed it, so the removed panel renders from the last load.
  expect(loadItemDetailMock).toHaveBeenCalledTimes(1);

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Restore' }));
  });
  expect(onRestore).toHaveBeenCalledWith({ itemId: ids.item });
  expect(await screen.findAllByText('Gloves')).toBeTruthy();
  expect(screen.queryByText(/was removed/)).toBeNull();
});

it('starts a new count command when the draft changes after a lost response', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  const onCorrectCount = jest
    .fn()
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValue({});
  await renderDetail(ids.item, false, { bootstrap: editBootstrap, onCorrectCount });
  await fireEvent.press(await screen.findByRole('button', { name: 'Correct count' }));
  const input = await screen.findByLabelText('Count on hand for Gloves');
  await fireEvent.changeText(input, '9');
  await fireEvent.press(screen.getByRole('button', { name: 'Save count' }));
  await screen.findByText('Could not save that count. Try again.');
  await fireEvent.changeText(input, '10');
  await fireEvent.press(screen.getByRole('button', { name: 'Save count' }));
  await screen.findByText('Count saved');
  expect(onCorrectCount).toHaveBeenCalledTimes(2);
  const [first, second] = onCorrectCount.mock.calls;
  expect(second?.[0].idempotencyKey).not.toBe(first?.[0].idempotencyKey);
  expect(first?.[0].lines).toEqual([{ inventory_item_id: ids.item, counted_quantity: 9 }]);
  expect(second?.[0].lines).toEqual([{ inventory_item_id: ids.item, counted_quantity: 10 }]);
});

it('offers Undo only on rows the server marked undoable and refetches afterwards', async () => {
  loadItemDetailMock.mockResolvedValue({
    ...detail,
    recentActivity: [
      { id: 'c1', at: '2026-07-31T12:00:00.000Z', label: 'Counted', detail: '+3', undoable: true },
      { id: 'c2', at: '2026-07-30T12:00:00.000Z', label: 'Moved', detail: '-2', undoable: false },
    ],
  });
  const onUndo = jest.fn().mockResolvedValue({ correction_change_id: 'c3' });
  await renderDetail(ids.item, false, { bootstrap: editBootstrap, onUndo });
  await screen.findAllByText('Gloves');

  expect(screen.getAllByRole('button', { name: 'Undo this change' })).toHaveLength(1);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Undo this change' }));
  });
  expect(onUndo).toHaveBeenCalledWith({ changeId: 'c1' });
  await waitFor(() => expect(loadItemDetailMock).toHaveBeenCalledTimes(2));
});

it('replaces a failed removal notice with the removed state once the retry lands', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  const onRemove = jest
    .fn()
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValue({ id: ids.item });
  await renderDetail(ids.item, false, { bootstrap: editBootstrap, onRemove });
  await screen.findAllByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Remove from this room' }));
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Remove Gloves' }));
  });
  expect(screen.getByText('Could not remove this item. Try again.')).toBeTruthy();

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Remove Gloves' }));
  });
  expect(screen.getByText(/Gloves was removed from Supply/)).toBeTruthy();
  expect(screen.queryByText('Could not remove this item. Try again.')).toBeNull();
});

it('clears a failed removal notice when the person keeps the item', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  const onRemove = jest.fn().mockRejectedValue(new Error('response lost'));
  await renderDetail(ids.item, false, { bootstrap: editBootstrap, onRemove });
  await screen.findAllByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Remove from this room' }));
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Remove Gloves' }));
  });
  expect(screen.getByText('Could not remove this item. Try again.')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Keep it' }));
  expect(screen.queryByText('Could not remove this item. Try again.')).toBeNull();
  expect(screen.getByRole('button', { name: 'Remove from this room' })).toBeTruthy();
});

it('reports a failed restore inside the removed state without leaving it', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  const onRemove = jest.fn().mockResolvedValue({ id: ids.item });
  const onRestore = jest.fn().mockRejectedValue(new Error('response lost'));
  await renderDetail(ids.item, false, { bootstrap: editBootstrap, onRemove, onRestore });
  await screen.findAllByText('Gloves');

  await fireEvent.press(screen.getByRole('button', { name: 'Remove from this room' }));
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Remove Gloves' }));
  });
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Restore' }));
  });

  expect(screen.getByText('Could not restore this item. Try again.')).toBeTruthy();
  expect(screen.getByText(/Gloves was removed from Supply/)).toBeTruthy();
});

it('clears a failed undo notice once the retry lands', async () => {
  loadItemDetailMock.mockResolvedValue({
    ...detail,
    recentActivity: [{ ...activity, undoable: true }],
  });
  const onUndo = jest
    .fn()
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValue({ correction_change_id: 'c3' });
  await renderDetail(ids.item, false, { bootstrap: editBootstrap, onUndo });
  await screen.findAllByText('Gloves');

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Undo this change' }));
  });
  expect(screen.getByText('Could not undo that change. Try again.')).toBeTruthy();

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Undo this change' }));
  });
  expect(onUndo).toHaveBeenCalledTimes(2);
  expect(screen.queryByText('Could not undo that change. Try again.')).toBeNull();
});

it('keeps the best verified offer while Restock is off, without Argus or Compare stores', async () => {
  loadItemDetailMock.mockResolvedValue(restockDetail);

  await renderDetail(ids.item, false, { bootstrap: editBootstrap });

  expect(await screen.findByText('BEST VERIFIED OFFER')).toBeTruthy();
  await waitFor(() =>
    expect(loadItemBuyingMock).toHaveBeenCalledWith(ids.item, {
      signal: expect.any(AbortSignal),
    }),
  );
  expect(screen.getByText('$12.50 per box')).toBeTruthy();
  // Coming soon is not a failure: no error, and nothing that needs Restock.
  expect(screen.queryByText("Buying details couldn't load")).toBeNull();
  expect(screen.queryByRole('button', { name: 'Ask Argus about this' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Compare stores' })).toBeNull();
});

it('shows the buying details in place of the best verified offer', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  loadItemBuyingMock.mockResolvedValue(buying);

  const { onComparePress } = await renderDetail();

  expect(await screen.findByText('Latest price $1.17 per box')).toBeTruthy();
  expect(screen.queryByText('BEST VERIFIED OFFER')).toBeNull();
  expect(screen.getByText('Price from 3 days ago')).toBeTruthy();
  expect(screen.getByText('Order in 5 days')).toBeTruthy();
  expect(screen.getByText('SupplyCo')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Why this date?' }));
  expect(screen.getByText('Last 60 days · 18 recorded uses')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Compare stores' }));
  expect(onComparePress).toHaveBeenCalledTimes(1);
});

it('keeps the best verified offer and offers a retry when buying details fail', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  loadItemBuyingMock
    .mockRejectedValueOnce({ kind: 'server', status: 500, message: 'Internal error' })
    .mockResolvedValueOnce(buying);

  await renderDetail();

  expect(await screen.findByText("Buying details couldn't load")).toBeTruthy();
  expect(screen.getByText('BEST VERIFIED OFFER')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));

  expect(await screen.findByText('Latest price $1.17 per box')).toBeTruthy();
  expect(screen.queryByText("Buying details couldn't load")).toBeNull();
  expect(screen.queryByText('BEST VERIFIED OFFER')).toBeNull();
});

it('says when the buying details need a connection', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  loadItemBuyingMock.mockRejectedValue({ kind: 'offline', message: 'You appear to be offline' });

  await renderDetail();

  expect(await screen.findByText("Buying details couldn't load")).toBeTruthy();
  expect(
    screen.getByText('Connect to the internet to see prices and when to reorder.'),
  ).toBeTruthy();
});

it('hands Argus an editable draft naming the item and its building', async () => {
  loadItemDetailMock.mockResolvedValue(restockDetail);
  loadItemBuyingMock.mockResolvedValue(buying);

  const { onAskArgus } = await renderDetail();

  await fireEvent.press(await screen.findByRole('button', { name: 'Ask Argus about this' }));
  expect(onAskArgus).toHaveBeenCalledWith(
    'Find the best option to restock Gloves for Main Building that arrives before we run out.',
  );
});

it('does not offer Argus to staff', async () => {
  loadItemDetailMock.mockResolvedValue(restockDetail);
  loadItemBuyingMock.mockResolvedValue(buying);

  await renderDetail(ids.item, false, { bootstrap: staffBootstrap });

  expect(await screen.findByText('Latest price $1.17 per box')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Ask Argus about this' })).toBeNull();
});

it('does not offer Argus when the item needs no purchase', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  loadItemBuyingMock.mockResolvedValue(buying);

  await renderDetail();

  expect(await screen.findByText('Latest price $1.17 per box')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Ask Argus about this' })).toBeNull();
});

it('opens the existing stock-limit form when the reorder card asks for a target', async () => {
  loadItemDetailMock.mockResolvedValue({ ...detail, item: { ...detail.item, par: null } });
  loadItemBuyingMock.mockResolvedValue(noTargetYet);

  await renderDetail(ids.item, false, { bootstrap: editBootstrap });

  await fireEvent.press(await screen.findByRole('button', { name: 'Set a target' }));
  expect(screen.getByRole('button', { name: 'Save stock limit' })).toBeTruthy();
  // It is the item's one stock-limit form, open, not a second form beside it.
  expect(screen.queryByRole('button', { name: 'Set stock limit' })).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.queryByRole('button', { name: 'Save stock limit' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Set stock limit' })).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Set a target' }));
  expect(screen.getByRole('button', { name: 'Save stock limit' })).toBeTruthy();
});

it('tells staff who can set a target instead of offering the form', async () => {
  loadItemDetailMock.mockResolvedValue({ ...detail, item: { ...detail.item, par: null } });
  loadItemBuyingMock.mockResolvedValue(noTargetYet);

  await renderDetail(ids.item, false, { bootstrap: staffBootstrap });

  expect(await screen.findByText('Ask an owner or manager to set a target.')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Set a target' })).toBeNull();
});

it('saves watched stores with the hidden watches and refreshes the buying details', async () => {
  loadItemDetailMock.mockResolvedValue(detail);
  loadItemBuyingMock.mockResolvedValue(buying);
  saveWatchedStoresMock.mockResolvedValue({
    watchedVendorIds: [vendors.supplyCo, vendors.careSupply, vendors.hidden],
  });

  await renderDetail();

  await fireEvent(await screen.findByLabelText('Watch Care Supply'), 'valueChange', true);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save watched stores' }));
  });

  expect(saveWatchedStoresMock).toHaveBeenCalledWith({
    itemId: ids.item,
    vendorIds: [vendors.supplyCo, vendors.careSupply, vendors.hidden],
  });
  expect(screen.getByText('Watched stores saved.')).toBeTruthy();
  await waitFor(() => expect(loadItemBuyingMock).toHaveBeenCalledTimes(2));
});

async function renderDetail(
  itemId: string = ids.item,
  withThemeProvider = false,
  overrides: Readonly<{
    bootstrap?: typeof bootstrap | typeof editBootstrap | typeof staffBootstrap;
    onCorrectCount?: jest.Mock;
    onRemove?: jest.Mock;
    onRestore?: jest.Mock;
    onUndo?: jest.Mock;
  }> = {},
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onAskArgus = jest.fn();
  const onBack = jest.fn();
  const onBuyPress = jest.fn();
  const onComparePress = jest.fn();
  const onMovePress = jest.fn();
  const onTimelinePress = jest.fn();
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    const content = withThemeProvider ? (
      <AppThemeProvider
        preferences={{ colorMode: 'dark', reduceMotion: true, textSize: 'default' }}
      >
        {children}
      </AppThemeProvider>
    ) : (
      children
    );
    return <QueryClientProvider client={queryClient}>{content}</QueryClientProvider>;
  }
  const view = await render(
    <ItemDetailScreen
      bootstrap={overrides.bootstrap ?? bootstrap}
      itemId={itemId}
      onAskArgus={onAskArgus}
      onBack={onBack}
      onBuyPress={onBuyPress}
      onComparePress={onComparePress}
      onCorrectCount={overrides.onCorrectCount}
      onMovePress={onMovePress}
      onRemove={overrides.onRemove}
      onRestore={overrides.onRestore}
      onTimelinePress={onTimelinePress}
      onUndo={overrides.onUndo}
    />,
    { wrapper: Wrapper },
  );
  return { ...view, onAskArgus, onBack, onBuyPress, onComparePress, onMovePress, onTimelinePress };
}

function contrastRatio(foreground: string, background: string): number {
  const luminance = (hex: string) => {
    const channels = hex
      .slice(1)
      .match(/.{2}/g)
      ?.map((part) => Number.parseInt(part, 16) / 255);
    if (channels === undefined || channels.length !== 3) throw new Error(`Invalid color: ${hex}`);
    const normalizedChannels = channels.map((channel) =>
      channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    );
    const [red, green, blue] = normalizedChannels;
    if (red === undefined || green === undefined || blue === undefined) {
      throw new Error(`Invalid color: ${hex}`);
    }
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const [lighter, darker] = [luminance(foreground), luminance(background)].sort((a, b) => b - a);
  if (lighter === undefined || darker === undefined) {
    throw new Error('Expected two colors');
  }
  return (lighter + 0.05) / (darker + 0.05);
}
