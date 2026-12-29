/**
 * Camera review in chat: read the queue, and discard from it. Nothing here can
 * approve.
 *
 * This is the surface that decides whether a machine's guess becomes an
 * authoritative count, so only half of it is assistant-able. Confirming what a
 * camera saw stays on `/inventory/review` by decision, not oversight: the thing
 * a reviewer judges is evidence an action card cannot carry: a legacy photo,
 * or the before/after pictures a camera reading keeps on the facility computer.
 * An action card carries text rows only — the envelope both clients parse with
 * `.strict()` schemas has no image field, and adding one would break every
 * installed handheld. A card that cannot show the evidence cannot apply it.
 *
 * So: `list-camera-reviews` mirrors the screen's own read
 * (`getPendingInferenceReviewPageForOrg`) and `dismiss-camera-review` /
 * `dismiss-all-camera-reviews` are the "Nothing changed" and "Dismiss all"
 * buttons beside it. Both writes run the same engines the buttons run — the
 * dismiss-only seam `lib/review/dismiss` (Nothing changed) and
 * `rejectAllInferenceResults` —
 * and both are gated on `vision.accept`, the capability their RPCs check.
 * Discarding can never move stock: it sets the row to `rejected` and clears its
 * pending deltas, and that is all.
 *
 * Wording is the screen's: a waiting row is a "question", not a "detection",
 * and answering one is what changes a count. Two surfaces describing the same
 * row must not disagree in the only way a facility manager notices.
 */
import { z } from 'zod';
import { ToolError } from '@/lib/chat/sanitize';
import {
  displayOf,
  reviewIssuesWithHolds,
  type PendingInferenceReview,
  type ReviewDelta,
} from '@/lib/inventory/pending-inference';
import {
  getPendingInferenceReviewPageForOrg,
  type PendingInferenceReviewPage,
} from '@/lib/inventory/reads';
import { pluralizeUnit } from '@/lib/inventory/units';
import { rejectAllInferenceResults } from '@/lib/inventory/writes';
import { logger } from '@/lib/logger';
import { inferenceReviewQuestion } from '@/lib/mobile/review';
import { scheduleReviewNoticeRefresh } from '@/lib/notifications/review-alert';
import { relativeAgeAgo } from '@/lib/requests/relative-age';
import { dismissReview, ReviewDecisionError } from '@/lib/review/dismiss';
import { loadInferenceReviewTargets, loadPendingInferenceReview } from '@/lib/review/load';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

const GONE = 'that question is not waiting any more — list-camera-reviews shows what still is';
const QUEUE_UNAVAILABLE =
  'The camera review queue could not be read right now. Try again in a minute.';

/**
 * The refusal for anything outside the PM-449 text contract. Those rows came
 * with a photo the reviewer is meant to look at, and this card cannot show it,
 * so the honest answer is the page that can.
 */
const HAS_A_PHOTO =
  'that question comes with a photo, and I can’t show it to you here — open Review changes to look at it before deciding';

/**
 * True for a result delivered over the PM-449 text-only contract.
 *
 * Read off `reviewContext`, which `lib/inventory/pending-inference.ts` sets
 * from `isTextContractResult(summary)` and from nothing else — a photo-backed
 * row never has one. The review card carries no summary of its own, so this is
 * the same fact arriving by the only route a built review exposes.
 */
function isTextContractReview(review: PendingInferenceReview): boolean {
  return review.reviewContext !== null;
}

/** "3 Nitrile Gloves taken" — never the raw signed quantity, which reads backwards. */
function describeDelta(delta: ReviewDelta, countUnchecked: boolean): string {
  const { direction, magnitude } = displayOf(delta);
  const movement = `${delta.label} ${direction === 'remove' ? 'taken' : 'put back'}`;
  return countUnchecked ? `${movement} — count not checked` : `${magnitude} ${movement}`;
}

/** What the camera proposed, in words, or null when it proposed nothing. */
function cameraProposes(review: PendingInferenceReview): string | null {
  if (review.deltas.length === 0) return null;
  return review.deltas.map((delta) => describeDelta(delta, review.countUnchecked)).join('; ');
}

