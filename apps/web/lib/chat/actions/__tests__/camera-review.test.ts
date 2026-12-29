import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { ActionProposal } from '@procuremate/shared-types';
import { ToolError } from '@/lib/chat/sanitize';
import {
  buildPendingInferenceReviews,
  type InferenceResultRow,
  type PendingInferenceReview,
  type ReviewDelta,
} from '@/lib/inventory/pending-inference';
import type { PendingInferenceReviewPage } from '@/lib/inventory/reads';
import type { ToolResult } from '@/lib/chat/types';
import type * as ReviewDismiss from '@/lib/review/dismiss';
import { CHECK_COUNT_BEFORE_CONFIRMING } from '@/lib/review/guidance';
import { logger } from '@/lib/logger';
import {
  dismissAllCameraReviews,
  dismissCameraReview,
  listCameraReviewsRead,
} from '../camera-review';
import type { ActionContext } from '../index';

// The four IO seams are faked; every predicate that decides what a reviewer may
// see or discard stays real, because those are what these tests are about.
vi.mock('@/lib/inventory/reads', () => ({
  getPendingInferenceReviewPageForOrg: vi.fn(),
}));
vi.mock('@/lib/review/load', () => ({
  loadPendingInferenceReview: vi.fn(),
  loadInferenceReviewTargets: vi.fn(),
}));
vi.mock('@/lib/review/dismiss', async (importOriginal) => ({
  ...(await importOriginal<typeof ReviewDismiss>()),
  dismissReview: vi.fn(),
}));
vi.mock('@/lib/inventory/writes', () => ({ rejectAllInferenceResults: vi.fn() }));
vi.mock('@/lib/notifications/review-alert', () => ({ scheduleReviewNoticeRefresh: vi.fn() }));

import { getPendingInferenceReviewPageForOrg } from '@/lib/inventory/reads';
import { rejectAllInferenceResults } from '@/lib/inventory/writes';
import { scheduleReviewNoticeRefresh } from '@/lib/notifications/review-alert';
import { dismissReview, ReviewDecisionError } from '@/lib/review/dismiss';
import { loadPendingInferenceReview, loadInferenceReviewTargets } from '@/lib/review/load';

const RESULT = '11111111-1111-4111-8111-111111111111';
const PHOTO_RESULT = '22222222-2222-4222-8222-222222222222';
const CAMERA = '33333333-3333-4333-8333-333333333333';
const OTHER_CAMERA = '44444444-4444-4444-8444-444444444444';
const ROOM = '55555555-5555-4555-8555-555555555555';
const ITEM = '66666666-6666-4666-8666-666666666666';

const session = {
  userId: 'u-1',
  email: 'staff@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'staff',
} as ActionContext['session'];

/** Nothing in this file touches the client directly — every read is a seam. */
const ctx: ActionContext = {
  sb: {} as unknown as SupabaseClient<Database>,
  session,
  origin: 'http://test',
};

const NOTE = 'Someone reached into the shelf and the camera could not tell what they took.';
/**
 * What the review screen and the handheld ask about the `question()` fixture —
 * the note PLUS the facts the helper did know, which is the whole point of
 * routing this sentence through the one shared seam.
 */
const ASKED = `${NOTE} — 1 taken from Stock Room. What was it?`;

function delta(over: Partial<ReviewDelta> = {}): ReviewDelta {
  return {
    sourceIndex: 0,
    inventoryItemId: ITEM,
    suggestedInventoryItemId: null,
    label: 'Nitrile Gloves',
    signedQuantity: -3,
    confidence: 0.8,
    unitName: null,
    packaging: null,
    matchScore: 0.91,
    ambiguous: false,
    needsItemChoice: false,
    directionConflict: false,
    ...over,
  };
}

/** A PM-449 text-contract question: no photo, a note, `reviewContext` set. */
function question(over: Partial<PendingInferenceReview> = {}): PendingInferenceReview {
  return {
    resultId: RESULT,
    cameraId: CAMERA,
    cameraLabel: 'Stock Room',
    roomId: ROOM,
    roomName: 'Stock Room',
    capturedAt: '2026-09-13T10:00:00.000Z',
    thumbnailUrl: null,
    thumbnailPath: null,
    deltas: [],
    issues: [],
    activityNote: NOTE,
    localEvidence: null,
    unidentified: true,
    reviewContext: { contract: 'text-v1', itemName: null, quantity: 1, direction: 'remove' },
    catalogStatus: null,
    cameraProduct: null,
    catalogChoiceId: null,
    catalogStampReason: null,
    receivedAt: null,
    sameProductPending: false,
    oneTapSettlesAt: null,
    countUnchecked: false,
    ...over,
  };
}

/** An imagery-era row: a photo the reviewer is meant to look at. */
function photoReview(over: Partial<PendingInferenceReview> = {}): PendingInferenceReview {
  return question({
    resultId: PHOTO_RESULT,
    thumbnailUrl: 'https://signed.example/org-1/evidence.jpg',
    thumbnailPath: 'org-1/evidence.jpg',
    deltas: [delta()],
    activityNote: null,
    reviewContext: null,
    ...over,
  });
}

