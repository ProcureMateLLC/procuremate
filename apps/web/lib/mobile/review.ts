/**
 * Pure mapper: the web review queue's shapes (queued inference-result deltas
 * and webcam-capture events) → the handheld's `MobileReviewItem` /
 * `MobileReviewPage` contract (`packages/shared-types/src/mobile.ts`).
 *
 * Supabase-free by design — the IO shell (`lib/review/load.ts`) reads
 * `PendingInferenceReview[]` / `WebcamReviewEvent[]` and hands them here, per
 * the repo's pure-core / IO-shell seam.
 *
 * `reviewQuestion` is kept as one small exported function on purpose: it is
 * the only place the text-v1 question sentence is allowed to live, so the
 * phone's own copy of it (it cannot import this server module) can be kept
 * matching by inspection rather than by accident.
 */

import type {
  MobileReviewChange,
  MobileReviewDirection,
  MobileReviewItem,
  MobileReviewPage,
} from '@procuremate/shared-types';
import {
  countUncheckedQuestion,
  displayOf,
  holdFor,
  shelfCountDiffers,
  type PendingInferenceReview,
  type ReviewDelta,
  type ReviewDirection,
} from '@/lib/inventory/pending-inference';
import { holdSentence } from '@/lib/review/guidance';
import { describeSinceReading } from '@/lib/review/since-reading';

const FALLBACK_ITEM_NAME = 'Unidentified item';

/** Current active, tenant-scoped inventory rows supplied by the IO loader. */
export type InferenceReviewTargets = ReadonlyMap<
  string,
  { name: string; roomId: string | null; quantityOnHand?: number }
>;

/**
 * What the web asks when a record has no agent note and no single proposal to
 * confirm — copied VERBATIM from `QuestionCard` in
 * `components/inventory/agent-detections-panel.tsx`, so both surfaces ask the
 * same thing of the same row. Change it there first.
 */
const NO_SUGGESTION_QUESTION =
  'Someone took something from this shelf and the camera could not tell what it was.';

/** The event-centric webcam row the lib/review/load IO shell builds for the other camera path. */
export interface WebcamReviewEvent {
  id: string;
  cameraId: string;
  cameraLabel: string | null;
  roomId: string | null;
  roomName: string | null;
  triggeredAt: string;
  snapshotUrl: string;
  detections: {
    index: number;
    inventoryItemId: string | null;
    itemName: string | null;
    quantity: number;
    confidence: number;
  }[];
}

function signToDirection(quantity: number): MobileReviewDirection {
  return quantity < 0 ? 'remove' : 'add';
}

/**
 * A change is confirmable in one tap when EITHER an item is resolved or one is
 * suggested — the phone confirms with `inventoryItemId ?? suggestedItemId`,
 * exactly as the web's "Yes — that's right" does. Only a change with neither
 * needs a person to name the item. The one rule, applied by both mappers.
 */
function needsItemChoice(inventoryItemId: string | null, suggestedItemId: string | null): boolean {
  return inventoryItemId === null && suggestedItemId === null;
}

/** A photo-backed delta, already resolved (or flagged) by the confidence gate, as a mobile change. */
function deltaToChange(
  delta: ReviewDelta,
  reviewHasIssues: boolean,
  countUnchecked: boolean,
): MobileReviewChange {
  const { direction } = displayOf(delta);
  const needsChoice = needsItemChoice(delta.inventoryItemId, delta.suggestedInventoryItemId);
  return {
    changeIndex: delta.sourceIndex,
    kind: 'delta',
    inventoryItemId: delta.inventoryItemId,
    suggestedItemId: delta.suggestedInventoryItemId,
    itemName: delta.label,
    quantity: countUnchecked ? 0 : delta.signedQuantity,
    direction,
    confidence: countUnchecked ? 0 : delta.confidence,
    ambiguous: delta.ambiguous,
    willApply: !countUnchecked && !needsChoice && !reviewHasIssues,
    needsItemChoice: needsChoice,
  };
}

/**
 * The camera's own proposal, when it has exactly one and nothing blocks it —
 * mirrors `suggestionOf` in `agent-detections-panel.tsx`. Anything messier
 * (several legacy deltas, an open issue, a delta naming no item) is a question
 * to answer, not a proposal to confirm.
 */
function hasSingleSuggestion(review: PendingInferenceReview): boolean {
  if (review.issues.length > 0 || review.deltas.length !== 1) return false;
  const delta = review.deltas[0];
  return delta !== undefined && (delta.inventoryItemId ?? delta.suggestedInventoryItemId) !== null;
}

