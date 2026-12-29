import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import ReviewRecordRoute from '../../../../app/(tabs)/track/review/[source]/[reviewId]';
import ReviewRoute from '../../../../app/(tabs)/track/review/index';
import {
  addReviewToRoom,
  decideReview,
  loadReviewExtras,
  loadReviewItem,
  loadReviewPage,
} from '../../../lib/api/review';
import { ids, reviewItem, reviewPage, webcamReviewItem } from '../../../test/tracking-fixtures';

let mockParams: Record<string, string | string[] | undefined> = {};
const mockReplace = jest.fn();
const mockPush = jest.fn();
const mockBack = jest.fn();
const mockCanDismiss = jest.fn(() => false);

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({
    back: mockBack,
    canDismiss: mockCanDismiss,
    push: mockPush,
    replace: mockReplace,
  }),
}));

let mockSessionState: Readonly<{ status: string; bootstrap?: MobileBootstrap }>;
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockSessionState }),
}));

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
const loadReviewItemMock = jest.mocked(loadReviewItem);
const decideReviewMock = jest.mocked(decideReview);
const loadReviewExtrasMock = jest.mocked(loadReviewExtras);
const addReviewToRoomMock = jest.mocked(addReviewToRoom);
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

beforeEach(() => {
  mockParams = {};
  mockSessionState = { status: 'ready', bootstrap };
  mockBack.mockReset();
  mockCanDismiss.mockReset().mockReturnValue(false);
  mockReplace.mockReset();
  mockPush.mockReset();
  loadReviewPageMock.mockReset().mockResolvedValue(reviewPage);
  loadReviewItemMock.mockReset();
  decideReviewMock.mockReset();
  loadReviewExtrasMock
    .mockReset()
    .mockRejectedValue({ kind: 'not_found', status: 404, message: 'Not found' });
  addReviewToRoomMock.mockReset();
});