/** A page that is, by default, the whole backlog — override the totals to say otherwise. */
function pageOf(
  reviews: PendingInferenceReview[],
  over: Partial<PendingInferenceReviewPage> = {},
): PendingInferenceReviewPage {
  return {
    reviews,
    page: 1,
    pageSize: 10,
    total: reviews.length,
    photoTotal: reviews.filter((review) => review.reviewContext === null).length,
    cameras: [{ id: CAMERA, label: 'Stock Room', total: reviews.length, unidentified: 0 }],
    mayHaveMore: false,
    ...over,
  };
}

/** The raw `inference_results` shape, so a test can exercise the real builder. */
function rawRow(over: Partial<InferenceResultRow> = {}): InferenceResultRow {
  return {
    id: RESULT,
    camera_id: CAMERA,
    captured_at: '2026-09-13T10:00:00.000Z',
    thumbnail_url: null,
    thumbnail_path: null,
    pending_deltas: [],
    camera_label: 'Stock Room',
    room_id: ROOM,
    room_name: 'Stock Room',
    summary: {},
    ...over,
  };
}

interface ChatQuestion {
  id: string;
  source: string;
  cameraId: string;
  camera: string;
  room: string | null;
  capturedAt: string;
  age: string;
  question: string | null;
  cameraProposes: string | null;
  canDismissHere: boolean;
  issues: string[];
}

interface ChatQueue {
  questions: ChatQuestion[];
  total: number;
  countIsFloor: boolean;
  page: number;
  pageSize: number;
  cameras: { id: string; camera: string; total: number }[];
}

function queueOf(result: { data: unknown }): ChatQueue {
  return result.data as ChatQueue;
}

function proposalOf(result: ToolResult): ActionProposal {
  if (result.kind !== 'write' || result.proposal.tool !== 'action') {
    throw new Error('expected an action proposal');
  }
  return result.proposal;
}

function rowValue(proposal: ActionProposal, label: string): string | undefined {
  return proposal.display.rows.find((row) => row.label === label)?.value;
}

/** The ToolError a call refused with — asserting the class, not just its shape. */
async function refusalOf(call: Promise<unknown>): Promise<ToolError> {
  try {
    await call;
  } catch (err) {
    if (err instanceof ToolError) return err;
    throw err;
  }
  throw new Error('expected a refusal');
}

const pageRead = vi.mocked(getPendingInferenceReviewPageForOrg);
const loadOne = vi.mocked(loadPendingInferenceReview);
const decide = vi.mocked(dismissReview);
const rejectAll = vi.mocked(rejectAllInferenceResults);
const scheduleRefresh = vi.mocked(scheduleReviewNoticeRefresh);

beforeEach(() => {
  pageRead.mockReset();
  loadOne.mockReset();
  vi.mocked(loadInferenceReviewTargets).mockReset().mockResolvedValue(new Map());
  decide.mockReset();
  rejectAll.mockReset();
  scheduleRefresh.mockReset();
  // Ages are rendered from the clock, so pin it: two hours after every fixture
  // capture, which makes "2h ago" an assertion rather than a shrug.
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-09-13T12:00:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the gates match the routes they mirror', () => {
  it('gates both dismissals on the capability the RPCs check, and leaves the read open', () => {
    // reject_inference_result and reject_all_inference_results both raise
    // `forbidden: capability` without `vision.accept`; the queue page itself
    // has no gate beyond a session.
    expect(dismissCameraReview.tool.capability).toBe('vision.accept');
    expect(dismissAllCameraReviews.tool.capability).toBe('vision.accept');
    expect(dismissCameraReview.tool.adminOnly).toBeUndefined();
    expect(dismissAllCameraReviews.tool.adminOnly).toBeUndefined();
    expect(listCameraReviewsRead.tool.adminOnly).toBeUndefined();
  });
});

