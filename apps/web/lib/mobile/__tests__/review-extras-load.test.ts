import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PendingInferenceReview } from '@/lib/inventory/pending-inference';
import type * as InventoryReads from '@/lib/inventory/reads';

const mocks = vi.hoisted(() => ({
  loadPendingInferenceReview: vi.fn(),
  listLiveInventoryRows: vi.fn(),
}));
vi.mock('@/lib/review/load', () => ({
  loadPendingInferenceReview: mocks.loadPendingInferenceReview,
}));
// Only the read is faked: the row mapper is the one the web review page uses.
vi.mock('@/lib/inventory/reads', async (importOriginal) => ({
  reviewCardItemOf: (await importOriginal<typeof InventoryReads>()).reviewCardItemOf,
  listLiveInventoryRows: mocks.listLiveInventoryRows,
}));

import { loadMobileReviewExtras } from '../review-extras-load';

const RESULT_ID = '11111111-1111-4111-8111-111111111111';
const ROOM_ID = '44444444-4444-4444-8444-444444444444';
const CHOICE = '5f910126-0000-4000-8000-0000000000aa';

const review: PendingInferenceReview = {
  resultId: RESULT_ID,
  cameraId: 'camera-1',
  cameraLabel: 'Supply',
  roomId: ROOM_ID,
  roomName: 'Supply',
  capturedAt: '2026-10-12T12:00:00.000Z',
  thumbnailUrl: null,
  thumbnailPath: null,
  deltas: [
    {
      sourceIndex: 0,
      inventoryItemId: null,
      suggestedInventoryItemId: null,
      label: 'Listerine Cool Mint',
      signedQuantity: -1,
      confidence: 0,
      unitName: 'bottle',
      packaging: null,
      matchScore: null,
      ambiguous: false,
      needsItemChoice: true,
      directionConflict: false,
    },
  ],
  issues: [],
  activityNote: null,
  localEvidence: null,
  reviewContext: {
    contract: 'semantic-v1',
    itemName: 'Listerine Cool Mint',
    quantity: 1,
    direction: 'remove',
  },
  guidance: null,
  unidentified: false,
  catalogStatus: 'matched',
  cameraProduct: {
    brand: 'Listerine',
    name: 'Cool Mint',
    variant: '',
    size: '',
    packageType: 'bottle',
  },
  catalogChoiceId: CHOICE,
  catalogStampReason: 'unit_mismatch',
  receivedAt: '2026-10-12T12:00:05.000Z',
  sameProductPending: false,
  oneTapSettlesAt: null,
  countUnchecked: false,
};

const liveRow = {
  id: CHOICE,
  display_name: 'Soap',
  category: null,
  room_id: ROOM_ID,
  unit: null,
  quantity_on_hand: 50,
  created_at: '2026-10-01T00:00:00.000Z',
  canonical: { unit_of_measure: 'each' },
};

const sb = { from: vi.fn(), storage: { from: vi.fn() } };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.loadPendingInferenceReview.mockResolvedValue(review);
  mocks.listLiveInventoryRows.mockResolvedValue([liveRow]);
});

describe('loadMobileReviewExtras', () => {
  it('reads the waiting record with its room check, then the room’s live items', async () => {
    const extras = await loadMobileReviewExtras(sb as never, 'org-1', RESULT_ID);

    // The extras carry no picture, and every one needs the camera's product
    // reading, so a photo-backed record (which has none) is never signed.
    expect(mocks.loadPendingInferenceReview).toHaveBeenCalledWith(sb, 'org-1', RESULT_ID, {
      sameProductCheck: true,
      textContractOnly: true,
    });
    expect(mocks.listLiveInventoryRows).toHaveBeenCalledWith(sb, 'org-1', { roomIds: [ROOM_ID] });
    // The item's unit is read through the shared canonical, as the web card reads it.
    expect(extras?.unitSwitch).toMatchObject({
      kind: 'count_in_package',
      itemId: CHOICE,
      itemName: 'Soap',
      quantityOnHand: 50,
    });
  });

  it('is null for a record that is decided, gone, or not a decision at all', async () => {
    mocks.loadPendingInferenceReview.mockResolvedValue(null);

    await expect(loadMobileReviewExtras(sb as never, 'org-1', RESULT_ID)).resolves.toBeNull();
    expect(mocks.listLiveInventoryRows).not.toHaveBeenCalled();
  });

  it('reads no items for a reading whose room is gone', async () => {
    mocks.loadPendingInferenceReview.mockResolvedValue({ ...review, roomId: null });

    const extras = await loadMobileReviewExtras(sb as never, 'org-1', RESULT_ID);

    expect(mocks.listLiveInventoryRows).not.toHaveBeenCalled();
    expect(extras).toEqual({ question: null, add: null, unitSwitch: null });
  });
});

it('preserves receipt time when building added-since advice for a fast Helper clock', async () => {
  mocks.loadPendingInferenceReview.mockResolvedValue({
    ...review,
    capturedAt: '2026-10-12T13:00:00Z',
  });
  mocks.listLiveInventoryRows.mockResolvedValue([
    { ...liveRow, created_at: '2026-10-12T12:01:00Z' },
  ]);
  const extras = await loadMobileReviewExtras(sb as never, 'org-1', RESULT_ID);
  expect(extras?.question).toContain('You added Soap');
  expect(extras?.question).toContain('tap Dismiss');
  expect(extras?.add).toMatchObject({ primary: false, ask: 'count_on_shelf', shelfCount: null });
});
