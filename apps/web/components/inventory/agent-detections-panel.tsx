'use client';

/**
 * Camera review, rebuilt to do one job (PM-452): *someone took something from
 * this shelf and we could not tell what it was — what was it?*
 *
 * The answer is picked from the items known to be in that room: a couple of
 * taps, not a form. Nothing else appears here — not motion, not unidentified
 * objects, not confident detections waiting for a rubber stamp. When the
 * camera has a specific proposal that the org's settings held for a person
 * (auto-apply off, or a moved camera), the card leads with that proposal so
 * confirming it is one tap.
 *
 * Two decisions from PM-456 survive the rebuild on purpose: Dismiss-all stays
 * (someone back from a week off should not answer last Tuesday's questions),
 * and the automatic-counts toggle does not come back (confident changes apply
 * on their own under the rebuild — that is behaviour, not a setting).
 *
 * Designed for a world where this queue is nearly always zero. If it is ever
 * showing hundreds again, the screen is not what is broken — but it is where
 * someone will notice first, so a camera that keeps producing unidentifiable
 * grabs is called out once, as its own cause, instead of paginated quietly.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { ArrowDownLeft, ArrowUpRight, Camera, Check, ChevronRight } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import {
  ADD_NAME_MAX,
  addFromReadingOffer,
  cameraLabelOf,
  countUncheckedQuestion,
  countsInOtherPackage,
  isCameraHint,
  describeCameraReading,
  displayOf,
  holdFor,
  itemAddedAfterReading,
  notOnListQuestion,
  rankItemsByCameraLabel,
  shelfCountDiffers,
  unitAdvice,
} from '@/lib/inventory/pending-inference';
import type {
  AddFromReadingOffer,
  PendingInferenceReview,
  ReviewDelta,
  ReviewDirection,
  ReviewHold,
  UnitAdvice,
} from '@/lib/inventory/pending-inference';
import { isOneToOneUnit } from '@/lib/inventory/camera-unit-key';
import type { PendingReviewCameraCount } from '@/lib/inventory/reads';
import { pluralizeUnit } from '@/lib/inventory/units';
import { suggestedAlertLevel } from '@/lib/inventory/low-stock-notice';
import {
  CHECK_COUNT_BEFORE_CONFIRMING,
  holdSentence,
  NO_REVIEW_PICTURES,
  REMOVAL_EXCEEDS_STOCK,
} from '@/lib/review/guidance';
import { DetectionThumbnail } from '@/components/inventory/detection-thumbnail';
import { LocalEvidencePair } from '@/components/camera/local-evidence-pair';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast';
import { Input } from '@/components/ui/input';

export interface ItemChoice {
  id: string;
  name: string;
  roomId: string | null;
  roomName: string | null;
  /** The unit its count is in: the room unit when set, else the shared product's. */
  unit?: string | null;
  /** When the room row was created, to warn about counting a change twice. */
  createdAt?: string | null;
  /** How many are on hand now, so a unit change can say what the count would read. */
  quantityOnHand?: number | null;
}

/** One shelf keeps producing unidentifiable grabs → that is a camera-angle or
 *  lighting problem, and saying so once beats the same question fifteen times.
 *  Counted over grabs the camera could not identify only: while automatic
 *  counts are off, a working camera queues every reading it DID identify, and
 *  calling those a camera problem would send someone to redraw a good area. */
const REPEAT_PROBLEM_THRESHOLD = 3;

export function AgentDetectionsPanel({
  reviews,
  items,
  page,
  pageSize,
  total,
  autoApplyEnabled = false,
  cameras = [],
  mayHaveMore = false,
  hasNextPage = page * pageSize < total,
  cameraId = null,
}: {
  reviews: PendingInferenceReview[];
  items: ItemChoice[];
  page: number;
  pageSize: number;
  total: number;
  autoApplyEnabled?: boolean;
  /** Every camera with waiting questions and its share of `total`. */
  cameras?: PendingReviewCameraCount[];
  /** True when the backlog read hit its cap, making `total` a floor ("N+"). */
  mayHaveMore?: boolean;
  hasNextPage?: boolean;
  /** When entered from one camera row, keep paging and recovery scoped to it. */
  cameraId?: string | null;
}) {
  // A `?reading=` link (`reviewReadingHref`) is resolved to its page once, by
  // the server. Keep that page in the address instead, so the refresh after
  // the card is answered shows this page again rather than saying the change
  // is no longer waiting.
  useEffect(() => {
    const url = new URL(window.location.href);
    if (!url.searchParams.has('reading')) return;
    url.searchParams.delete('reading');
    url.searchParams.set('reviewPage', String(page));
    window.history.replaceState(null, '', `${url.pathname}${url.search}${url.hash}`);
  }, [page]);

  if (reviews.length === 0) {
    if (hasNextPage) {
      return (
        <section className="pm-home-card mb-[18px] text-center">
          <h3>This page has no questions</h3>
          <p>There are newer questions to check.</p>
          {page > 1 ? (
            <Link className="pm-btn" href={reviewPageHref(page - 1, cameraId)}>
              Previous
            </Link>
          ) : null}
          <Link className="pm-btn is-primary" href={reviewPageHref(page + 1, cameraId)}>
            Next questions
          </Link>
        </section>
      );
    }
    if (page <= 1 || total === 0) {
      // A camera-scoped queue that is empty says only THIS camera is clear —
      // the whole-org "nothing needs your attention" would hide every other
      // camera's backlog right after a scoped dismiss-all.
      if (cameraId) {
        return (
          <section className="pm-home-card inv-camera-review inv-camera-review-empty mb-[18px]">
            <div className="inv-camera-review-empty-mark" aria-hidden="true">
              ✓
            </div>
            <div className="min-w-0 flex-1">
              <h3>Nothing waiting from this camera</h3>
              <p>Other cameras may still have questions waiting.</p>
            </div>
            <div className="inv-camera-review-empty-actions">
              <Link className="pm-btn is-primary" href={reviewPageHref(1, null)}>
                See every camera
              </Link>
            </div>
          </section>
        );
      }
      return (
        <section className="pm-home-card inv-camera-review inv-camera-review-empty mb-[18px]">
          <div className="inv-camera-review-empty-mark" aria-hidden="true">
            ✓
          </div>
          <div className="min-w-0 flex-1">
            <h3>Nothing needs your attention</h3>
            <p>
              {autoApplyEnabled
                ? 'Clear takes and restocks are handled automatically and show in Activity.'
                : 'The camera has no questions. Camera activity shows in the timeline.'}
            </p>
          </div>
          <div className="inv-camera-review-empty-actions">
            <Link className="pm-btn" href="/timeline?source=camera">
              View camera activity
            </Link>
            <Link className="pm-btn" href="/camera">
              Cameras
            </Link>
          </div>
        </section>
      );
    }
    return (
      <section className="pm-home-card mb-[18px] text-center">
        <h3 className="m-0 text-[15px] font-bold text-ink">This page is now clear</h3>
        <p className="mt-1 text-sm text-ink-3">Those questions were already answered.</p>
        <Link className="pm-btn is-primary mt-3 inline-flex" href={reviewPageHref(1, cameraId)}>
          Back to the first questions
        </Link>
      </section>
    );
  }
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const repeatOffender = cameras.find((camera) => camera.unidentified >= REPEAT_PROBLEM_THRESHOLD);
  return (
    <section className="inv-camera-review inv-review-workspace">
      <header className="inv-review-toolbar">
        <div>
          <span className="pm-pill is-warn">
            {total}
            {mayHaveMore ? '+' : ''} waiting
          </span>
          <p>Counts stay unchanged until you confirm.</p>
        </div>
        <DismissAllBar
          total={total}
          mayHaveMore={mayHaveMore}
          cameras={cameras}
          cameraId={cameraId}
        />
      </header>
      {repeatOffender && !cameraId ? (
        <div className="inv-camera-review-repeat" role="note">
          <strong>{repeatOffender.label ?? 'One camera'}</strong> needs a camera angle or lighting
          check. <Link href="/camera/connect">Adjust its camera area</Link>
        </div>
      ) : null}

      <ReviewQueue
        // Next keeps this component's state across ?reviewPage= and camera
        // changes; a new page starts with no stored selection, so the
        // #camera-review-<id> hash ("Open the earlier reading") picks the card.
        // A refresh after a decision keeps the key, and so the selection.
        key={`${page}|${cameraId ?? ''}`}
        reviews={reviews}
        items={items}
        returnPage={page}
        cameraId={cameraId}
      />
      {totalPages > 1 || hasNextPage || page > 1 ? (
        <nav className="mt-4 flex items-center justify-between" aria-label="Question pages">
          {page > 1 ? (
            <Link className="pm-btn" href={reviewPageHref(page - 1, cameraId)}>
              Previous
            </Link>
          ) : (
            <span />
          )}
          <span className="text-xs text-ink-3">
            Page {page}
            {mayHaveMore ? '' : ` of ${totalPages}`}
          </span>
          {hasNextPage ? (
            <Link className="pm-btn" href={reviewPageHref(page + 1, cameraId)}>
              Next
            </Link>
          ) : (
            <span />
          )}
        </nav>
      ) : null}
    </section>
  );
}