describe('list-camera-reviews', () => {
  it('keeps the queue and generic hold guidance when cosmetic names cannot be loaded', async () => {
    const warning = vi.spyOn(logger, 'warn').mockImplementation(() => undefined);
    pageRead.mockResolvedValue(
      pageOf([
        question({
          holds: [{ inventoryItemId: ITEM, kind: 'earlier_waiting', blockingResultId: null }],
        }),
      ]),
    );
    vi.mocked(loadInferenceReviewTargets).mockRejectedValue(new Error('lookup unavailable'));

    const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));

    expect(queue.questions).toHaveLength(1);
    expect(queue.questions[0]?.issues).toEqual([
      'An earlier reading of this item is waiting. Answer that one first.',
    ]);
    expect(warning).toHaveBeenCalledWith('camera review hold names unavailable');
    expect(decide).not.toHaveBeenCalled();
    expect(rejectAll).not.toHaveBeenCalled();
  });
  it('reports a temporary failure instead of an empty queue when the read failed', async () => {
    pageRead.mockResolvedValue(pageOf([], { readFailed: true, cameras: [] }));

    const refusal = await refusalOf(listCameraReviewsRead.run(ctx, {}));

    expect(refusal.category).toBe('temporary failure');
    expect(refusal.detail).toBe(
      'The camera review queue could not be read right now. Try again in a minute.',
    );
    expect(decide).not.toHaveBeenCalled();
    expect(rejectAll).not.toHaveBeenCalled();
  });

  it.each(['superseded', 'earlier_waiting'] as const)(
    'explains a %s hold through issues without changing the stored review',
    async (kind) => {
      const held = question({
        deltas: [delta()],
        issues: ['Existing issue'],
        holds: [{ inventoryItemId: ITEM, kind, blockingResultId: null }],
      });
      pageRead.mockResolvedValue(pageOf([held]));
      vi.mocked(loadInferenceReviewTargets).mockResolvedValue(
        new Map([[ITEM, { name: 'Room gloves', roomId: ROOM, quantityOnHand: 5 }]]),
      );
      const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));
      expect(queue.questions[0]?.issues).toEqual([
        'Existing issue',
        kind === 'superseded'
          ? 'Room gloves’s count was changed after the camera saw this, so this reading can’t be added. If the count is right, choose Nothing changed. If it isn’t, count Room gloves now.'
          : 'An earlier reading of Room gloves is waiting. Answer that one first.',
      ]);
      expect(loadInferenceReviewTargets).toHaveBeenCalledWith(ctx.sb, 'org-1', [held]);
      expect(held.issues).toEqual(['Existing issue']);
      expect(held.deltas[0]?.label).toBe('Nitrile Gloves');
    },
  );
  it('describes each waiting question in the review screen’s own terms', async () => {
    pageRead.mockResolvedValue(pageOf([question()]));

    const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));

    expect(queue.questions).toEqual([
      {
        id: RESULT,
        source: 'inference_result',
        cameraId: CAMERA,
        camera: 'Stock Room',
        room: 'Stock Room',
        capturedAt: '2026-09-13T10:00:00.000Z',
        age: '2h ago',
        question: ASKED,
        cameraProposes: null,
        canDismissHere: true,
        issues: [],
      },
    ]);
  });

  it('names the product the camera recognised instead of a generic sentence', async () => {
    // The DEFAULT configuration: `vision.auto_apply_enabled` off, so a helper
    // that DID recognise the item still routes the change to review. The row
    // then carries the recognised product in `reviewContext` and a note about
    // automatic counting; quoting only the note hid what the camera saw.
    pageRead.mockResolvedValue(
      pageOf([
        question({
          activityNote:
            'Someone took something from this shelf. Automatic counting is switched off for this workspace, so please confirm it.',
          reviewContext: {
            contract: 'semantic-v1',
            itemName: 'Nitrile Gloves',
            quantity: 1,
            direction: 'remove',
          },
        }),
      ]),
    );

    const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));

    expect(queue.questions[0]?.question).toBe('Was it 1 Nitrile Gloves taken from Stock Room?');
  });

  it('asks a reading waiting for a person to check the count, as the screen and phone do', async () => {
    // Built by the real builder, exactly as apply_semantic_camera_result parks
    // a recognised reading: one proposal, suggesting the room's matched item.
    const built = buildPendingInferenceReviews([
      rawRow({
        pending_deltas: [
          {
            source_index: 0,
            class_name: 'Nitrile Gloves',
            quantity: -2,
            quantity_basis: 'package_count',
            unit_name: 'box',
            suggested_inventory_item_id: ITEM,
          },
        ],
        summary: {
          contract: 'semantic-v1',
          review_reason: 'semantic_policy_not_accepted',
          review: { item_name: 'Nitrile Gloves', quantity: 2, direction: 'taken' },
        },
      }),
      rawRow({
        id: PHOTO_RESULT,
        captured_at: '2026-09-13T09:00:00.000Z',
        summary: {
          contract: 'semantic-v1',
          review_reason: 'action_unknown',
          event_type: 'unresolved_activity',
          display_text: NOTE,
        },
      }),
    ]);
    pageRead.mockResolvedValue(pageOf(built));

    const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));

    expect(queue.questions.find((q) => q.id === RESULT)?.question).toBe(
      `This camera reading is waiting for a person to confirm what was taken or added. ${CHECK_COUNT_BEFORE_CONFIRMING}`,
    );
    // A question card keeps asking its own note.
    expect(queue.questions.find((q) => q.id === PHOTO_RESULT)?.question).toContain(NOTE);
    expect(queue.questions.find((q) => q.id === PHOTO_RESULT)?.question).not.toContain(
      CHECK_COUNT_BEFORE_CONFIRMING,
    );
  });

  it('never hands chat an evidence photo it cannot render', async () => {
    pageRead.mockResolvedValue(pageOf([photoReview()]));

    const { data } = await listCameraReviewsRead.run(ctx, {});

    const [row] = queueOf({ data }).questions;
    expect(row).not.toHaveProperty('thumbnailUrl');
    expect(row).not.toHaveProperty('imageUrl');
    expect(JSON.stringify(data)).not.toContain('signed.example');
  });

  it.each([
    ['taken', -2, 'taken'],
    ['added', 2, 'put back'],
  ] as const)(
    'names an unchecked product %s without quoting the stored count',
    async (direction, quantity, words) => {
      const [reading] = buildPendingInferenceReviews([
        rawRow({
          pending_deltas: [
            {
              source_index: 7,
              class_name: 'Nitrile Gloves',
              quantity,
              suggested_inventory_item_id: ITEM,
            },
          ],
          summary: {
            contract: 'semantic-v1',
            event_type: 'product_change',
            review_reason: 'semantic_policy_not_accepted',
            semantic: {
              product: {
                name: 'Nitrile Gloves',
                brand: '',
                variant: '',
                size: '',
                package_type: 'box',
              },
              quantity: 2,
              quantity_basis: 'package_count',
              direction,
            },
            catalog_selection: {
              contract: 'room-catalog-v1',
              snapshot_id: `sha256:${'a'.repeat(64)}`,
              status: 'matched',
              inventory_item_id: ITEM,
            },
            review: { item_name: 'Nitrile Gloves', quantity: 2, direction },
          },
        }),
      ]);
      pageRead.mockResolvedValue(pageOf([reading!]));
      loadOne.mockResolvedValue(reading!);

      const expectedQuestion = `The camera saw Nitrile Gloves ${words} but could not count them. Check the shelf and set how many before you confirm.`;
      const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));
      expect(queue.questions[0]?.question).toBe(expectedQuestion);
      expect(queue.questions[0]?.cameraProposes).toBe(
        `Nitrile Gloves ${words} — count not checked`,
      );

      const proposal = proposalOf(await dismissCameraReview.build(ctx, { resultId: RESULT }));
      expect(rowValue(proposal, 'Asked')).toBe(expectedQuestion);
      expect(proposal.payload).toEqual({ resultId: RESULT });
      expect(proposal.kind).toBe('camera-review.dismiss');
      expect(decide).not.toHaveBeenCalled();
    },
  );

  it('puts the camera’s own proposal into words rather than a signed number', async () => {
    pageRead.mockResolvedValue(
      pageOf([photoReview({ deltas: [delta(), delta({ signedQuantity: 2, label: 'Wipes' })] })]),
    );

    const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));

    expect(queue.questions[0]?.cameraProposes).toBe('3 Nitrile Gloves taken; 2 Wipes put back');
    expect(queue.questions[0]?.cameraProposes).not.toContain('-3');
  });

  it('scopes to one camera and page, and counts the rows the model actually got', async () => {
    pageRead.mockResolvedValue(pageOf([question()], { page: 3 }));

    const result = await listCameraReviewsRead.run(ctx, { cameraId: CAMERA, page: 3 });

    expect(pageRead).toHaveBeenCalledWith(ctx.sb, 'org-1', 3, CAMERA);
    expect(result.resultCount).toBe(1);
    expect(queueOf(result).page).toBe(3);
  });

  it('marks the total a floor when the backlog hit the read cap, so nobody quotes it as exact', async () => {
    pageRead.mockResolvedValue(
      pageOf([question()], {
        total: 1000,
        mayHaveMore: true,
        cameras: [
          { id: CAMERA, label: 'Stock Room', total: 940, unidentified: 0 },
          { id: OTHER_CAMERA, label: 'Med Room', total: 60, unidentified: 0 },
        ],
      }),
    );

    const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));

    expect(queue.total).toBe(1000);
    expect(queue.countIsFloor).toBe(true);
    expect(queue.cameras).toEqual([
      { id: CAMERA, camera: 'Stock Room', total: 940 },
      { id: OTHER_CAMERA, camera: 'Med Room', total: 60 },
    ]);
  });

  it('names an unlabelled camera rather than handing the model a null', async () => {
    pageRead.mockResolvedValue(
      pageOf([], { cameras: [{ id: CAMERA, label: null, total: 4, unidentified: 0 }] }),
    );

    const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));

    expect(queue.cameras).toEqual([{ id: CAMERA, camera: 'Unnamed camera', total: 4 }]);
  });

  it('reports a capture whose room is gone as a question with no room', async () => {
    pageRead.mockResolvedValue(
      pageOf([
        question({
          roomId: null,
          roomName: null,
          issues: ['The room captured with this detection is no longer available.'],
        }),
      ]),
    );

    const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));

    expect(queue.questions[0]?.room).toBeNull();
    expect(queue.questions[0]?.issues).toEqual([
      'The room captured with this detection is no longer available.',
    ]);
  });

  it('marks a row dismissable here exactly when it came over the text contract', async () => {
    // Built by the real `buildPendingInferenceReviews`, so this pins the
    // equivalence the read relies on (`reviewContext` is set for text-contract
    // rows and only those) against the code that decides it, not a fixture.
    const built = buildPendingInferenceReviews([
      rawRow({
        summary: {
          contract: 'semantic-v1',
          event_type: 'unresolved_activity',
          display_text: NOTE,
        },
      }),
      rawRow({
        id: PHOTO_RESULT,
        captured_at: '2026-09-13T09:00:00.000Z',
        summary: { event_type: 'shelf_change' },
        thumbnail_path: 'org-1/evidence.jpg',
        thumbnail_url: 'https://signed.example/org-1/evidence.jpg',
        pending_deltas: [{ inventory_item_id: ITEM, class_name: 'Gloves', quantity: -3 }],
      }),
    ]);
    expect(built).toHaveLength(2);
    pageRead.mockResolvedValue(pageOf(built));

    const queue = queueOf(await listCameraReviewsRead.run(ctx, {}));

    // Oldest first: the photo row was captured an hour earlier.
    expect(queue.questions.map((q) => [q.id, q.canDismissHere])).toEqual([
      [PHOTO_RESULT, false],
      [RESULT, true],
    ]);
  });
});