/**
 * The sentence a dismissal card quotes back.
 *
 * The shared seam's question first — `inferenceReviewQuestion` is the one place
 * that decides what a reviewer is asked about a row, and it is what the review
 * screen and the handheld ask. Quoting `activityNote` alone was wrong in the
 * DEFAULT configuration: with `vision.auto_apply_enabled` off, a helper that
 * recognised the product still routes the change to review, and the row then
 * carries BOTH the recognised item (in `reviewContext`) and a generic note
 * about automatic counting being switched off. The card showed only the note,
 * so a question the screen states as "Was it 1 Nitrile Gloves taken from Stock
 * Room?" read as unattributable noise — and discarding it is irreversible.
 *
 * Falls back to the camera's own proposal, then to stating the absence: the
 * seam returns null exactly when a single confirmable proposal speaks for
 * itself, and the review screen's stock sentence already lives in two places,
 * so a third copy here would drift.
 */
function askedOf(review: PendingInferenceReview): string {
  return (
    inferenceReviewQuestion(review) ??
    cameraProposes(review) ??
    'The camera did not say what it saw.'
  );
}

function roomOf(review: PendingInferenceReview): string {
  return review.roomName ?? 'No longer available';
}

/** "1000+" once the backlog read hit its cap, exactly as the screen shows it. */
function countLabel(total: number, isFloor: boolean): string {
  return isFloor ? `${total}+` : String(total);
}

/** A capped total is never singular: "1000+ question" would be a lie either way. */
function questionNoun(total: number, isFloor: boolean): string {
  return total === 1 && !isFloor ? 'question' : 'questions';
}

/**
 * How many photo-backed rows the sweep is about to take.
 *
 * These are EXACTLY the rows `dismiss-camera-review` refuses one at a time: the
 * thing a reviewer judges is the picture, and a card cannot show it. The sweep
 * is the screen's own "Dismiss all" and takes them regardless — which is fine,
 * and is why refusing it outright would put chat out of step with the button —
 * but a card that never mentions them leaves the single-dismiss guard one
 * sentence away from being talked around in the same conversation that raised
 * it ("fine, just clear that camera's queue").
 *
 * Counted over the whole filtered backlog (`photoTotal`), never off `reviews`:
 * photo rows are the oldest in the queue, so they come first and sit inside the
 * read cap. That cap cuts the NEWEST rows, so past it the count is a FLOOR —
 * a newer photo row is still possible, and a floor of zero means
 * "unknown", not "none".
 */
function unseenPhotoQuestions(queue: PendingInferenceReviewPage): {
  count: number;
  isFloor: boolean;
} {
  return { count: queue.photoTotal, isFloor: queue.mayHaveMore };
}

/**
 * The one queued row a dismissal is about, refusing what the user has not been
 * shown. Deliberately the same loader the deep link and the handheld use, so a
 * row chat can act on is exactly a row the queue displays.
 */
async function groundQuestion(
  ctx: ActionContext,
  resultId: string,
): Promise<PendingInferenceReview> {
  const review = await loadPendingInferenceReview(ctx.sb, ctx.session.organizationId, resultId);
  if (!review) throw new ToolError('not found', GONE);
  if (!isTextContractReview(review)) throw new ToolError('invalid input', HAS_A_PHOTO);
  return review;
}

/**
 * The seam names its refusals; this turns them into sentences a receipt can
 * show. `rpc` keeps the RPC's prefixed message (already rewritten into plain
 * language by the seam where there is a better wording), so the shared prefix
 * map decides its category rather than a second table here.
 */
function decisionRefusal(err: unknown): unknown {
  if (!(err instanceof ReviewDecisionError)) return err;
  switch (err.kind) {
    case 'already_reviewed':
      return new ToolError('invalid input', 'somebody already answered that question');
    case 'forbidden':
      return new ToolError('permission denied', err.message);
    case 'not_found':
      return new ToolError('not found', GONE);
    case 'invalid':
      return new ToolError('invalid input', err.message);
    case 'rpc':
      return refusalToToolError(err);
  }
}