/**
 * What an imagery-era card asks, mirroring the web's `QuestionCard`: the
 * agent's own note when it could not tell what happened, else — when there is
 * no single proposal to confirm — the web's stock sentence. A row whose deltas
 * were all unresolved therefore still carries its note instead of rendering
 * as an empty card.
 */
function imageryQuestion(review: PendingInferenceReview): string | null {
  return review.activityNote ?? (hasSingleSuggestion(review) ? null : NO_SUGGESTION_QUESTION);
}

/** "taken from Supply" / "added to Supply" / "moved at Supply" — the room+direction phrase every question sentence hangs off of. */
function directionPhrase(direction: ReviewDirection | null, roomName: string): string {
  if (direction === 'remove') return `taken from ${roomName}`;
  if (direction === 'add') return `added to ${roomName}`;
  return `moved at ${roomName}`;
}

/** Appended only when direction itself is unresolved, so the question asks for it too. */
function directionQuestionSuffix(direction: ReviewDirection | null): string {
  return direction === null ? ', and did it arrive or leave' : '';
}

/**
 * The one plain sentence a text-v1 record asks a reviewer when its change is
 * synthetic (no single delta rides it), built from `reviewContext` +
 * `roomName` (plus `activityNote` when the item itself is the question). Null
 * for anything that is not a text-v1 record — a photo-backed review has
 * changes to confirm, not a question to answer. A text-v1 record that carries
 * one delta asks what the web asks of it instead (`imageryQuestion`).
 */
export function reviewQuestion(review: PendingInferenceReview): string | null {
  const context = review.reviewContext;
  if (context === null) return null;
  const roomName = review.roomName ?? 'the room';
  const phrase = directionPhrase(context.direction, roomName);
  const suffix = directionQuestionSuffix(context.direction);
  if (context.itemName !== null) {
    return `Was it ${context.quantity} ${context.itemName} ${phrase}${suffix}?`;
  }
  const prefix = review.activityNote ? `${review.activityNote} — ` : '';
  return `${prefix}${context.quantity} ${phrase}. What was it${suffix}?`;
}

/**
 * The one delta the gate left behind a text-v1 question, when there is EXACTLY
 * one. The ingest writes a `confident_change` as one delta and NO `review`
 * block, so its `reviewContext` is the placeholder "both unknown, quantity 1"
 * while this delta holds the facts — which is why the change is built from the
 * delta whenever it exists, never from the context beside it.
 */
function carriedDelta(review: PendingInferenceReview): ReviewDelta | null {
  return review.deltas.length === 1 ? (review.deltas[0] ?? null) : null;
}

/**
 * The text-v1 record's single change.
 *
 * When one usable delta rides the question, the change IS that delta, built
 * exactly as a photo-backed one is — its source index, item ids, label, signed
 * quantity, sign-derived direction, and confidence — so the phone's one-tap
 * confirm posts what the web's `confirmSuggestion` posts (`source_index` +
 * `inventory_item_id ?? suggestedItemId` + `signedQuantity`). Taking the
 * quantity from the placeholder context instead posted +1 for a change the
 * camera stored as -3, which the approve RPC refuses as a reversed direction.
 *
 * With zero or several deltas the change stays synthetic from `reviewContext`:
 * quantity signed from the stated direction (never guessed; when direction is
 * itself the question the magnitude stays positive and direction travels as
 * null), both ids null so `needsItemChoice` holds, and the phone's only path
 * is naming the item, which posts `source_index: null` — `changeIndex` is then
 * a placeholder the phone never sends.
 */
function textReviewChange(
  review: PendingInferenceReview,
  reviewHasIssues: boolean,
): MobileReviewChange {
  const delta = carriedDelta(review);
  if (delta) return deltaToChange(delta, reviewHasIssues, review.countUnchecked);
  const context = review.reviewContext;
  if (context === null) {
    throw new Error('textReviewChange requires a review with reviewContext');
  }
  const quantity = context.direction === 'remove' ? -context.quantity : context.quantity;
  return {
    changeIndex: 0,
    kind: 'delta',
    inventoryItemId: null,
    suggestedItemId: null,
    itemName: context.itemName ?? FALLBACK_ITEM_NAME,
    quantity,
    direction: context.direction,
    // Text-v1 carries no probabilistic confidence — it is a local match
    // reported as a question, not a vision guess, so there is nothing to
    // clamp; 0 reads as "unknown until answered".
    confidence: 0,
    ambiguous: false,
    willApply: false,
    needsItemChoice: true,
  };
}