describe('dismiss-camera-review — build', () => {
  it('quotes the question, names the camera and room, and promises no count change', async () => {
    loadOne.mockResolvedValue(question());

    const proposal = proposalOf(await dismissCameraReview.build(ctx, { resultId: RESULT }));

    expect(loadOne).toHaveBeenCalledWith(ctx.sb, 'org-1', RESULT);
    expect(proposal.kind).toBe('camera-review.dismiss');
    expect(proposal.display.title).toBe('Discard the question from Stock Room');
    expect(rowValue(proposal, 'Camera')).toBe('Stock Room');
    expect(rowValue(proposal, 'Room')).toBe('Stock Room');
    expect(rowValue(proposal, 'Asked')).toBe(ASKED);
    expect(rowValue(proposal, 'Seen')).toBe('2h ago');
    expect(proposal.display.consequence).toContain('no inventory count changes');
    expect(proposal.display.consequence).toContain('cannot be undone');
    expect(proposal.payload).toEqual({ resultId: RESULT });
    expect(proposal.numbers).toBeUndefined();
  });

  it('writes nothing while staging', async () => {
    loadOne.mockResolvedValue(question());

    await dismissCameraReview.build(ctx, { resultId: RESULT });

    expect(decide).not.toHaveBeenCalled();
    expect(rejectAll).not.toHaveBeenCalled();
  });

  it('quotes what the camera proposed when the row carries no note of its own', async () => {
    loadOne.mockResolvedValue(
      question({ activityNote: null, deltas: [delta({ signedQuantity: 2 })] }),
    );

    const proposal = proposalOf(await dismissCameraReview.build(ctx, { resultId: RESULT }));

    expect(rowValue(proposal, 'Asked')).toBe('2 Nitrile Gloves put back');
    // The proposal IS the question here, and no row may repeat another.
    expect(rowValue(proposal, 'Camera proposes')).toBeUndefined();
  });

  it('names the product the camera recognised, not just the note beside it', async () => {
    // A dismissal is irreversible, so the card has to state what the review
    // screen would have asked: the note alone said nothing identifiable.
    loadOne.mockResolvedValue(
      question({
        activityNote:
          'Someone took something from this shelf. Automatic counting is switched off for this workspace, so please confirm it.',
        reviewContext: {
          contract: 'semantic-v1',
          itemName: 'Nitrile Gloves',
          quantity: 1,
          direction: 'remove',
        },
      }),
    );

    const proposal = proposalOf(await dismissCameraReview.build(ctx, { resultId: RESULT }));

    expect(rowValue(proposal, 'Asked')).toBe('Was it 1 Nitrile Gloves taken from Stock Room?');
  });

  it('adds what the camera proposed when the question sentence does not carry it', async () => {
    loadOne.mockResolvedValue(
      question({ deltas: [delta(), delta({ signedQuantity: 2, label: 'Wipes' })] }),
    );

    const proposal = proposalOf(await dismissCameraReview.build(ctx, { resultId: RESULT }));

    expect(rowValue(proposal, 'Asked')).toBe(ASKED);
    expect(rowValue(proposal, 'Camera proposes')).toBe('3 Nitrile Gloves taken; 2 Wipes put back');
  });

  it('refuses a question that came with a photo and sends the user to look at it', async () => {
    loadOne.mockResolvedValue(photoReview());

    const refusal = await refusalOf(dismissCameraReview.build(ctx, { resultId: PHOTO_RESULT }));

    expect(refusal.category).toBe('invalid input');
    expect(refusal.detail).toContain('Review changes');
    expect(decide).not.toHaveBeenCalled();
  });

  it('refuses a row the queue is not showing, rather than dismissing it unseen', async () => {
    loadOne.mockResolvedValue(null);

    expect((await refusalOf(dismissCameraReview.build(ctx, { resultId: RESULT }))).category).toBe(
      'not found',
    );
  });

  it('says the room is gone instead of leaving the row blank', async () => {
    loadOne.mockResolvedValue(question({ roomId: null, roomName: null }));

    const proposal = proposalOf(await dismissCameraReview.build(ctx, { resultId: RESULT }));

    expect(rowValue(proposal, 'Room')).toBe('No longer available');
  });
});