// ── list-camera-reviews ─────────────────────────────────────────────────────

const listInput = z.object({
  cameraId: z
    .string()
    .uuid()
    .optional()
    .describe('From this read’s own `cameras` list — only that camera’s questions.'),
  page: z.number().int().min(1).max(100).optional().describe('Defaults to 1; 10 a page.'),
});

export const listCameraReviewsRead: ReadDefinition<z.infer<typeof listInput>> = {
  tool: {
    name: 'list-camera-reviews',
    description:
      'Camera questions waiting for a person, exactly as the Review changes page lists them — oldest first (the order one item’s readings must be answered in), 10 a page, optionally one camera. Each carries id, source, cameraId, camera, room, capturedAt, age, the question a reviewer is asked about it (the same sentence the review screen and the handheld ask, naming the product when the camera recognised one), what it proposed (cameraProposes), canDismissHere, and any issues. No photo: chat cannot show one, and a question with a photo is answered on the review page. `total` is everything waiting; when countIsFloor is true it is a LOWER BOUND, so say "at least" and never quote it as exact. `cameras` breaks the total down per camera and is where a cameraId comes from. Camera runtime questions only: photos an old browser webcam or phone camera took that still wait are not listed here, and are reviewed on the review page. Use for "is anything waiting for me", "what did the camera see", and to ground dismiss-camera-review and dismiss-all-camera-reviews. Nothing here changes a count.',
    inputSchema: listInput,
  },
  async run(ctx, { cameraId, page }) {
    const queue = await getPendingInferenceReviewPageForOrg(
      ctx.sb,
      ctx.session.organizationId,
      page ?? 1,
      cameraId,
    );
    if (queue.readFailed) throw new ToolError('temporary failure', QUEUE_UNAVAILABLE);
    const heldReviews = queue.reviews.filter((review) => (review.holds?.length ?? 0) > 0);
    const targets = await loadInferenceReviewTargets(
      ctx.sb,
      ctx.session.organizationId,
      heldReviews,
    ).catch(() => {
      logger.warn('camera review hold names unavailable');
      return new Map();
    });
    return {
      data: {
        questions: queue.reviews.map((review) => ({
          id: review.resultId,
          // Constant: this read covers only the inference queue. Legacy browser-
          // webcam photos still waiting are reviewed on the review page instead.
          // Carried anyway so a dismissal names the source it is acting on.
          source: 'inference_result' as const,
          cameraId: review.cameraId,
          camera: review.cameraLabel,
          room: review.roomName,
          capturedAt: review.capturedAt,
          age: relativeAgeAgo(review.capturedAt),
          // The shared seam's sentence, not the raw note: a row whose product
          // the helper recognised says so here, exactly as the review screen
          // and the handheld say it.
          question: inferenceReviewQuestion(review),
          cameraProposes: cameraProposes(review),
          canDismissHere: isTextContractReview(review),
          issues: reviewIssuesWithHolds(review, targets),
        })),
        total: queue.total,
        countIsFloor: queue.mayHaveMore,
        page: queue.page,
        pageSize: queue.pageSize,
        cameras: queue.cameras.map(({ id, label, total }) => ({
          id,
          camera: label ?? 'Unnamed camera',
          total,
        })),
      },
      resultCount: queue.reviews.length,
    };
  },
};

// ── dismiss-camera-review ───────────────────────────────────────────────────

const dismissInput = z.object({
  resultId: z.string().uuid().describe('From list-camera-reviews.'),
});
type DismissInput = z.infer<typeof dismissInput>;