/**
 * The one sentence a queued inference record asks its reviewer, or null when it
 * asks nothing because the single change it proposes already says everything.
 *
 * Exported for the same reason `reviewQuestion` is, and with the same intent:
 * WHICH of the two sentence sources a record uses is itself a rule, and it now
 * has a second reader. Argus's camera-review card quotes this; quoting
 * `activityNote` alone dropped the product the helper had already recognised,
 * so the card read "Someone took something from this shelf…" about a row the
 * review screen and the handheld both name an item on — and a dismissal is
 * irreversible.
 */
export function inferenceReviewQuestion(review: PendingInferenceReview): string | null {
  const unchecked = countUncheckedQuestion(review);
  if (unchecked) return unchecked;
  if (review.guidance) return `${review.guidance.message} ${review.guidance.action}`;
  const isTextV1 = review.thumbnailUrl === null && review.reviewContext !== null;
  // A text-v1 record asks its own sentence only while its change is synthetic;
  // once one delta rides the change it is a proposal, and the web's rule
  // decides whether anything is asked at all (`activityNote`, else nothing
  // when the proposal is confirmable, else the stock sentence).
  const asksOwnSentence = isTextV1 && carriedDelta(review) === null;
  return asksOwnSentence ? reviewQuestion(review) : imageryQuestion(review);
}

/**
 * Maps a queued inference-result review into the handheld contract — either
 * its photo-backed deltas, or (when `thumbnailUrl` is null and `reviewContext`
 * is set) the single text-v1 change and whatever that record asks.
 *
 * `localEvidence` (PM-475) is deliberately not surfaced: those before/after
 * frames live on the facility machine and the web fetches them from the
 * helper's localhost, which a phone cannot reach.
 */
export function inferenceReviewToMobile(
  review: PendingInferenceReview,
  targets?: InferenceReviewTargets,
): MobileReviewItem {
  const cameraReads = new Set<string>();
  // This is a display-only copy: stored observations keep their original labels.
  // Missing or moved targets must not retain IDs the phone could confirm directly.
  const namedReview =
    targets === undefined
      ? review
      : {
          ...review,
          deltas: review.deltas.map((delta) => {
            const id = delta.inventoryItemId ?? delta.suggestedInventoryItemId;
            const target = id ? targets.get(id) : undefined;
            const name = target?.name.trim();
            if (!target || !name || review.roomId === null || target.roomId !== review.roomId) {
              return {
                ...delta,
                inventoryItemId: null,
                suggestedInventoryItemId: null,
                needsItemChoice: true,
              };
            }
            if (name !== delta.label) cameraReads.add(delta.label);
            return { ...delta, label: name };
          }),
        };
  const currentReview = {
    ...namedReview,
    deltas: namedReview.deltas.map((delta) =>
      holdFor(review, delta.inventoryItemId ?? delta.suggestedInventoryItemId)?.kind ===
      'superseded'
        ? {
            ...delta,
            inventoryItemId: null,
            suggestedInventoryItemId: null,
            needsItemChoice: true,
          }
        : delta,
    ),
  };
  const holdSentences = (review.holds ?? []).map((hold) => {
    const id = hold.inventoryItemId.toLowerCase();
    const target = targets?.get(id);
    const delta = namedReview.deltas.find(
      (entry) => (entry.inventoryItemId ?? entry.suggestedInventoryItemId)?.toLowerCase() === id,
    );
    const targetName = target?.roomId === review.roomId ? target?.name.trim() : undefined;
    const itemName =
      targetName !== undefined && targetName.length > 0
        ? targetName
        : (delta?.label ?? review.reviewContext?.itemName ?? 'this item');
    return holdSentence(hold.kind, itemName);
  });
  const shelfSentences = namedReview.deltas.flatMap((delta) => {
    const id = delta.inventoryItemId ?? delta.suggestedInventoryItemId;
    const target = id ? targets?.get(id) : undefined;
    if (!id || !target || review.roomId === null || target.roomId !== review.roomId) return [];
    const counts = shelfCountDiffers(review, { id, quantityOnHand: target.quantityOnHand });
    return counts
      ? [
          `The camera counted ${counts.shelf} on the shelf before this; ${delta.label}’s count is ${counts.room}.`,
        ]
      : [];
  });
  // What was recorded since the camera saw this, said in `question` (never in
  // `issues`): it does not stop a confirm, the reviewer judges it.
  const sinceSentence =
    describeSinceReading(
      review.sinceReading,
      { capturedAt: review.capturedAt, receivedAt: review.receivedAt },
      new Map(
        [...(targets ?? new Map<string, { name: string }>())].map(
          ([id, target]) => [id.toLowerCase(), target.name.trim()] as const,
        ),
      ),
      // The phone's card closes with Dismiss, not Nothing changed.
      'tap Dismiss',
    )?.sentence ?? null;
  const isTextV1 = review.thumbnailUrl === null && review.reviewContext !== null;
  const reviewHasIssues = review.issues.length > 0;
  return {
    id: review.resultId,
    source: 'inference_result',
    capturedAt: review.capturedAt,
    cameraLabel: review.cameraLabel,
    roomId: review.roomId,
    roomName: review.roomName,
    imageUrl: review.thumbnailUrl,
    question:
      [
        inferenceReviewQuestion(currentReview),
        ...[...cameraReads].map((label) => `Camera read: ${label}`),
        ...holdSentences,
        ...shelfSentences,
        sinceSentence,
      ]
        .filter((part) => part !== null)
        .join(' ') || null,
    issues: review.issues,
    changes: isTextV1
      ? [textReviewChange(currentReview, reviewHasIssues)]
      : currentReview.deltas.map((delta) =>
          deltaToChange(delta, reviewHasIssues, currentReview.countUnchecked),
        ),
  };
}