describe('dismiss-camera-review — confirm', () => {
  it('rejects through the shared seam and reports what came back', async () => {
    loadOne.mockResolvedValue(question());
    decide.mockResolvedValue({ status: 'rejected' });

    const receipt = await dismissCameraReview.confirm(ctx, { resultId: RESULT });

    expect(decide).toHaveBeenCalledWith(ctx.sb, {
      organizationId: 'org-1',
      userId: 'u-1',
      source: 'inference_result',
      id: RESULT,
    });
    expect(receipt).toBe('✓ Discarded the question from Stock Room — no counts changed.');
  });

  it('re-reads before writing, so a question answered meanwhile is never discarded twice', async () => {
    loadOne.mockResolvedValue(null);

    const refusal = await refusalOf(dismissCameraReview.confirm(ctx, { resultId: RESULT }));

    expect(refusal.category).toBe('not found');
    expect(decide).not.toHaveBeenCalled();
  });

  it('refuses at the write too if the row turns out to have a photo', async () => {
    loadOne.mockResolvedValue(photoReview());

    const refusal = await refusalOf(dismissCameraReview.confirm(ctx, { resultId: RESULT }));

    expect(refusal.category).toBe('invalid input');
    expect(decide).not.toHaveBeenCalled();
  });

  it('relays a lost race as something a person can read', async () => {
    loadOne.mockResolvedValue(question());
    decide.mockRejectedValue(new ReviewDecisionError('already_reviewed', 'Already reviewed'));

    const refusal = await refusalOf(dismissCameraReview.confirm(ctx, { resultId: RESULT }));

    expect(refusal.category).toBe('invalid input');
    expect(refusal.detail).toContain('already');
  });

  it('relays a missing capability as permission denied, not a temporary failure', async () => {
    loadOne.mockResolvedValue(question());
    decide.mockRejectedValue(new ReviewDecisionError('rpc', 'forbidden: capability'));

    expect((await refusalOf(dismissCameraReview.confirm(ctx, { resultId: RESULT }))).category).toBe(
      'permission denied',
    );
  });

  it('relays the seam’s plain-language conflict wording as invalid input', async () => {
    loadOne.mockResolvedValue(question());
    decide.mockRejectedValue(
      new ReviewDecisionError(
        'rpc',
        'conflict: That room was removed. Say nothing changed to close this.',
      ),
    );

    const refusal = await refusalOf(dismissCameraReview.confirm(ctx, { resultId: RESULT }));

    expect(refusal.category).toBe('invalid input');
    expect(refusal.detail).toBe('That room was removed. Say nothing changed to close this.');
  });

  it('refuses to claim a discard the seam did not report', async () => {
    loadOne.mockResolvedValue(question());
    // Not reachable through a reject today; the receipt is still read off the
    // write's own answer rather than off the request.
    decide.mockResolvedValue({ status: 'approved' });

    await expect(dismissCameraReview.confirm(ctx, { resultId: RESULT })).rejects.toBeInstanceOf(
      ToolError,
    );
  });
});