function reviewPageHref(page: number, cameraId: string | null): string {
  const query = new URLSearchParams({ reviewPage: String(page) });
  if (cameraId) query.set('camera', cameraId);
  return `/inventory/review?${query.toString()}`;
}

/**
 * Empty the queue in one action (PM-456).
 *
 * Dismissing DISCARDS: the events are cleared from review and no count ever
 * changes, and the confirmation says so in as many words — this must never
 * read like a bulk approval. It is one set-based request regardless of queue
 * size, because the queue has reached several hundred rows in a day and
 * per-row requests would time out.
 *
 * Honesty rules, in order of what can go wrong:
 *   - The sweep clears EVERYTHING still awaiting review — including rows the
 *     queue read caps out on and legacy/unmatched rows it never surfaces — so
 *     the confirmation says so instead of asserting an exact number, and the
 *     result toast reports the server's real count.
 *   - Success is a toast: `router.refresh()` swaps this bar for the empty
 *     state, so a local notice would unmount before anyone read it.
 *   - Failure stays inline as role="alert" in the error color, and never
 *     refreshes — a failed dismissal must not look like a slow success.
 *
 * When more than one camera has questions waiting, each gets its own scope
 * chip: in practice one badly-aimed camera produces nearly all of the noise
 * while the others' questions may be worth answering.
 */
function DismissAllBar({
  total,
  mayHaveMore,
  cameras,
  cameraId,
}: {
  total: number;
  mayHaveMore: boolean;
  cameras: PendingReviewCameraCount[];
  cameraId: string | null;
}) {
  const router = useRouter();
  const confirm = useConfirm();
  const toast = useToast();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const scopedLabel = cameraId
    ? (cameras.find((camera) => camera.id === cameraId)?.label ?? 'this camera')
    : null;
  const countLabel = mayHaveMore ? `${total}+` : `${total}`;
  const noun = total === 1 && !mayHaveMore ? 'question' : 'questions';

  async function dismissAll() {
    const confirmed = await confirm({
      title: scopedLabel
        ? `Discard ${countLabel} ${noun} from ${scopedLabel}?`
        : `Discard all ${countLabel} camera ${noun}?`,
      description: `${
        scopedLabel
          ? 'Everything this camera still has waiting for review is discarded'
          : 'Everything still waiting for review is discarded'
      } — including older entries the queue no longer shows. No inventory counts will change. This cannot be undone.`,
      confirmLabel: mayHaveMore ? 'Discard everything' : `Discard ${total}`,
      destructive: true,
    });
    if (!confirmed) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch('/api/inference-results/dismiss-all', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(cameraId ? { camera_id: cameraId } : {}),
        cache: 'no-store',
      });
      const payload = (await response.json().catch(() => null)) as {
        ok?: boolean;
        data?: { dismissed: number };
        error?: { message?: string };
      } | null;
      if (!response.ok || !payload?.data) {
        setError(payload?.error?.message ?? 'Could not dismiss — nothing was changed.');
        return;
      }
      toast.success(`${payload.data.dismissed} dismissed`, 'No inventory counts changed.');
      router.refresh();
    } catch (caught) {
      // The request may have committed with the response lost, so do not claim
      // nothing happened — and keep the evidence somewhere debuggable.
      console.error('dismiss-all request failed', caught);
      setError('The dismissal may not have gone through — refresh to check the queue.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <div className="inv-camera-review-dismiss-all">
      <div className="flex flex-wrap items-center justify-between gap-2">
        {scopedLabel ? (
          <p className="m-0 text-sm text-ink-2">
            Showing only <strong>{scopedLabel}</strong>.{' '}
            <Link className="underline" href={reviewPageHref(1, null)}>
              See every camera
            </Link>
          </p>
        ) : null}
        <button
          type="button"
          className="pm-btn"
          onClick={() => void dismissAll()}
          disabled={submitting}
        >
          {submitting
            ? 'Dismissing…'
            : scopedLabel
              ? `Dismiss all ${countLabel} from this camera`
              : `Dismiss all ${countLabel}`}
        </button>
      </div>
      {!cameraId && cameras.length > 1 ? (
        <div className="mt-2 flex flex-wrap items-center gap-2" aria-label="Questions by camera">
          <span className="text-xs text-ink-3">By camera:</span>
          {cameras.map((camera) => (
            <Link key={camera.id} className="pm-btn is-sm" href={reviewPageHref(1, camera.id)}>
              {camera.label ?? 'Unnamed camera'} · {camera.total}
              {mayHaveMore ? '+' : ''}
            </Link>
          ))}
        </div>
      ) : null}
      {error ? (
        <p
          role="alert"
          className="mb-0 mt-2 rounded-md bg-[var(--pm-err-bg)] px-2 py-1 text-sm font-semibold text-[var(--pm-err)]"
        >
          {error}
        </p>
      ) : null}
    </div>
  );
}

function subscribeToReviewAnchor(onChange: () => void) {
  window.addEventListener('hashchange', onChange);
  return () => window.removeEventListener('hashchange', onChange);
}