/** Maps a queued webcam-capture event into the handheld contract. */
export function webcamEventToMobile(event: WebcamReviewEvent): MobileReviewItem {
  return {
    id: event.id,
    source: 'camera_event',
    capturedAt: event.triggeredAt,
    cameraLabel: event.cameraLabel ?? 'Camera',
    roomId: event.roomId,
    roomName: event.roomName,
    imageUrl: event.snapshotUrl,
    question: null,
    issues: [],
    changes: event.detections.map((detection) => {
      // A webcam detection never carries a catalog suggestion, so the shared
      // rule reduces to "is an item named".
      const suggestedItemId = null;
      const needsChoice = needsItemChoice(detection.inventoryItemId, suggestedItemId);
      return {
        changeIndex: detection.index,
        kind: 'delta',
        inventoryItemId: detection.inventoryItemId,
        suggestedItemId,
        itemName: detection.itemName ?? FALLBACK_ITEM_NAME,
        quantity: detection.quantity,
        direction: signToDirection(detection.quantity),
        confidence: detection.confidence,
        ambiguous: false,
        willApply: !needsChoice,
        needsItemChoice: needsChoice,
      };
    }),
  };
}

/**
 * Merges both review sources oldest first by capture time, for the handheld's
 * paginated review feed. Both streams are paged with the same page/pageSize,
 * so every page carries its slice of each.
 *
 * `webcamTotal` is separate from `webcam` on purpose and is REQUIRED: `webcam`
 * is one page's slice, after undecidable events were dropped, so a total
 * derived from its length would undercount. The caller head-counts the queue
 * predicate instead, on every page.
 *
 * A next page exists when the caller saw either stream fill its page
 * (`mayHaveMore`), or when either total says rows remain past this one. The
 * flag errs toward one empty fetch at an exact page multiple; the totals never
 * err at all — together they can never present a partial feed as complete.
 */
export function buildMobileReviewPage(input: {
  inference: PendingInferenceReview[];
  inferenceTargets?: InferenceReviewTargets;
  webcam: WebcamReviewEvent[];
  webcamTotal: number;
  page: number;
  pageSize: number;
  total: number;
  mayHaveMore: boolean;
}): MobileReviewPage {
  // Oldest first, like the web queue (`buildPendingInferenceReviews`): the order
  // the database lets a person answer one item's readings.
  const items = [
    ...input.inference.map((review) => inferenceReviewToMobile(review, input.inferenceTargets)),
    ...input.webcam.map(webcamEventToMobile),
  ].sort((a, b) => (a.capturedAt < b.capturedAt ? -1 : a.capturedAt > b.capturedAt ? 1 : 0));
  const consumed = input.page * input.pageSize;
  const nextCursor =
    input.mayHaveMore || consumed < input.total || consumed < input.webcamTotal
      ? String(input.page + 1)
      : null;
  return {
    items,
    nextCursor,
    total: input.total + input.webcamTotal,
  };
}