afterEach(() => {
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

describe('the review list route', () => {
  it('renders the queue once the session is ready', async () => {
    await renderRoute(<ReviewRoute />);

    expect(await screen.findByText('2 Gloves taken')).toBeTruthy();
    expect(loadReviewPageMock).toHaveBeenCalledTimes(1);
  });

  it('renders the cached queue read-only while offline with a cached session', async () => {
    mockSessionState = { status: 'offline_cached', bootstrap };

    await renderRoute(<ReviewRoute />);

    expect(await screen.findByText('2 Gloves taken')).toBeTruthy();
  });

  it('does not mount a product query until bootstrap is ready', async () => {
    mockSessionState = { status: 'checking' };

    const output = await renderRoute(<ReviewRoute />);

    expect(output.toJSON()).toBeNull();
    expect(loadReviewPageMock).not.toHaveBeenCalled();
  });

  // After a needs-review forward the Track stack is [review] alone, while the
  // root router can still "go back" through tab history — to the Home tab the
  // summons arrived from. "Back to Track" must answer to the Track stack's own
  // state: nothing underneath means land on the Track inventory list.
  it('lands Back to Track on the inventory list when nothing is beneath it on the stack', async () => {
    mockCanDismiss.mockReturnValue(false);

    await renderRoute(<ReviewRoute />);
    await screen.findByText('2 Gloves taken');
    await fireEvent.press(screen.getByRole('button', { name: 'Back to Track' }));

    expect(mockBack).not.toHaveBeenCalled();
    expect(mockReplace).toHaveBeenCalledWith({ pathname: '/track', params: { tab: 'inventory' } });
  });

  it('pops Back to Track through the Track stack when a screen is beneath it', async () => {
    mockCanDismiss.mockReturnValue(true);

    await renderRoute(<ReviewRoute />);
    await screen.findByText('2 Gloves taken');
    await fireEvent.press(screen.getByRole('button', { name: 'Back to Track' }));

    expect(mockBack).toHaveBeenCalledTimes(1);
    expect(mockReplace).not.toHaveBeenCalled();
  });
});

describe('the single-record route', () => {
  it.each([
    ['an unknown source', { source: 'ledger', reviewId: ids.inference }],
    ['a non-uuid id', { source: 'inference_result', reviewId: 'not-a-uuid' }],
    ['a repeated id', { source: 'camera_event', reviewId: [ids.inference, ids.inference] }],
  ])('renders Already decided for %s without touching the server', async (_label, params) => {
    mockParams = { ...params };

    await renderRoute(<ReviewRecordRoute />);

    expect(screen.getByText('Already decided')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Back to reviews' }));
    expect(mockReplace).toHaveBeenCalledWith({ pathname: '/track/review' });
    expect(loadReviewItemMock).not.toHaveBeenCalled();
  });

  it('renders one record from the single-record read and decides it', async () => {
    mockParams = { source: 'camera_event', reviewId: ids.cameraEvent };
    loadReviewItemMock.mockResolvedValue(webcamReviewItem);
    decideReviewMock.mockResolvedValue({ status: 'approved' });

    const { queryClient } = await renderRoute(<ReviewRecordRoute />);
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

    expect(await screen.findByText('+3 Gloves')).toBeTruthy();
    expect(loadReviewItemMock).toHaveBeenCalledWith('camera_event', ids.cameraEvent, {
      signal: expect.any(AbortSignal),
    });

    await act(async () => {
      await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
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
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['mobile', 'product', 'user-1', 'org-1', 'review'],
    });
    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith({ pathname: '/track/review' }));
  });

  it('shows Already decided when the record is gone', async () => {
    mockParams = { source: 'inference_result', reviewId: ids.inference };
    loadReviewItemMock.mockRejectedValue({
      kind: 'not_found',
      status: 404,
      message: 'Review record not found',
    });

    await renderRoute(<ReviewRecordRoute />);

    expect(await screen.findByText('Already decided')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Back to reviews' }));
    expect(mockReplace).toHaveBeenCalledWith({ pathname: '/track/review' });
  });

  it('goes back to the list when someone else decided it first', async () => {
    mockParams = { source: 'inference_result', reviewId: ids.inference };
    loadReviewItemMock.mockResolvedValue(reviewItem);
    decideReviewMock.mockRejectedValue({
      kind: 'conflict',
      status: 409,
      message: 'Already reviewed',
      code: 'already_reviewed',
    });

    await renderRoute(<ReviewRecordRoute />);

    await act(async () => {
      await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
    });

    await waitFor(() => expect(mockReplace).toHaveBeenCalledWith({ pathname: '/track/review' }));
  });

  it('stays on the record and says why when the server refuses the decision', async () => {
    mockParams = { source: 'inference_result', reviewId: ids.inference };
    loadReviewItemMock.mockResolvedValue(reviewItem);
    decideReviewMock.mockRejectedValue({
      kind: 'conflict',
      status: 409,
      message: 'That room was removed. Say nothing changed to close this.',
      code: 'conflict',
    });

    const { queryClient } = await renderRoute(<ReviewRecordRoute />);
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

    await act(async () => {
      await fireEvent.press(await screen.findByRole('button', { name: 'Confirm' }));
    });

    expect(screen.getByRole('alert')).toHaveTextContent(
      'That room was removed. Say nothing changed to close this.',
    );
    expect(screen.getByText('2 Gloves taken')).toBeTruthy();
    expect(mockReplace).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it('adds a new product from the record and says what it added before going back', async () => {
    mockParams = { source: 'inference_result', reviewId: ids.inference };
    loadReviewItemMock.mockResolvedValue({
      ...reviewItem,
      changes: [
        {
          ...reviewItem.changes[0]!,
          inventoryItemId: null,
          itemName: 'Listerine Cool Mint',
          quantity: 2,
          direction: 'add',
          willApply: false,
          needsItemChoice: true,
        },
      ],
    });
    loadReviewExtrasMock.mockResolvedValue({
      question: 'Listerine Cool Mint isn’t on Supply’s list.',
      add: {
        name: 'Listerine Cool Mint',
        packageType: 'bottle',
        unitOne: 'bottle',
        unitMany: 'bottles',
        primary: true,
        ask: 'confirm_added',
        shelfCount: 2,
      },
      unitSwitch: null,
    });
    addReviewToRoomMock.mockResolvedValue({
      outcome: 'added',
      inventoryItemId: ids.item,
      displayName: 'Listerine Cool Mint',
      quantityOnHand: 2,
      replayed: false,
    });

    const { queryClient } = await renderRoute(<ReviewRecordRoute />);
    const invalidate = jest.spyOn(queryClient, 'invalidateQueries');
    await act(async () => {
      await fireEvent.press(
        await screen.findByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply' }),
      );
    });

    expect(addReviewToRoomMock).toHaveBeenCalledWith({
      id: ids.inference,
      input: { display_name: 'Listerine Cool Mint', quantity_on_shelf: 2, count_from_camera: true },
    });
    expect(invalidate).toHaveBeenCalledWith({
      queryKey: ['mobile', 'product', 'user-1', 'org-1', 'review'],
    });
    // The confirmation the web shows as a toast stays on screen until the person
    // goes back: leaving at once would drop it.
    expect(
      await screen.findByText(
        'Added to Supply. 2 bottles of Listerine Cool Mint on the shelf now.',
      ),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add 2 × Listerine/ })).toBeNull();
    expect(mockReplace).not.toHaveBeenCalled();

    await fireEvent.press(screen.getByRole('button', { name: 'Back to reviews' }));
    expect(mockReplace).toHaveBeenCalledWith({ pathname: '/track/review' });
  });

  it('says so when someone else closed the record before the add landed', async () => {
    mockParams = { source: 'inference_result', reviewId: ids.inference };
    loadReviewItemMock.mockResolvedValue({
      ...reviewItem,
      changes: [
        {
          ...reviewItem.changes[0]!,
          inventoryItemId: null,
          itemName: 'Listerine Cool Mint',
          quantity: 2,
          direction: 'add',
          willApply: false,
          needsItemChoice: true,
        },
      ],
    });
    loadReviewExtrasMock.mockResolvedValue({
      question: null,
      add: {
        name: 'Listerine Cool Mint',
        packageType: 'bottle',
        unitOne: 'bottle',
        unitMany: 'bottles',
        primary: true,
        ask: 'confirm_added',
        shelfCount: 2,
      },
      unitSwitch: null,
    });
    addReviewToRoomMock.mockRejectedValue({
      kind: 'conflict',
      status: 409,
      message: 'Already reviewed',
      code: 'already_reviewed',
    });

    await renderRoute(<ReviewRecordRoute />);
    await act(async () => {
      await fireEvent.press(
        await screen.findByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply' }),
      );
    });

    expect(await screen.findByText('Someone else already decided that one.')).toBeTruthy();
    expect(mockReplace).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: 'Back to reviews' }));
    expect(mockReplace).toHaveBeenCalledWith({ pathname: '/track/review' });
  });

  it('opens the item from the unit question', async () => {
    mockParams = { source: 'inference_result', reviewId: ids.inference };
    loadReviewItemMock.mockResolvedValue(reviewItem);
    loadReviewExtrasMock.mockResolvedValue({
      question: null,
      add: null,
      unitSwitch: {
        kind: 'count_in_package',
        itemId: ids.item,
        itemName: 'Soap',
        packageType: 'bottle',
        packageOne: 'bottle',
        packageMany: 'bottles',
        quantityOnHand: 4,
      },
    });

    await renderRoute(<ReviewRecordRoute />);
    await fireEvent.press(await screen.findByRole('button', { name: 'No, open Soap' }));

    expect(mockPush).toHaveBeenCalledWith({ pathname: `/track/item/${ids.item}` });
  });

  it('does not mount a product query until bootstrap is ready', async () => {
    mockParams = { source: 'inference_result', reviewId: ids.inference };
    mockSessionState = { status: 'checking' };

    const output = await renderRoute(<ReviewRecordRoute />);

    expect(output.toJSON()).toBeNull();
    expect(loadReviewItemMock).not.toHaveBeenCalled();
  });
});

async function renderRoute(element: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(element, { wrapper: Wrapper });
  return { ...view, queryClient };
}