function ReviewQueue({
  reviews,
  items,
  returnPage,
  cameraId,
}: {
  reviews: PendingInferenceReview[];
  items: ItemChoice[];
  returnPage: number;
  cameraId: string | null;
}) {
  const [openResultId, setOpenResultId] = useState<string | null>();
  // The linked card once this page has shown it.
  const [shownAnchor, setShownAnchor] = useState<string | null>(null);
  const anchor = useSyncExternalStore(
    subscribeToReviewAnchor,
    () => window.location.hash,
    () => '',
  );
  const anchoredResultId =
    openResultId === undefined && anchor.startsWith('#camera-review-')
      ? anchor.slice('#camera-review-'.length)
      : undefined;
  const requestedResultId = anchoredResultId ?? openResultId;
  const anchorOnPage =
    anchoredResultId !== undefined &&
    reviews.some((review) => review.resultId === anchoredResultId);
  if (anchorOnPage && anchoredResultId !== shownAnchor) setShownAnchor(anchoredResultId ?? null);
  // A link to one card that is not on this page opens nothing: another card
  // in its place would be answered as if it were the one asked about. Once
  // the linked card was shown and then answered, the queue moves on to the
  // next card as after any answer.
  const anchoredElsewhere =
    anchoredResultId !== undefined && !anchorOnPage && anchoredResultId !== shownAnchor;
  const activeResultId =
    requestedResultId === null || anchoredElsewhere
      ? null
      : reviews.some((review) => review.resultId === requestedResultId)
        ? requestedResultId
        : (reviews[0]?.resultId ?? null);
  const stepperStatus = useRef<HTMLSpanElement>(null);

  function step(offset: 1 | -1) {
    const index = reviews.findIndex((review) => review.resultId === activeResultId) + offset;
    const target = reviews[index];
    if (!target) return;
    setOpenResultId(target.resultId);
    // The button just pressed disables at either end; keep focus on the position.
    if (index === 0 || index === reviews.length - 1) stepperStatus.current?.focus();
  }

  return (
    <div className="inv-review-layout">
      <nav className="inv-review-inbox" aria-label="Changes to review">
        {anchoredElsewhere ? (
          <p role="status" style={{ fontSize: 13, color: 'var(--pm-ink-2)', margin: '0 0 8px' }}>
            The change you opened is not on this page. It may already be answered.
          </p>
        ) : null}
        {reviews.map((review, index) => {
          const reading = singleReading(review);
          const direction =
            review.reviewContext?.direction ?? (reading ? displayOf(reading).direction : null);
          const selected = activeResultId === review.resultId;
          const name = review.reviewContext?.itemName ?? reading?.label ?? 'Identify the item';
          const DirectionIcon =
            direction === 'add' ? ArrowDownLeft : direction === 'remove' ? ArrowUpRight : Camera;
          return (
            <button
              key={review.resultId}
              type="button"
              className={`inv-review-inbox-row ${selected ? 'is-selected' : ''}`}
              aria-expanded={selected}
              aria-current={selected ? 'true' : undefined}
              aria-controls={`camera-review-${review.resultId}`}
              onClick={() => setOpenResultId(selected ? null : review.resultId)}
            >
              <span className="inv-review-inbox-icon">
                <DirectionIcon size={18} aria-hidden="true" />
              </span>
              <span className="inv-review-inbox-copy">
                {/* The icon is decorative; say the direction to screen readers. */}
                <span className="sr-only">
                  {direction === 'add'
                    ? 'Put back: '
                    : direction === 'remove'
                      ? 'Taken: '
                      : 'Taken or put back? '}
                </span>
                <strong>{name}</strong>
                <span>{review.roomName ?? review.cameraLabel}</span>
                <span className="inv-review-inbox-reason">
                  {review.guidance?.blocksApproval
                    ? 'Setup or stock check'
                    : review.issues.length > 0
                      ? 'Check event details'
                      : review.unidentified
                        ? 'Identify the item'
                        : 'Confirm the change'}
                </span>
                <small>
                  <CapturedTime iso={review.capturedAt} />
                </small>
              </span>
              <span className="inv-review-inbox-number" aria-hidden="true">
                {index + 1}
              </span>
              <ChevronRight size={15} aria-hidden="true" />
            </button>
          );
        })}
      </nav>
      <div className="inv-review-detail">
        {activeResultId !== null && reviews.length > 1 ? (
          <nav className="inv-review-stepper" aria-label="Move between changes">
            <span role="status" tabIndex={-1} ref={stepperStatus}>
              Change {reviews.findIndex((review) => review.resultId === activeResultId) + 1} of{' '}
              {reviews.length} on this page
            </span>
            <button
              type="button"
              className="pm-btn"
              disabled={reviews[0]?.resultId === activeResultId}
              onClick={() => step(-1)}
            >
              Previous change
            </button>
            <button
              type="button"
              className="pm-btn"
              disabled={reviews[reviews.length - 1]?.resultId === activeResultId}
              onClick={() => step(1)}
            >
              Next change
            </button>
          </nav>
        ) : null}
        {activeResultId === null ? (
          <div className="inv-review-select">
            <Check size={26} aria-hidden="true" />
            <h3>Choose a change to review</h3>
            <p>Your inventory stays unchanged until you confirm.</p>
          </div>
        ) : null}
        {reviews.map((review) => (
          <div key={review.resultId} hidden={activeResultId !== review.resultId}>
            <QuestionCard
              review={review}
              items={items.filter((item) => item.roomId === review.roomId)}
              returnPage={returnPage}
              cameraId={cameraId}
              expanded={activeResultId === review.resultId}
              onOpenReading={(resultId) => {
                // The earlier reading is in this list, or (oldest first) on an earlier page.
                if (!reviews.some((other) => other.resultId === resultId)) return false;
                setOpenResultId(resultId);
                document
                  .querySelector(`[aria-controls="camera-review-${resultId}"]`)
                  ?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
                return true;
              }}
            />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * What a card says instead of its confirm when the database would refuse it
 * right now (`camera_review_holds`): its item's count changed afterward, or
 * an earlier reading of the item must be answered first, which it opens.
 */
function HoldNote({
  hold,
  item,
  cameraId,
  onOpenReading,
}: {
  hold: ReviewHold;
  item: Pick<ItemChoice, 'id' | 'name'>;
  cameraId: string | null;
  onOpenReading: (resultId: string) => boolean;
}) {
  if (hold.kind === 'superseded') {
    return (
      <>
        <p className="m-0 w-full text-sm font-semibold">{holdSentence(hold.kind, item.name)}</p>
        <Link
          className="underline"
          href={`/inventory/${item.id}`}
          title={`Open ${item.name} to count it`}
        >
          Open {item.name} to count it
        </Link>
      </>
    );
  }
  const blocking = hold.blockingResultId;
  // Oldest first: the earlier reading is on this page or an earlier one. With
  // no page it is not in this queue (still being read, or another camera's).
  const page = hold.blockingPage ?? null;
  return (
    <>
      <p className="m-0 w-full text-sm font-semibold">{holdSentence(hold.kind, item.name)}</p>
      {blocking && page !== null ? (
        <Link
          className="pm-btn is-primary"
          href={`${reviewPageHref(page, cameraId)}#camera-review-${blocking}`}
          onClick={(event) => {
            if (onOpenReading(blocking)) event.preventDefault();
          }}
        >
          Open the earlier reading
        </Link>
      ) : cameraId ? (
        <Link className="underline" href={reviewPageHref(1, null)}>
          Show every camera
        </Link>
      ) : null}
    </>
  );
}

/** The camera's own proposal, when it has exactly one and nothing blocks it.
 *  Anything messier (multiple legacy deltas, unreadable rows) collapses into
 *  the plain question rather than growing an editor around it. */
function suggestionOf(review: PendingInferenceReview, items: ItemChoice[]) {
  if (review.issues.length > 0 || review.deltas.length !== 1) return null;
  const delta = review.deltas[0]!;
  const itemId = delta.inventoryItemId ?? delta.suggestedInventoryItemId;
  const item = items.find((choice) => choice.id === itemId);
  if (!item) return null;
  const display = displayOf(delta);
  return { delta, itemId: item.id, item, display };
}

/**
 * The room item the row's own name already identifies, so the person is not
 * asked to pick it. A row's name is a camera's label for what it read: since
 * Helper 0.3.23 a `text-v1` question's name is the label the cloud reader read
 * (a look-based description rides the note instead, `activityNote`), and a
 * `semantic-v1` name is the model's label. Either counts only when the database
 * gate attached that same item to the reading. Without that, a label that
 * happens to equal an item's name would become a one-tap answer the gate never
 * checked (another counting unit, a count out of range, an ambiguous product);
 * the card lists that item first instead, and the phone asks for a pick on the
 * same row.
 */
function knownContextItem(review: PendingInferenceReview, items: ItemChoice[]): ItemChoice | null {
  const context = review.reviewContext;
  const itemName = context?.itemName?.trim().toLowerCase();
  if (!context || !itemName) return null;
  const matches = items.filter((item) => item.name.trim().toLowerCase() === itemName);
  if (matches.length !== 1) return null;
  const match = matches[0]!;
  return review.deltas.some(
    (delta) => (delta.inventoryItemId ?? delta.suggestedInventoryItemId) === match.id,
  )
    ? match
    : null;
}

/** The single camera reading a card is about, when it carries exactly one. */
function singleReading(review: PendingInferenceReview): ReviewDelta | null {
  return review.deltas.length === 1 ? review.deltas[0]! : null;
}

/**
 * The source index a reviewer's answer may carry: the camera's one reading,
 * when the database will accept the answer as an edit of it. It refuses an
 * edit that reverses the detected direction, or that moves an already
 * resolved detection to another item, so those stay fresh statements (null).
 * The phone keeps the index only for the suggested item; that half is a
 * mobile release.
 */
function answeredReadingIndex(
  review: PendingInferenceReview,
  direction: ReviewDirection,
): number | null {
  const reading = singleReading(review);
  // No single reading, or one already resolved to an item.
  if (reading?.inventoryItemId !== null) return null;
  return displayOf(reading).direction === direction ? reading.sourceIndex : null;
}

function questionBadge(
  review: PendingInferenceReview,
  hasSuggestion: boolean,
  itemNeedsAnswer: boolean,
  leadsWithAdd: boolean,
  hold: ReviewHold | null,
): string {
  if (review.guidance?.blocksApproval) return 'Needs a setup or stock check';
  if (hold?.kind === 'superseded') return 'Changed since';
  if (hold?.kind === 'earlier_waiting') return 'Answer the earlier one first';
  if (hasSuggestion) return review.countUnchecked ? 'How many?' : 'Confirm one change';
  if (leadsWithAdd) return 'New item';
  if (itemNeedsAnswer) return 'Pick the item';
  return review.reviewContext?.direction ? 'Confirm one change' : 'Taken or put back?';
}

function QuestionCard({
  review,
  items,
  returnPage,
  cameraId,
  expanded,
  onOpenReading,
}: {
  review: PendingInferenceReview;
  items: ItemChoice[];
  returnPage: number;
  cameraId: string | null;
  expanded: boolean;
  /** Opens another reading of this page; false when it is not on it. */
  onOpenReading: (resultId: string) => boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [answerUncertain, setAnswerUncertain] = useState(false);
  const conflictRefresh = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (conflictRefresh.current !== null) clearTimeout(conflictRefresh.current);
    },
    [],
  );

  const [countToCorrect, setCountToCorrect] = useState<ItemChoice | null>(null);
  const [search, setSearch] = useState('');
  const [editingDetails, setEditingDetails] = useState(false);
  // What Cancel puts back: the count, item and direction from before Edit
  // details, so a number typed for another item never returns to the one-tap.
  const [editStart, setEditStart] = useState<{
    quantity: string;
    pickedItemId: string | null;
    answerDirection: ReviewDirection | null;
  } | null>(null);
  // Opening or closing Edit details unmounts the button that did it, so focus
  // moves on purpose: into the count, or back to Edit details.
  const editDetailsButton = useRef<HTMLButtonElement>(null);
  const editAmountInput = useRef<HTMLInputElement>(null);
  const focusAfterEdit = useRef<'amount' | 'edit-details' | null>(null);
  useEffect(() => {
    const target = focusAfterEdit.current;
    focusAfterEdit.current = null;
    if (target === 'amount') editAmountInput.current?.focus();
    else if (target === 'edit-details') editDetailsButton.current?.focus();
  }, [editingDetails]);
  const suggestion = suggestionOf(review, items);
  const contextItem = knownContextItem(review, items);
  const itemNeedsAnswer = contextItem === null || editingDetails;
  const reading = singleReading(review);
  // The package the camera counted, when it named one.
  const cameraPackage = reading?.unitName ?? review.cameraProduct?.packageType ?? null;
  // A camera hint's count is of things one at a time when it named no package.
  const hint = isCameraHint(review.reviewContext);
  const packageCheck = { packageUnknown: hint && cameraPackage === null };
  const [pickedItemId, setPickedItemId] = useState<string | null>(contextItem?.id ?? null);
  // The camera's own count when it read one change; picking an item answers
  // WHICH item and keeps it (the phone keeps it too) — unless that item is
  // counted in cases or packs, where a count of bottles cannot stand.
  const cameraCount = String(
    reading ? displayOf(reading).magnitude : (review.reviewContext?.quantity ?? 1),
  );
  const [quantity, setQuantity] = useState(
    review.countUnchecked ||
      (contextItem && countsInOtherPackage(contextItem, cameraPackage, packageCheck))
      ? ''
      : cameraCount,
  );
  // The one-step add: open from the start when the camera said the product is
  // not on the room's list, otherwise behind its own secondary button.
  // The server found another waiting reading that may be of this product
  // (`count_needed`): from then on the card asks for the shelf count.
  const [countNeeded, setCountNeeded] = useState(false);
  const offer = addFromReadingOffer(
    countNeeded ? { ...review, sameProductPending: true } : review,
    items,
  );
  const [addOpen, setAddOpen] = useState(offer?.primary ?? false);
  // The add's own route was not deployed yet: fall back to the add sheet.
  const [addUnavailable, setAddUnavailable] = useState(false);
  const advice = unitAdvice(review, items);
  const [answerDirection, setAnswerDirection] = useState<ReviewDirection | null>(
    review.reviewContext
      ? review.reviewContext.direction
      : (suggestion?.display.direction ?? 'remove'),
  );

  const roomLabel = review.roomName ?? 'Room unavailable';
  // The camera said this product is not one of the room's items: saying so is
  // the question, and "Nothing changed" must not be the obvious answer to it.
  const notOnList = suggestion ? null : notOnListQuestion(review);
  const question =
    notOnList ??
    countUncheckedQuestion(review) ??
    review.guidance?.message ??
    review.activityNote ??
    (suggestion || contextItem
      ? null
      : 'Someone took something from this shelf and the camera could not tell what it was.');
  const detailId = `camera-review-${review.resultId}`;

  // A reading that could not tell which item lists the likeliest ones first;
  // one that named an item (or read the very name of one) lists it first.
  // Nothing is picked for the person.
  const cameraLabel = cameraLabelOf(review);
  const choices =
    (review.catalogStatus === 'uncertain' || hint) && cameraLabel
      ? rankItemsByCameraLabel(items, cameraLabel)
      : leadFirst(items, review.catalogChoiceId ?? offer?.sameNameItemId ?? null);
  const query = search.trim().toLowerCase();
  const matchingItems = query
    ? choices.filter((item) => item.name.toLowerCase().includes(query))
    : choices;
  const visibleItems = matchingItems.slice(0, 30);
  const picked = pickedItemId ? items.find((item) => item.id === pickedItemId) : null;
  const quantityValue = Number(quantity);
  const quantityValid =
    quantity.trim() !== '' &&
    Number.isSafeInteger(quantityValue) &&
    quantityValue > 0 &&
    quantityValue <= MAX_INFERENCE_DELTA_QUANTITY;
  const suggestionMagnitude = review.countUnchecked
    ? quantityValid
      ? quantityValue
      : null
    : (suggestion?.display.magnitude ?? null);
  const suggestionItemUnit = suggestion?.item.unit?.trim();
  const suggestionUnit =
    suggestionItemUnit !== undefined && suggestionItemUnit.length > 0
      ? suggestionItemUnit
      : (cameraPackage ?? 'item');
  const suggestionCountNoun = isOneToOneUnit(suggestionUnit)
    ? suggestion?.item.name
    : pluralizeUnit(suggestionUnit, 2);
  const suggestionCountLabel = `How many ${suggestionCountNoun} were ${suggestion?.display.direction === 'add' ? 'put back' : 'taken'}?`;
  const answerVerb = answerDirection === 'add' ? 'put back' : 'taken';
  // The picked item's own unit when it counts in packages (a case, a pack, a
  // bottle), so the answer names what one of its count is.
  const pickedUnit =
    picked?.unit?.trim() && !isOneToOneUnit(picked.unit) ? picked.unit.trim() : null;
  const pickedOtherPackage = picked
    ? countsInOtherPackage(picked, cameraPackage, packageCheck)
    : false;
  const pickedAfterReading = picked ? itemAddedAfterReading(review, picked) : false;
  // What the database would answer now, said before the tap (camera_review_holds).
  const suggestionHold = holdFor(review, suggestion?.itemId ?? null);
  const pickedHold = holdFor(review, picked?.id ?? null);
  // The camera counts only the watched shelf; the room's count may hold more.
  const shelfDiffers = suggestion ? shelfCountDiffers(review, suggestion.item) : null;
  // What a picked answer records, in the unit its count is in ("2 cases of
  // Water taken"): the answer button's label, and beside Confirm change while
  // editing, where the sentence's own labels are for screen readers only.
  const answerSummary = !picked
    ? null
    : !quantityValid
      ? pickedUnit
        ? `Enter how many ${pluralizeUnit(pickedUnit, 2)} were ${answerVerb}`
        : `Enter how many were ${answerVerb}`
      : pickedUnit
        ? `${quantityValue} ${pluralizeUnit(pickedUnit, quantityValue)} of ${picked.name} ${answerVerb}`
        : `${quantityValue} ${picked.name} ${answerVerb}`;
  const answerSummaryId = `${detailId}-answer-summary`;

  function answerButton(label: string) {
    return (
      <button
        type="button"
        className="pm-btn is-primary"
        onClick={confirmAnswer}
        aria-describedby={editingDetails ? answerSummaryId : undefined}
        disabled={
          submitting ||
          !quantityValid ||
          answerDirection === null ||
          pickedAfterReading ||
          pickedHold !== null
        }
      >
        {label}
      </button>
    );
  }

  function startEditing() {
    setEditStart({ quantity, pickedItemId, answerDirection });
    setPickedItemId((current) => current ?? suggestion?.itemId ?? null);
    focusAfterEdit.current = 'amount';
    setEditingDetails(true);
  }

  function cancelEditing() {
    if (editStart) {
      setQuantity(editStart.quantity);
      setPickedItemId(editStart.pickedItemId);
      setAnswerDirection(editStart.answerDirection);
    }
    focusAfterEdit.current = 'edit-details';
    setEditingDetails(false);
  }

  function pick(item: ItemChoice) {
    if (review.countUnchecked && suggestion && !editingDetails) startEditing();
    if (pickedItemId === item.id) {
      setPickedItemId(null);
      return;
    }
    setPickedItemId(item.id);
    // A count of bottles is no count of cases: ask for it in the item's unit.
    if (countsInOtherPackage(item, cameraPackage, packageCheck)) setQuantity('');
    else if (!review.countUnchecked && quantity.trim() === '') setQuantity(cameraCount);
  }

  /** `target` is the item an approval changes, so a refusal can lead to it. */
  async function post(body: unknown, failureMessage: string, target?: ItemChoice) {
    setSubmitting(true);
    setError(null);
    setCountToCorrect(null);
    setAnswerUncertain(false);
    try {
      const response = await fetch(`/api/inference-results/${review.resultId}/review`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
      });
      if (!response.ok) {
        const responseBody = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        const message = responseBody?.error?.message ?? failureMessage;
        setError(message);
        // "Correct the count first" must come with the way to do it.
        if (target && message === REMOVAL_EXCEEDS_STOCK) setCountToCorrect(target);
        if (response.status === 409) {
          if (conflictRefresh.current !== null) clearTimeout(conflictRefresh.current);
          conflictRefresh.current = setTimeout(() => router.refresh(), 700);
        }
        return;
      }
      router.refresh();
    } catch {
      setAnswerUncertain(true);
      setError(
        'Your answer may have been saved, but the connection was lost. Refresh the queue before trying again.',
      );
    } finally {
      setSubmitting(false);
    }
  }

  /** Confirm the suggested item with its checked or typed count and original source index. */
  function confirmSuggestion() {
    if (!suggestion || (review.countUnchecked && !quantityValid)) return;
    void post(
      {
        action: 'approve_items',
        items: [
          {
            source_index: suggestion.delta.sourceIndex,
            inventory_item_id: suggestion.itemId,
            quantity: review.countUnchecked
              ? suggestion.display.direction === 'remove'
                ? -quantityValue
                : quantityValue
              : suggestion.delta.signedQuantity,
          },
        ],
      },
      'Could not apply the change',
      suggestion.item,
    );
  }

  /** The person named what was taken. When the answer is about the camera's
   *  own reading, it keeps that reading's source index, which is how the
   *  database learns the camera's label for the item a reviewer named (D23);
   *  a one-tap of the suggested item still teaches nothing there. Otherwise
   *  it is a fresh statement (`source_index: null`). */
  function confirmAnswer() {
    if (!picked || !quantityValid || answerDirection === null) return;
    void post(
      {
        action: 'approve_items',
        items: [
          {
            source_index: answeredReadingIndex(review, answerDirection),
            inventory_item_id: picked.id,
            quantity: answerDirection === 'remove' ? -quantityValue : quantityValue,
          },
        ],
      },
      'Could not apply the change',
      picked,
    );
  }

  /**
   * The person says one of an item counted one at a time is one of the camera's
   * packages: its room unit becomes that package word, through the item's own
   * edit route. No count changes, and the reading still waits for its answer;
   * the item is picked so confirming it is the next step.
   */
  async function countInPackage(item: ItemChoice, packageType: string) {
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch(`/api/inventory/${item.id}`, {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ unit: packageType }),
        cache: 'no-store',
      });
      if (!response.ok) {
        const responseBody = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setError(responseBody?.error?.message ?? `Could not change how ${item.name} is counted.`);
        return;
      }
      toast.success(
        `${item.name} is now counted in ${pluralizeUnit(packageType, 2)}`,
        'No count changed.',
      );
      setPickedItemId(item.id);
      router.refresh();
    } catch {
      setError('Could not reach the server — check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <article className="pm-card inv-camera-review-card is-open">
      <header className="inv-camera-review-summary">
        <span className="inv-camera-review-rail is-warn" aria-hidden="true" />
        <span className="inv-camera-review-summary-main">
          <span className="inv-camera-review-summary-title">
            <strong>{review.cameraLabel}</strong>
            <span className="pm-pill is-warn">
              {questionBadge(
                review,
                suggestion !== null,
                itemNeedsAnswer,
                offer?.primary === true && addOpen,
                suggestion && !editingDetails ? suggestionHold : null,
              )}
            </span>
          </span>
          <span className="inv-camera-review-summary-meta">
            {roomLabel !== review.cameraLabel ? `${roomLabel} · ` : ''}
            {relative(review.capturedAt)}
          </span>
        </span>
      </header>
      {expanded ? (
        <div id={detailId} role="region" aria-label={`Answer ${review.cameraLabel}'s question`}>
          <div className="inv-review-detail-grid">
            <section className="inv-review-evidence" aria-label="Camera evidence">
              <h3>What the camera saw</h3>
              {review.thumbnailUrl || question ? (
                <div
                  className={`inv-camera-review-unclear-detail ${review.thumbnailUrl ? 'has-evidence' : ''}`}
                >
                  {review.thumbnailUrl ? (
                    <div className="inv-camera-review-unclear-evidence">
                      <DetectionThumbnail
                        resultId={review.resultId}
                        initialUrl={review.thumbnailUrl}
                        hasDurablePath
                        eager
                      />
                      <span>Camera evidence · {relative(review.capturedAt)}</span>
                    </div>
                  ) : null}
                  {question ? (
                    <div className="inv-camera-review-unclear-copy">
                      <div>
                        <strong>{question}</strong>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}
              {review.localEvidence ? (
                <LocalEvidencePair
                  key={`${review.localEvidence.agentId}/${review.localEvidence.requestId}`}
                  agentId={review.localEvidence.agentId}
                  requestId={review.localEvidence.requestId}
                  pairs={review.localEvidence.pairs}
                  returnTo={`${reviewPageHref(returnPage, cameraId)}#camera-review-${review.resultId}`}
                />
              ) : !review.thumbnailUrl ? (
                <div className="inv-review-evidence-placeholder">
                  <Camera size={32} aria-hidden="true" />
                  <strong>No review pictures available</strong>
                  <p>{NO_REVIEW_PICTURES}</p>
                </div>
              ) : null}
            </section>
            <section className="inv-review-editor" aria-label="Confirm the change">
              {!editingDetails ? <h3>Confirm the change</h3> : null}
              {review.issues.length > 0 ? (
                <div
                  role="alert"
                  className="mb-2 rounded-md border border-[var(--pm-warn)] bg-[var(--pm-warn-bg)] p-3 text-sm text-[var(--pm-warn)]"
                >
                  {review.issues.join(' ')} Dismissing keeps counts safe.
                </div>
              ) : (
                <>
                  {suggestion && !editingDetails ? (
                    <div className="inv-camera-review-suggestion">
                      <span
                        className={`pm-pill ${suggestion.display.direction === 'add' ? 'is-pos' : 'is-warn'}`}
                      >
                        {suggestion.display.direction === 'add' ? 'Add' : 'Take'}
                      </span>
                      <strong>
                        {suggestionMagnitude !== null ? `${suggestionMagnitude} × ` : ''}
                        {suggestion.item.name}
                      </strong>
                      {suggestionMagnitude !== null &&
                      typeof suggestion.item.quantityOnHand === 'number' ? (
                        <span>
                          Stock: {suggestion.item.quantityOnHand} →{' '}
                          {suggestion.item.quantityOnHand +
                            (suggestion.display.direction === 'remove'
                              ? -suggestionMagnitude
                              : suggestionMagnitude)}
                        </span>
                      ) : null}
                      {shelfDiffers ? (
                        // A person's confirm applies the movement to the room's
                        // count; only an automatic write needs the two to agree.
                        <span className="w-full">
                          The camera counted {shelfDiffers.shelf} on the shelf before this;{' '}
                          {roomLabel}’s count is {shelfDiffers.room}.
                        </span>
                      ) : review.quantityEvidence?.before != null &&
                        review.catalogChoiceId === suggestion.itemId ? (
                        <span>
                          Camera saw: {review.quantityEvidence.before} before,{' '}
                          {review.quantityEvidence.after} after
                        </span>
                      ) : null}
                      {!review.countUnchecked && suggestion.delta.packaging ? (
                        <span>{suggestion.delta.packaging}</span>
                      ) : null}
                      {suggestion.delta.label !== suggestion.item.name ? (
                        <span>Camera read: {suggestion.delta.label}</span>
                      ) : null}
                      {/* A camera reading waiting for a person carries no confidence;
                      showing "0% sure" beside it would invent one. */}
                      {suggestion.delta.confidence > 0 ? (
                        <span>{Math.round(suggestion.delta.confidence * 100)}% sure</span>
                      ) : null}
                      {suggestionHold ? (
                        <HoldNote
                          hold={suggestionHold}
                          item={suggestion.item}
                          cameraId={cameraId}
                          onOpenReading={onOpenReading}
                        />
                      ) : (
                        <>
                          {/* The web shows only the guidance message, so the count
                              check sits where the one tap happens (PM-601). */}
                          <span className="w-full">{CHECK_COUNT_BEFORE_CONFIRMING}</span>
                          {review.countUnchecked ? (
                            <label className="inv-camera-review-quantity">
                              <span>{suggestionCountLabel}</span>
                              <Input
                                className="loc-input"
                                type="number"
                                min={1}
                                max={MAX_INFERENCE_DELTA_QUANTITY}
                                step={1}
                                inputMode="numeric"
                                required
                                value={quantity}
                                onChange={(event) => setQuantity(event.target.value)}
                              />
                            </label>
                          ) : null}
                          <button
                            type="button"
                            className="pm-btn is-primary"
                            onClick={confirmSuggestion}
                            disabled={submitting || (review.countUnchecked && !quantityValid)}
                          >
                            Confirm change
                          </button>
                        </>
                      )}
                    </div>
                  ) : null}
                  {offer && addOpen ? (
                    <AddFromReadingForm
                      // A refresh can change what the add asks (another reading of
                      // the product arrived): start the form over from the new offer.
                      key={`${offer.ask}:${offer.shelfCount ?? ''}`}
                      review={review}
                      offer={offer}
                      roomLabel={roomLabel}
                      onAlreadyOnList={(itemId, addedAfterReading, message) => {
                        setAddOpen(false);
                        setError(message);
                        // An older row is the product the camera missed: lead the
                        // person to it. A newer one already holds this change.
                        if (
                          itemId &&
                          !addedAfterReading &&
                          items.some((item) => item.id === itemId)
                        ) {
                          setPickedItemId(itemId);
                        }
                      }}
                      onUnavailable={(message) => {
                        setAddOpen(false);
                        setAddUnavailable(true);
                        setError(message);
                      }}
                      onCountNeeded={(message) => {
                        setCountNeeded(true);
                        setError(message);
                      }}
                    />
                  ) : null}
                  {suggestion && !editingDetails ? (
                    <button
                      ref={editDetailsButton}
                      type="button"
                      className="pm-btn inv-review-edit-details"
                      onClick={startEditing}
                      disabled={submitting}
                    >
                      Edit details
                    </button>
                  ) : null}
                  {!suggestion || editingDetails ? (
                    <div
                      className={`inv-camera-review-answer ${editingDetails ? 'inv-review-edit-form' : ''}`}
                    >
                      {editingDetails ? (
                        <div className="inv-review-edit-heading">
                          <strong>What changed?</strong>
                          <button
                            type="button"
                            className="pm-btn is-ghost"
                            onClick={cancelEditing}
                            disabled={submitting}
                          >
                            Cancel
                          </button>
                        </div>
                      ) : null}
                      {!editingDetails ? (
                        <strong>
                          {notOnList
                            ? 'If it is one of these after all, pick it:'
                            : review.reviewContext?.itemName
                              ? `Camera recognized ${review.reviewContext.itemName}.`
                              : answerDirection === 'add'
                                ? 'What was put back?'
                                : answerDirection === 'remove'
                                  ? 'What was taken?'
                                  : 'Which item changed?'}
                        </strong>
                      ) : null}
                      {!suggestion && reading && !review.countUnchecked ? (
                        <p className="m-0 text-sm text-ink-2">
                          Camera saw: {describeCameraReading(reading)}
                        </p>
                      ) : null}
                      {advice ? (
                        <UnitAdviceNote
                          advice={advice}
                          disabled={submitting}
                          onCountInPackage={() =>
                            void countInPackage(advice.item, advice.packageType)
                          }
                        />
                      ) : null}
                      {!editingDetails &&
                      (contextItem || review.reviewContext?.direction || suggestion) ? (
                        <button
                          ref={editDetailsButton}
                          type="button"
                          className="pm-btn is-sm"
                          onClick={startEditing}
                          disabled={submitting}
                        >
                          Edit details
                        </button>
                      ) : null}
                      {editingDetails ? (
                        <div
                          className="inv-review-sentence"
                          role="group"
                          aria-label="Correct the change"
                        >
                          <label className="inv-camera-review-quantity inv-review-sentence-amount">
                            <span>
                              {pickedUnit
                                ? `Quantity (${pluralizeUnit(pickedUnit, 2)})`
                                : 'Quantity'}
                            </span>
                            <input
                              ref={editAmountInput}
                              className="loc-input"
                              type="number"
                              min={1}
                              max={MAX_INFERENCE_DELTA_QUANTITY}
                              step={1}
                              inputMode="numeric"
                              disabled={submitting}
                              aria-label={
                                pickedUnit
                                  ? `How many ${pluralizeUnit(pickedUnit, 2)} of ${picked?.name ?? 'item'} were ${answerVerb}`
                                  : `How many ${picked?.name ?? 'item'} were ${answerVerb}`
                              }
                              value={quantity}
                              onChange={(event) => setQuantity(event.target.value)}
                            />
                          </label>
                          {/* The count is in the item's own unit; say which, in plain sight. */}
                          {pickedUnit ? (
                            <span className="inv-review-sentence-unit" aria-hidden="true">
                              {pluralizeUnit(pickedUnit, quantityValid ? quantityValue : 2)}
                            </span>
                          ) : null}
                          <label className="inv-review-edit-field">
                            <span>Item</span>
                            <select
                              className="loc-input"
                              aria-label="Item"
                              value={pickedItemId ?? ''}
                              disabled={submitting}
                              onChange={(event) => {
                                const item = items.find(
                                  (choice) => choice.id === event.target.value,
                                );
                                if (item) pick(item);
                                else setPickedItemId(null);
                              }}
                            >
                              <option value="">Choose an item</option>
                              {items.map((item) => (
                                <option key={item.id} value={item.id}>
                                  {item.name}
                                </option>
                              ))}
                            </select>
                          </label>

                          <label className="inv-review-edit-field inv-review-sentence-movement">
                            <span>Movement</span>
                            <select
                              className="loc-input"
                              aria-label="Movement"
                              value={answerDirection ?? ''}
                              disabled={submitting}
                              onChange={(event) => {
                                const direction = event.target.value;
                                if (direction === 'add' || direction === 'remove')
                                  setAnswerDirection(direction);
                              }}
                            >
                              <option value="" disabled>
                                Choose movement
                              </option>
                              <option value="remove">taken</option>
                              <option value="add">put back</option>
                            </select>
                          </label>
                        </div>
                      ) : null}
                      {!editingDetails && review.reviewContext?.direction === null ? (
                        <div>
                          <p className="mb-2 mt-0 text-sm text-ink-3">
                            Did it leave the shelf or go back on it?
                          </p>
                          <div className="flex flex-wrap gap-2" aria-label="How the shelf changed">
                            <button
                              type="button"
                              className={`pm-btn is-sm ${answerDirection === 'remove' ? 'is-primary' : ''}`}
                              aria-pressed={answerDirection === 'remove'}
                              onClick={() => setAnswerDirection('remove')}
                            >
                              Taken from shelf
                            </button>
                            <button
                              type="button"
                              className={`pm-btn is-sm ${answerDirection === 'add' ? 'is-primary' : ''}`}
                              aria-pressed={answerDirection === 'add'}
                              onClick={() => setAnswerDirection('add')}
                            >
                              Put back on shelf
                            </button>
                          </div>
                        </div>
                      ) : null}
                      {itemNeedsAnswer && items.length === 0 ? (
                        <p className="m-0 text-sm text-ink-3">
                          No items are tracked in {roomLabel} yet.
                        </p>
                      ) : itemNeedsAnswer && !editingDetails ? (
                        <>
                          {items.length > 8 ? (
                            <input
                              className="loc-input"
                              type="search"
                              placeholder={`Search ${roomLabel}…`}
                              aria-label={`Search items in ${roomLabel}`}
                              value={search}
                              onChange={(event) => setSearch(event.target.value)}
                            />
                          ) : null}
                          <ul
                            className="inv-camera-review-answer-items"
                            aria-label={`Items in ${roomLabel}`}
                          >
                            {visibleItems.map((item) => (
                              <li key={item.id}>
                                <button
                                  type="button"
                                  className={`pm-btn is-sm ${pickedItemId === item.id ? 'is-primary' : ''}`}
                                  aria-pressed={pickedItemId === item.id}
                                  onClick={() => pick(item)}
                                >
                                  {item.name}
                                </button>
                              </li>
                            ))}
                            {matchingItems.length > visibleItems.length ? (
                              <li className="text-xs text-ink-3">
                                {matchingItems.length - visibleItems.length} more — keep typing to
                                narrow it down
                              </li>
                            ) : null}
                          </ul>
                        </>
                      ) : null}
                      {picked && answerDirection !== null ? (
                        <div className="inv-camera-review-answer-confirm">
                          {editingDetails ? (
                            // In the sentence the confirm leads (DOM order is the
                            // visual order), and the summary beside it names the unit.
                            <>
                              {answerButton('Confirm change')}
                              <p id={answerSummaryId} className="inv-review-edit-summary">
                                {answerSummary}
                              </p>
                            </>
                          ) : null}
                          {pickedAfterReading ? (
                            // The database refuses this too (lib/review/decide.ts); say
                            // why before the person tries.
                            <p className="m-0 w-full text-xs font-semibold text-[var(--pm-warn)]">
                              You added {picked.name} after the camera saw this, so its count
                              already includes it. Choose Nothing changed.{' '}
                              <Link className="underline" href={`/inventory/${picked.id}`}>
                                Correct {picked.name}’s count
                              </Link>{' '}
                              if it is wrong.
                            </p>
                          ) : pickedHold ? (
                            <HoldNote
                              hold={pickedHold}
                              item={picked}
                              cameraId={cameraId}
                              onOpenReading={onOpenReading}
                            />
                          ) : (
                            // The same count check as the one-tap: a picked answer
                            // can still carry the wrong number of packages.
                            <p className="m-0 w-full text-xs text-ink-3">
                              {CHECK_COUNT_BEFORE_CONFIRMING}
                            </p>
                          )}
                          {pickedOtherPackage && pickedUnit ? (
                            <p className="m-0 w-full text-xs text-ink-3">
                              {picked.name} is counted in {pluralizeUnit(pickedUnit, 2)}, so enter
                              whole {pluralizeUnit(pickedUnit, 2)}. If only part of one was{' '}
                              {answerVerb}, choose Nothing changed and{' '}
                              <Link className="underline" href={`/inventory/${picked.id}`}>
                                correct {picked.name}’s count
                              </Link>
                              .
                            </p>
                          ) : null}
                          {!editingDetails ? (
                            <>
                              <label className="inv-camera-review-quantity">
                                <span>
                                  {pickedUnit
                                    ? `How many ${pluralizeUnit(pickedUnit, 2)}`
                                    : 'How many'}
                                </span>
                                <input
                                  className="loc-input"
                                  type="number"
                                  min={1}
                                  max={MAX_INFERENCE_DELTA_QUANTITY}
                                  step={1}
                                  inputMode="numeric"
                                  aria-label={
                                    pickedUnit
                                      ? `How many ${pluralizeUnit(pickedUnit, 2)} of ${picked.name} were ${answerVerb}`
                                      : `How many ${picked.name} were ${answerVerb}`
                                  }
                                  value={quantity}
                                  onChange={(event) => setQuantity(event.target.value)}
                                />
                              </label>
                              {answerButton(
                                quantityValid
                                  ? `${answerSummary} — confirm`
                                  : (answerSummary ?? ''),
                              )}
                            </>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ) : null}
                </>
              )}
            </section>
          </div>
          {error ? (
            <div role="alert" className="inv-camera-review-error">
              {error}
              {answerUncertain ? (
                <button type="button" className="pm-btn" onClick={() => router.refresh()}>
                  Refresh review queue
                </button>
              ) : null}
              {countToCorrect ? (
                <>
                  {' '}
                  <Link className="underline" href={`/inventory/${countToCorrect.id}`}>
                    Correct {countToCorrect.name}’s count
                  </Link>
                </>
              ) : null}
            </div>
          ) : null}
          <div className="inv-camera-review-actions">
            <button
              type="button"
              className={`pm-btn ${
                // A superseded reading closes when the reviewer says the count is right.
                suggestion && !editingDetails && suggestionHold?.kind === 'superseded'
                  ? 'is-primary'
                  : 'is-ghost'
              }`}
              onClick={() => void post({ action: 'reject' }, 'Could not dismiss')}
              disabled={submitting}
            >
              {review.guidance?.blocksApproval ? 'Dismiss observation' : 'Nothing changed'}
            </button>
            {offer && !addUnavailable ? (
              // The one-step add replaces the add sheet here: it leads the card
              // when the product is not on the list, else sits behind this.
              offer.primary ? null : (
                <button
                  type="button"
                  className="pm-btn"
                  aria-expanded={addOpen}
                  onClick={() => setAddOpen((open) => !open)}
                  disabled={submitting}
                >
                  Not tracked yet? Add it to {roomLabel}
                </button>
              )
            ) : review.roomId && !review.guidance?.blocksApproval ? (
              // Carries this question's id and anchor so the add sheet hands
              // the reviewer back to the same open question.
              <Link
                className="pm-btn"
                href={`${reviewPageHref(returnPage, cameraId)}&add=1&reviewRoom=${encodeURIComponent(review.roomId)}&reviewResult=${encodeURIComponent(review.resultId)}#${detailId}`}
              >
                Not tracked yet? Add it to {roomLabel}
              </Link>
            ) : null}
            {review.guidance?.blocksApproval ? (
              <Link className="pm-btn" href={review.guidance.href}>
                {review.guidance.action}
              </Link>
            ) : review.unidentified ? (
              // Only a grab the camera could not identify is a camera-area
              // problem; a named reading waiting for a person is not.
              <Link className="pm-btn" href="/camera/connect">
                Adjust camera area
              </Link>
            ) : null}
          </div>
        </div>
      ) : null}
    </article>
  );
}

/** The list with one item moved to the top, if it is there; the rest keep their order. */
function leadFirst<T extends { id: string }>(items: T[], id: string | null): T[] {
  if (!id) return items;
  const lead = items.find((item) => item.id.toLowerCase() === id.toLowerCase());
  return lead ? [lead, ...items.filter((item) => item !== lead)] : items;
}

/**
 * The camera's choice was held back only because its unit is not the item's.
 * One at a time: ask, with the count it would read, whether one item is one
 * package. Cases and packs: say which unit to answer in; nothing to change.
 */
function UnitAdviceNote({
  advice,
  disabled,
  onCountInPackage,
}: {
  advice: UnitAdvice<ItemChoice>;
  disabled: boolean;
  onCountInPackage: () => void;
}) {
  const { item, packageType } = advice;
  const packages = pluralizeUnit(packageType, 2);
  if (advice.kind === 'counted_in_other_unit') {
    const units = pluralizeUnit(advice.unit, 2);
    return (
      <p className="m-0 text-sm text-ink-2">
        The camera thinks this is {item.name}. It counted {packages}, but {item.name} is counted in{' '}
        {units}. If it is {item.name}, enter the change in {units}.
      </p>
    );
  }
  const onHand = item.quantityOnHand;
  return (
    <div className="grid gap-2">
      <p className="m-0 text-sm text-ink-2">
        The camera thinks this is {item.name} and counted {packages}. Is one {item.name} one{' '}
        {pluralizeUnit(packageType, 1)}?
        {typeof onHand === 'number'
          ? ` Your ${onHand} on hand would read ${onHand} ${pluralizeUnit(packageType, onHand)}.`
          : ''}
      </p>
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          className="pm-btn is-sm"
          onClick={onCountInPackage}
          disabled={disabled}
        >
          Yes, count in {packages}
        </button>
        <Link className="pm-btn is-sm" href={`/inventory/${item.id}`}>
          No, open {item.name}
        </Link>
      </div>
      <small className="text-xs text-ink-3">
        No count changes. Next time the camera can suggest {item.name} in one tap.
      </small>
    </div>
  );
}

/**
 * Save the level the low-stock alert watches for a just-added item, through the item's
 * own edit route (`PATCH /api/inventory/[id]`, the item's `reorder_point`). Answers
 * whether it saved; the add itself already succeeded either way.
 */
const ALERT_LEVEL_LABEL = 'Tell me when fewer than this many are left';

async function saveAlertLevel(itemId: string, level: number): Promise<boolean> {
  try {
    const response = await fetch(`/api/inventory/${itemId}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reorder_point: level }),
      cache: 'no-store',
    });
    return response.ok;
  } catch {
    return false;
  }
}

/**
 * Add the product the camera read to this room, with the count on the shelf
 * now (`POST /api/inference-results/[id]/add-to-room`). The camera's change is
 * not applied on top: the count written is the one the person confirmed. What it
 * asks follows `offer.ask`: one tap with the camera's count when it saw the
 * product go on the shelf, only how many are left when it saw some taken, and the
 * name and the count otherwise. The name, and a prefilled count, stay behind
 * "Change". No idempotency key: the reading's own state change is the retry
 * guard, and a retry answers with the row the first one made.
 */
function AddFromReadingForm({
  review,
  offer,
  roomLabel,
  onAlreadyOnList,
  onUnavailable,
  onCountNeeded,
}: {
  review: PendingInferenceReview;
  offer: AddFromReadingOffer;
  roomLabel: string;
  onAlreadyOnList: (itemId: string | null, addedAfterReading: boolean, message: string) => void;
  onUnavailable: (message: string) => void;
  /** The server would not take the camera's own count: ask for the shelf count. */
  onCountNeeded: (message: string) => void;
}) {
  const router = useRouter();
  const conflictRefresh = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (conflictRefresh.current !== null) clearTimeout(conflictRefresh.current);
    },
    [],
  );
  const toast = useToast();
  const [name, setName] = useState(offer.name);
  const [count, setCount] = useState(offer.shelfCount === null ? '' : String(offer.shelfCount));
  // The level the low-stock alert watches, prefilled from the first count until the
  // person types their own. Empty means "no alert for this item".
  const [typedTarget, setTypedTarget] = useState<string | null>(null);
  // Every field shows from the start only where nothing was prefilled for the person.
  const [editing, setEditing] = useState(offer.ask === 'count_on_shelf');
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();
  const countValue = Number(count);
  const valid =
    trimmed.length >= 1 &&
    trimmed.length <= ADD_NAME_MAX &&
    count.trim() !== '' &&
    Number.isSafeInteger(countValue) &&
    countValue >= 0 &&
    countValue <= MAX_INFERENCE_DELTA_QUANTITY;
  const target =
    typedTarget ?? String(suggestedAlertLevel(valid ? countValue : (offer.shelfCount ?? 1)));
  const targetValue = Number(target);
  const targetValid =
    target.trim() === '' ||
    (Number.isSafeInteger(targetValue) &&
      targetValue >= 1 &&
      targetValue <= MAX_INFERENCE_DELTA_QUANTITY);
  const unitWord = pluralizeUnit(offer.packageType, valid ? countValue : 2);
  const countLeft = offer.ask === 'count_left';
  const countQuestion = countLeft ? 'How many are left?' : 'How many are on the shelf now?';
  // A count nobody typed is named on the button that writes it.
  const label = trimmed || offer.name;
  const action =
    offer.ask === 'confirm_added' && valid && countValue > 0
      ? `Add ${countValue} × ${label} to ${roomLabel}`
      : `Add ${label} to ${roomLabel}`;
  const note =
    offer.ask === 'confirm_added' && !editing && offer.shelfCount !== null
      ? `The camera saw ${offer.shelfCount} ${pluralizeUnit(offer.packageType, offer.shelfCount)} go on the shelf, so its count starts at ${offer.shelfCount}. If some were already there, change it.`
      : countLeft
        ? 'Count what is left on the shelf. That number becomes its count.'
        : 'Count what is on the shelf now. What the camera saw is already in that number, so it is not applied again.';

  async function submit() {
    if (!valid) return;
    setSubmitting(true);
    setError(null);
    try {
      const response = await fetch(`/api/inference-results/${review.resultId}/add-to-room`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          display_name: trimmed,
          quantity_on_shelf: countValue,
          // The camera's own count: the server checks again that no other
          // reading waiting in the room may be more of this product.
          ...(offer.ask === 'confirm_added' && countValue === offer.shelfCount
            ? { count_from_camera: true }
            : {}),
        }),
        cache: 'no-store',
      });
      const payload = (await response.json().catch(() => null)) as {
        data?:
          | {
              outcome: 'added';
              inventory_item_id: string;
              display_name: string;
              quantity_on_hand: number;
              replayed: boolean;
            }
          | {
              outcome: 'already_on_list';
              inventory_item_id: string | null;
              added_after_reading: boolean;
              message: string;
            };
        error?: { message?: string; code?: string };
      } | null;
      if (!response.ok || !payload?.data) {
        const message = payload?.error?.message ?? 'Could not add it — nothing was changed.';
        if (payload?.error?.code === 'not_available') {
          onUnavailable(message);
          return;
        }
        if (payload?.error?.code === 'count_needed') {
          onCountNeeded(message);
          router.refresh();
          return;
        }
        setError(message);
        if (response.status === 409) {
          if (conflictRefresh.current !== null) clearTimeout(conflictRefresh.current);
          conflictRefresh.current = setTimeout(() => router.refresh(), 700);
        }
        return;
      }
      const data = payload.data;
      if (data.outcome === 'already_on_list') {
        onAlreadyOnList(data.inventory_item_id, data.added_after_reading, data.message);
        return;
      }
      const onShelf = `${data.quantity_on_hand} ${pluralizeUnit(offer.packageType, data.quantity_on_hand)} of ${data.display_name} on the shelf now.`;
      // A replayed add already had its chance to save a level; one set since stays.
      const alertLevel = data.replayed || target.trim() === '' ? null : targetValue;
      const alertSaved =
        alertLevel === null ? true : await saveAlertLevel(data.inventory_item_id, alertLevel);
      toast.success(
        data.replayed ? 'Already added' : `Added to ${roomLabel}`,
        alertLevel !== null && alertSaved
          ? `${onShelf} You'll be told when fewer than ${alertLevel} are left.`
          : onShelf,
      );
      if (!alertSaved) {
        toast.error(
          'The alert level was not saved',
          'Set it on the item page so ProcureMate can tell you when it runs low.',
        );
      }
      router.refresh();
    } catch {
      setError('Could not reach the server — check your connection and try again.');
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form
      className="inv-camera-review-suggestion inv-camera-review-add"
      aria-label={`Add ${offer.name} to ${roomLabel}`}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      {editing ? (
        <label className="inv-camera-review-add-name">
          <span>Name</span>
          <input
            className="loc-input"
            aria-label="Name"
            value={name}
            maxLength={ADD_NAME_MAX}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
      ) : null}
      {editing || countLeft ? (
        <label className="inv-camera-review-quantity">
          <span>{countQuestion}</span>
          <input
            className="loc-input"
            type="number"
            min={0}
            max={MAX_INFERENCE_DELTA_QUANTITY}
            step={1}
            inputMode="numeric"
            aria-label={countQuestion}
            value={count}
            onChange={(event) => setCount(event.target.value)}
          />
          <span>{unitWord}</span>
        </label>
      ) : null}
      <span className="w-full">{note}</span>
      {/* The alert level rides the same tap: a sentence until "Change" opens it. */}
      {editing ? (
        <label className="inv-camera-review-quantity">
          <span>Tell me when fewer than</span>
          <input
            className="loc-input"
            type="number"
            min={1}
            max={MAX_INFERENCE_DELTA_QUANTITY}
            step={1}
            inputMode="numeric"
            aria-label={ALERT_LEVEL_LABEL}
            value={target}
            onChange={(event) => setTypedTarget(event.target.value)}
          />
          <span>are left</span>
        </label>
      ) : (
        <span className="w-full">
          {target.trim() === ''
            ? 'No low-stock alert for this item.'
            : `Tell me when fewer than ${target} are left.`}
        </span>
      )}
      <button
        type="submit"
        className={`pm-btn ${offer.primary ? 'is-primary' : ''}`}
        disabled={!valid || !targetValid || submitting}
      >
        {submitting ? 'Adding…' : action}
      </button>
      {editing ? null : (
        <button
          type="button"
          className="pm-btn is-ghost is-sm"
          onClick={() => setEditing(true)}
          disabled={submitting}
        >
          {countLeft ? 'Change name or alert' : 'Change count, name or alert'}
        </button>
      )}
      {error ? (
        <p role="alert" className="m-0 w-full text-xs text-[var(--pm-err)]">
          {error}
        </p>
      ) : null}
    </form>
  );
}

const staticSubscription = () => () => {
  /* a timestamp's local wording never changes while the page is open */
};

/**
 * When the camera saw it, with the exact time as a tooltip. The server would
 * format that time in its own zone, so only the viewer's browser writes it.
 */
function CapturedTime({ iso }: { iso: string }) {
  const exact = useSyncExternalStore(
    staticSubscription,
    () => new Date(iso).toLocaleString(),
    () => undefined,
  );
  return (
    <time dateTime={iso} title={exact}>
      {relative(iso)}
    </time>
  );
}

function relative(iso: string) {
  const milliseconds = Date.now() - new Date(iso).getTime();
  if (milliseconds < 60_000) return 'just now';
  const minutes = Math.round(milliseconds / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} hour${hours === 1 ? '' : 's'} ago`;
  const days = Math.round(hours / 24);
  return `${days} day${days === 1 ? '' : 's'} ago`;
}