describe('dismiss-all-camera-reviews — build', () => {
  it.each([undefined, CAMERA])(
    'refuses to stage a sweep when the queue read failed for camera %s',
    async (cameraId) => {
      pageRead.mockResolvedValue(pageOf([], { readFailed: true, cameras: [] }));

      const refusal = await refusalOf(dismissAllCameraReviews.build(ctx, { cameraId }));

      expect(refusal.category).toBe('temporary failure');
      expect(refusal.detail).toBe(
        'The camera review queue could not be read right now. Try again in a minute.',
      );
      expect(pageRead).toHaveBeenCalledWith(ctx.sb, 'org-1', 1, cameraId);
      expect(rejectAll).not.toHaveBeenCalled();
    },
  );

  it('states the real backlog and the sweep’s full reach before anyone confirms', async () => {
    pageRead.mockResolvedValue(pageOf([], { total: 12 }));

    const proposal = proposalOf(await dismissAllCameraReviews.build(ctx, {}));

    expect(pageRead).toHaveBeenCalledWith(ctx.sb, 'org-1', 1, undefined);
    expect(proposal.kind).toBe('camera-review.dismiss-all');
    expect(proposal.display.title).toBe('Discard all 12 camera questions');
    expect(rowValue(proposal, 'Waiting')).toBe('12 questions');
    expect(proposal.display.consequence).toBe(
      'Everything still waiting for review is discarded — including older entries the queue no longer shows. No inventory counts will change. This cannot be undone.',
    );
    expect(proposal.payload).toEqual({ cameraId: null });
    // The count is a floor, never a number to edit down.
    expect(proposal.numbers).toBeUndefined();
    expect(rejectAll).not.toHaveBeenCalled();
  });

  it('names the camera when the sweep is scoped to one', async () => {
    pageRead.mockResolvedValue(
      pageOf([], {
        total: 743,
        cameras: [{ id: CAMERA, label: 'Stock Room', total: 743, unidentified: 0 }],
      }),
    );

    const proposal = proposalOf(await dismissAllCameraReviews.build(ctx, { cameraId: CAMERA }));

    expect(pageRead).toHaveBeenCalledWith(ctx.sb, 'org-1', 1, CAMERA);
    expect(proposal.display.title).toBe('Discard 743 questions from Stock Room');
    expect(rowValue(proposal, 'Camera')).toBe('Stock Room');
    expect(proposal.display.consequence).toBe(
      'Everything this camera still has waiting for review is discarded — including older entries the queue no longer shows. No inventory counts will change. This cannot be undone.',
    );
    expect(proposal.payload).toEqual({ cameraId: CAMERA });
  });

  it('marks a capped backlog as at least that many, the way the screen does', async () => {
    pageRead.mockResolvedValue(pageOf([], { total: 1000, mayHaveMore: true }));

    const proposal = proposalOf(await dismissAllCameraReviews.build(ctx, {}));

    expect(proposal.display.title).toBe('Discard all 1000+ camera questions');
    expect(rowValue(proposal, 'Waiting')).toBe('1000+ questions');
  });

  it('reads one waiting question as singular', async () => {
    pageRead.mockResolvedValue(pageOf([], { total: 1 }));

    const proposal = proposalOf(await dismissAllCameraReviews.build(ctx, {}));

    expect(proposal.display.title).toBe('Discard all 1 camera question');
  });

  it('says the sweep takes the photo questions the single dismissal refuses', async () => {
    // The bypass this exists to close: `dismiss-camera-review` sends a
    // photo-backed row to the review screen because nobody has looked at the
    // picture — and then "fine, just clear that camera's queue" discards the
    // very same row, unseen and with no undo. The sweep still matches the
    // screen's own button; the card just stops being silent about it.
    pageRead.mockResolvedValue(pageOf([photoReview(), question()], { total: 2 }));

    const proposal = proposalOf(await dismissAllCameraReviews.build(ctx, {}));

    expect(rowValue(proposal, 'Waiting')).toBe('2 questions');
    expect(rowValue(proposal, 'Came with a photo')).toBe('1 question');
    expect(proposal.display.consequence).toContain('came with a photo');
    expect(proposal.display.consequence).toContain('Review changes');
  });

  it('counts photo questions across the whole backlog, not just the page it read', async () => {
    // The ordinary mixed backlog: Helper 0.2.0 stopped writing photo rows, so a
    // page holds some, all or none of them depending on where it falls. Counting
    // the page read 0 here and dropped the warning.
    pageRead.mockResolvedValue(
      pageOf(
        Array.from({ length: 10 }, () => question()),
        { total: 17, photoTotal: 5 },
      ),
    );

    const proposal = proposalOf(await dismissAllCameraReviews.build(ctx, {}));

    expect(rowValue(proposal, 'Waiting')).toBe('17 questions');
    expect(rowValue(proposal, 'Came with a photo')).toBe('5 questions');
    expect(proposal.display.consequence).toContain('Some of these came with a photo');
    expect(proposal.display.consequence).toContain('Review changes');
  });

  it('calls the photo count a floor when the backlog read hit its cap', async () => {
    pageRead.mockResolvedValue(
      pageOf([photoReview(), question()], { total: 1000, photoTotal: 3, mayHaveMore: true }),
    );

    const proposal = proposalOf(await dismissAllCameraReviews.build(ctx, {}));

    expect(rowValue(proposal, 'Came with a photo')).toBe('at least 3 questions');
  });

  it('still warns that photos may be in a capped backlog it counted none in', async () => {
    // A newer photo row past the oldest-first read cap was never counted, and
    // the sweep takes it anyway. Zero there is unknown,
    // not none, so the card hedges instead of going quiet.
    pageRead.mockResolvedValue(
      pageOf(
        Array.from({ length: 10 }, () => question()),
        { total: 1000, photoTotal: 0, mayHaveMore: true },
      ),
    );

    const proposal = proposalOf(await dismissAllCameraReviews.build(ctx, {}));

    expect(rowValue(proposal, 'Came with a photo')).toBeUndefined();
    expect(proposal.display.consequence).toContain('Some of these may have come with a photo');
    expect(proposal.display.consequence).toContain('Review changes');
  });

  it('stays silent about photos when the whole backlog came over the text contract', async () => {
    pageRead.mockResolvedValue(pageOf([question(), question()], { total: 40, photoTotal: 0 }));

    const proposal = proposalOf(await dismissAllCameraReviews.build(ctx, {}));

    expect(rowValue(proposal, 'Came with a photo')).toBeUndefined();
    expect(proposal.display.consequence).not.toContain('photo');
  });

  it('refuses to stage a sweep of an empty queue', async () => {
    pageRead.mockResolvedValue(pageOf([], { total: 0, cameras: [] }));

    const refusal = await refusalOf(dismissAllCameraReviews.build(ctx, {}));

    expect(refusal.category).toBe('invalid input');
    expect(refusal.detail).toContain('Nothing is waiting');
  });

  it('refuses a camera that has nothing waiting', async () => {
    pageRead.mockResolvedValue(pageOf([], { total: 0, cameras: [] }));

    const refusal = await refusalOf(dismissAllCameraReviews.build(ctx, { cameraId: OTHER_CAMERA }));

    expect(refusal.category).toBe('invalid input');
    expect(refusal.detail).toContain('that camera');
  });
});