export const dismissCameraReview: ActionDefinition<DismissInput, DismissInput> = {
  kind: 'camera-review.dismiss',
  tool: {
    name: 'dismiss-camera-review',
    capability: 'vision.accept',
    description:
      'Discard one camera question — the "Nothing changed" answer on the Review changes page. Ground the resultId with list-camera-reviews and only offer a row whose canDismissHere is true: a question that came with a photo has to be looked at on the review page, and this refuses it. Discarding closes the question and changes NO inventory count; it cannot be undone. It can never approve anything — confirming what a camera saw stays on the review page. Anyone who can decide camera reviews can do this. Stages a card the user confirms.',
    inputSchema: dismissInput,
  },
  payloadSchema: dismissInput,

  async build(ctx, { resultId }) {
    const review = await groundQuestion(ctx, resultId);
    const asked = askedOf(review);
    const proposes = cameraProposes(review);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'camera-review.dismiss',
        display: {
          title: `Discard the question from ${review.cameraLabel}`,
          rows: [
            { label: 'Camera', value: review.cameraLabel },
            { label: 'Room', value: roomOf(review) },
            { label: 'Asked', value: asked },
            // What the camera named, when the question sentence did not already
            // carry it. Skipped when `askedOf` fell back to this very string —
            // no row on a card may repeat another.
            ...(proposes !== null && proposes !== asked
              ? [{ label: 'Camera proposes', value: proposes }]
              : []),
            { label: 'Seen', value: relativeAgeAgo(review.capturedAt) },
          ],
          consequence:
            'The question is closed and nothing else happens: no inventory count changes, now or later. This cannot be undone.',
        },
        payload: { resultId },
      },
    };
  },

  async confirm(ctx, { resultId }) {
    // Read fresh and org-scoped: the receipt names the camera as it is now, a
    // question somebody answered in the meantime stops here, and a row that is
    // no longer the text-contract kind is refused at the write as well as at
    // the card. No audit call — neither review route audits; the RPC stamps
    // `reviewed_by` / `reviewed_at` itself.
    const review = await groundQuestion(ctx, resultId);
    let receipt;
    try {
      receipt = await dismissReview(ctx.sb, {
        organizationId: ctx.session.organizationId,
        userId: ctx.session.userId,
        source: 'inference_result',
        id: resultId,
      });
    } catch (err) {
      throw decisionRefusal(err);
    }
    // Read off the seam's own answer rather than the request: a reject can only
    // come back `rejected` today, and saying so from the receipt keeps the
    // sentence true if that ever stops being so.
    if (receipt.status !== 'rejected') {
      throw new ToolError('temporary failure', 'the question was not discarded — try again');
    }
    // The bell and the Desktop's review notice count what still waits.
    scheduleReviewNoticeRefresh(ctx.session.organizationId);
    return `✓ Discarded the question from ${review.cameraLabel} — no counts changed.`;
  },
};

// ── dismiss-all-camera-reviews ──────────────────────────────────────────────

const dismissAllInput = z.object({
  cameraId: z
    .string()
    .uuid()
    .optional()
    .describe('From list-camera-reviews. Omit to clear every camera’s queue.'),
});
const dismissAllPayload = z.object({ cameraId: z.string().uuid().nullable() });

export const dismissAllCameraReviews: ActionDefinition<
  z.infer<typeof dismissAllInput>,
  z.infer<typeof dismissAllPayload>