describe('dismiss-all-camera-reviews — confirm', () => {
  it('still sweeps a confirmed camera when the label read fails and names that camera', async () => {
    pageRead.mockResolvedValue(pageOf([], { readFailed: true, cameras: [] }));
    rejectAll.mockResolvedValue(3);

    const receipt = await dismissAllCameraReviews.confirm(ctx, { cameraId: CAMERA });

    expect(pageRead).toHaveBeenCalledExactlyOnceWith(ctx.sb, 'org-1', 1, CAMERA);
    expect(rejectAll).toHaveBeenCalledExactlyOnceWith(ctx.sb, { cameraId: CAMERA });
    expect(receipt).toBe('✓ Discarded 3 questions from that camera — no counts changed.');
  });

  it('reports the number the sweep actually cleared, not the number staged', async () => {
    pageRead.mockResolvedValue(pageOf([], { total: 12 }));
    rejectAll.mockResolvedValue(15);

    const receipt = await dismissAllCameraReviews.confirm(ctx, { cameraId: null });

    expect(rejectAll).toHaveBeenCalledWith(ctx.sb, { cameraId: null });
    // An org-wide sweep names no camera, so it spends no read looking one up.
    expect(pageRead).not.toHaveBeenCalled();
    expect(receipt).toBe('✓ Discarded 15 camera questions — no counts changed.');
  });

  it('names the camera it swept, read fresh rather than carried on the card', async () => {
    pageRead.mockResolvedValue(
      pageOf([], {
        total: 9,
        cameras: [{ id: CAMERA, label: 'Stock Room', total: 9, unidentified: 0 }],
      }),
    );
    rejectAll.mockResolvedValue(9);

    const receipt = await dismissAllCameraReviews.confirm(ctx, { cameraId: CAMERA });

    expect(rejectAll).toHaveBeenCalledWith(ctx.sb, { cameraId: CAMERA });
    expect(receipt).toBe('✓ Discarded 9 questions from Stock Room — no counts changed.');
  });

  it('says nothing was left rather than claiming a discard that did not happen', async () => {
    rejectAll.mockResolvedValue(0);

    const receipt = await dismissAllCameraReviews.confirm(ctx, { cameraId: null });

    expect(receipt).toBe('✓ Nothing was left to discard — those questions were already answered.');
  });

  it('relays the RPC’s capability refusal as permission denied', async () => {
    rejectAll.mockRejectedValue(new Error('forbidden: capability'));

    expect(
      (await refusalOf(dismissAllCameraReviews.confirm(ctx, { cameraId: null }))).category,
    ).toBe('permission denied');
  });

  it('rejects a payload that no longer matches the action', () => {
    expect(dismissAllCameraReviews.payloadSchema.safeParse({}).success).toBe(false);
    expect(dismissAllCameraReviews.payloadSchema.safeParse({ cameraId: null }).success).toBe(true);
  });
});

describe('the review notice after an Argus discard', () => {
  it('is refreshed once for the session organization after one question is discarded', async () => {
    loadOne.mockResolvedValue(question());
    decide.mockResolvedValue({ status: 'rejected' });

    await dismissCameraReview.confirm(ctx, { resultId: RESULT });

    expect(scheduleRefresh).toHaveBeenCalledExactlyOnceWith('org-1');
  });

  it('is left alone when the discard is refused', async () => {
    loadOne.mockResolvedValue(question());
    decide.mockRejectedValue(new ReviewDecisionError('already_reviewed', 'Already reviewed'));

    await refusalOf(dismissCameraReview.confirm(ctx, { resultId: RESULT }));
    loadOne.mockResolvedValue(null);
    await refusalOf(dismissCameraReview.confirm(ctx, { resultId: RESULT }));

    expect(scheduleRefresh).not.toHaveBeenCalled();
  });

  it('is refreshed once after a sweep that cleared something', async () => {
    rejectAll.mockResolvedValue(4);

    await dismissAllCameraReviews.confirm(ctx, { cameraId: null });

    expect(scheduleRefresh).toHaveBeenCalledExactlyOnceWith('org-1');
  });

  it('is left alone after a sweep that cleared nothing or was refused', async () => {
    rejectAll.mockResolvedValueOnce(0);
    await dismissAllCameraReviews.confirm(ctx, { cameraId: null });
    rejectAll.mockRejectedValueOnce(new Error('forbidden: capability'));
    await refusalOf(dismissAllCameraReviews.confirm(ctx, { cameraId: null }));

    expect(scheduleRefresh).not.toHaveBeenCalled();
  });
});