> = {
  kind: 'camera-review.dismiss-all',
  tool: {
    name: 'dismiss-all-camera-reviews',
    capability: 'vision.accept',
    description:
      'Clear the camera review queue in one go — the "Dismiss all" button on the Review changes page. Prefer a cameraId from list-camera-reviews: in practice one badly-aimed camera produces nearly all the noise while the other cameras’ questions are worth answering. Omit it only to clear every camera. It discards everything still waiting, INCLUDING older entries the queue no longer shows AND questions that came with a photo — the ones dismiss-camera-review refuses one at a time because nobody has looked at the picture. It changes NO inventory count and cannot be undone. It can never approve anything. Anyone who can decide camera reviews can do this. Stages a card the user confirms.',
    inputSchema: dismissAllInput,
  },
  payloadSchema: dismissAllPayload,

  async build(ctx, { cameraId }) {
    // The queue's own read, so the card quotes the number the screen shows —
    // and its `cameras` entry is where the camera's name comes from. Scoped
    // reads return just that camera's entry.
    const queue = await getPendingInferenceReviewPageForOrg(
      ctx.sb,
      ctx.session.organizationId,
      1,
      cameraId,
    );
    if (queue.readFailed) throw new ToolError('temporary failure', QUEUE_UNAVAILABLE);
    if (queue.total === 0) {
      throw new ToolError(
        'invalid input',
        cameraId
          ? 'Nothing is waiting from that camera — list-camera-reviews shows which cameras have questions'
          : 'Nothing is waiting for review right now',
      );
    }
    const camera = cameraId
      ? (queue.cameras.find((entry) => entry.id === cameraId)?.label ?? 'that camera')
      : null;
    const count = countLabel(queue.total, queue.mayHaveMore);
    const noun = questionNoun(queue.total, queue.mayHaveMore);
    const photos = unseenPhotoQuestions(queue);
    // Named on the card, with the next action, rather than left to be
    // discovered afterwards — a photo question discarded here is closed
    // without anyone ever having looked at its picture, and there is no undo.
    // A capped read that counted none still hedges: a newer photo row past the
    // cap remains possible until CAMERA_AGENT_MIN_VERSION retires pre-0.2.0 Helpers.
    const photoClause =
      photos.count > 0 || photos.isFloor
        ? ` Some of these ${photos.count > 0 ? 'came' : 'may have come'} with a photo, and it is discarded without anyone looking at it — open Review changes first if you want to see those.`
        : '';
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'camera-review.dismiss-all',
        display: {
          title: camera
            ? `Discard ${count} ${noun} from ${camera}`
            : `Discard all ${count} camera ${noun}`,
          rows: [
            ...(camera ? [{ label: 'Camera', value: camera }] : []),
            { label: 'Waiting', value: `${count} ${noun}` },
            ...(photos.count > 0
              ? [
                  {
                    label: 'Came with a photo',
                    value: `${photos.isFloor ? 'at least ' : ''}${photos.count} ${pluralizeUnit(
                      'question',
                      photos.count,
                    )}`,
                  },
                ]
              : []),
          ],
          // The review screen's own confirmation, word for word: the sweep is
          // broader than the queue it is launched from, and that is the part a
          // number alone does not say.
          consequence: `${
            camera
              ? 'Everything this camera still has waiting for review is discarded'
              : 'Everything still waiting for review is discarded'
          } — including older entries the queue no longer shows. No inventory counts will change. This cannot be undone.${photoClause}`,
        },
        // No editable number: `total` is a floor once the backlog passes the
        // read cap, so offering it as a figure to adjust would invite someone
        // to "discard 50" from a sweep that clears everything regardless.
        payload: { cameraId: cameraId ?? null },
      },
    };
  },

  async confirm(ctx, { cameraId }) {
    // The camera's name, read before the sweep because afterwards it has no
    // questions left to name it by. Skipped entirely for an org-wide sweep.
    // A camera id from another org simply matches no rows in the RPC, which is
    // why nothing here has to prove ownership first.
    const camera = cameraId
      ? ((
          await getPendingInferenceReviewPageForOrg(ctx.sb, ctx.session.organizationId, 1, cameraId)
        ).cameras.find((entry) => entry.id === cameraId)?.label ?? 'that camera')
      : null;
    let dismissed: number;
    try {
      dismissed = await rejectAllInferenceResults(ctx.sb, { cameraId });
    } catch (err) {
      throw refusalToToolError(err);
    }
    // The RPC's own row count, never the card's: rows can arrive or be answered
    // between staging and confirming, and the receipt has to be what happened.
    if (dismissed === 0) {
      return '✓ Nothing was left to discard — those questions were already answered.';
    }
    scheduleReviewNoticeRefresh(ctx.session.organizationId);
    const noun = pluralizeUnit('question', dismissed);
    return camera
      ? `✓ Discarded ${dismissed} ${noun} from ${camera} — no counts changed.`
      : `✓ Discarded ${dismissed} camera ${noun} — no counts changed.`;
  },
};
