/**
 * The review-queue notice: one row per person per organization that says what the
 * camera is waiting on.
 *
 * Pure + Supabase-free. `write.ts` (`refreshReviewQueueNotice`) reads the rows and
 * executes the plan; these functions only decide the words, the link, and which rows
 * to insert, re-issue, update in place or remove.
 *
 * The Desktop app shows an OS notification for every unread row id it has not seen
 * (`apps/desktop/src/notification-feed.ts`). A NEW ID is therefore the one thing that
 * makes a banner appear, and the rate limit here is about ids: inside the quiet
 * window the row keeps its id (the words change, no banner); after it, the next card
 * re-issues the row under a new id (one banner).
 */
import {
  cameraLabelOf,
  displayOf,
  type PendingInferenceReview,
} from '@/lib/inventory/pending-inference';

/** The camera review queue (`app/(app)/inventory/review`). */
export const REVIEW_QUEUE_HREF = '/inventory/review';

/** The queue opens the card whose id follows this anchor (`agent-detections-panel.tsx`). */
export const REVIEW_CARD_ANCHOR_PREFIX = 'camera-review-';

/**
 * At most one OS notification per organization in this long. the team's camera sent
 * about 30 readings in 10 minutes; a banner each would be noise, one every five
 * minutes still reaches the person sitting at the computer within the minute the
 * first card lands.
 */
export const REVIEW_ALERT_MIN_INTERVAL_MS = 5 * 60_000;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_LIMIT = 60;
const TITLE_LIMIT = 200;

function clip(value: string, limit: number): string {
  const text = value.trim().replace(/\s+/g, ' ');
  return text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;
}

function countTitle(count: number): string {
  return count === 1 ? 'Camera: 1 change to review' : `Camera: ${count} changes to review`;
}

/**
 * One card in plain words, from the same model the queue renders, so the notice and
 * the card can never disagree. The product name is the one the card itself shows.
 */
export function describeReviewCard(review: PendingInferenceReview): string {
  const room = review.roomName?.trim() ? clip(review.roomName, NAME_LIMIT) : null;
  if (!room) return countTitle(1);
  if (review.guidance?.blocksApproval) return `The camera in ${room} needs a quick check`;
  // A name a person taught can still suggest a room item for a reading the camera
  // said is not on the list (PM-514): the card offers that item, so it is not new.
  const suggested = review.deltas.some((delta) => delta.suggestedInventoryItemId !== null);
  if (review.catalogStatus === 'not_on_list' && !suggested) {
    return `New item on the shelf in ${room}`;
  }

  // A grab the camera could not identify is never given a name it did not read,
  // and a reading of several changes is not one sentence.
  const only = review.deltas.length === 1 ? review.deltas[0] : undefined;
  const label = review.unidentified ? null : (cameraLabelOf(review) ?? only?.label ?? null);
  const direction = review.reviewContext?.direction ?? (only ? displayOf(only).direction : null);
  if (label?.trim() && direction && review.deltas.length <= 1) {
    const where = direction === 'remove' ? `taken from ${room}` : `added to ${room}`;
    return clip(`Camera saw ${clip(label, NAME_LIMIT)} ${where}`, TITLE_LIMIT);
  }
  return `Something changed on the shelf in ${room}`;
}

export interface ReviewCardNotice {
  resultId: string;
  /** `describeReviewCard` of that card. */
  title: string;
}

/** The link to one card, or to the queue when the id is not a card id. */
export function reviewCardHref(resultId: string): string {
  return UUID.test(resultId)
    ? `${REVIEW_QUEUE_HREF}#${REVIEW_CARD_ANCHOR_PREFIX}${resultId.toLowerCase()}`
    : REVIEW_QUEUE_HREF;
}

/**
 * A link to one waiting card wherever it sits in the queue: the review page
 * opens the page that holds `reading` (PM-621's Count now links here). Notices
 * keep `reviewCardHref`, whose shape `isReviewQueueHref` and the Desktop check.
 */
export function reviewReadingHref(resultId: string): string {
  if (!UUID.test(resultId)) return REVIEW_QUEUE_HREF;
  const id = resultId.toLowerCase();
  return `${REVIEW_QUEUE_HREF}?reading=${id}#${REVIEW_CARD_ANCHOR_PREFIX}${id}`;
}

/** True for the queue or one card in it — the only links this notice writes. */
export function isReviewQueueHref(href: string): boolean {
  if (href === REVIEW_QUEUE_HREF) return true;
  const prefix = `${REVIEW_QUEUE_HREF}#${REVIEW_CARD_ANCHOR_PREFIX}`;
  return href.startsWith(prefix) && UUID.test(href.slice(prefix.length));
}

/**
 * The notice's words and link: one card is described and linked to directly; more
 * than one is counted and opens the queue, where the oldest waiting card is open.
 */
export function reviewQueueNoticeContent(input: { count: number; card: ReviewCardNotice | null }): {
  title: string;
  href: string;
} {
  if (input.count === 1 && input.card) {
    return { title: input.card.title, href: reviewCardHref(input.card.resultId) };
  }
  return { title: countTitle(input.count), href: REVIEW_QUEUE_HREF };
}

export interface ExistingReviewNotice {
  id: string;
  userId: string;
  createdAt: string;
}

/**
 * Who gets the notice: every member whose role can answer camera cards, staff
 * included. `decidingRoles` are the roles `role_capabilities` grants
 * `vision.accept` — the capability every review RPC checks — so whoever can answer a
 * card is told one is waiting. Outage alerts keep `loadOrgAlertAudience` (owners
 * and managers). Each id once, in the order given.
 */
export function reviewNoticeAudience(
  members: readonly { id: string; role: string }[],
  decidingRoles: readonly string[],
): string[] {
  const roles = new Set(decidingRoles);
  return [...new Set(members.filter((m) => roles.has(m.role)).map((m) => m.id))];
}

/**
 * Why the notice is being refreshed, which decides whether it may raise a banner:
 * - `new_card`: the camera filed a card. A first row, or a re-issue once the quiet
 *   window has passed, raises one; inside the window the row turns unread again.
 * - `decided`: someone answered a card. The count is corrected on the same row, read
 *   state kept, and nobody gets a first row: an answer is not news.
 * - `daily`: the daily cron. Like `decided`, plus a first row for audience members
 *   who have none, so an unchanged backlog never raises a new banner.
 */
export type ReviewNoticeMode = 'new_card' | 'decided' | 'daily';

export interface ReviewNoticePlan {
  /** People with no notice yet: a first row (and a first banner) each. */
  insert: string[];
  /** Quiet window over: the same row under a new id, unread, re-timed. */
  reissue: { id: string; userId: string }[];
  /** New words on the same row, no banner (unread again unless `keepReadState`). */
  update: string[];
  /** Duplicates, and rows of people no longer in the audience. */
  remove: string[];
  /** A re-issue only lands while the row is still at least this old. */
  cutoffIso: string;
  /** Update the words only: a row someone has read stays read. */
  keepReadState: boolean;
}

function timeOf(notice: ExistingReviewNotice): number {
  const time = Date.parse(notice.createdAt);
  return Number.isFinite(time) ? time : 0;
}

function newestFirst(a: ExistingReviewNotice, b: ExistingReviewNotice): number {
  return timeOf(b) - timeOf(a) || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
}

/**
 * Every row but the newest per person (newest by time, then by id). Two writers that
 * raced to insert both remove the same extras, so they converge on one row.
 */
export function extraReviewNoticeIds(rows: readonly ExistingReviewNotice[]): string[] {
  const kept = new Set<string>();
  const extras: string[] = [];
  for (const row of [...rows].sort(newestFirst)) {
    if (kept.has(row.userId)) extras.push(row.id);
    else kept.add(row.userId);
  }
  return extras;
}

/**
 * What to write for one refresh. The quiet window is the organization's: one fresh
 * row anywhere holds it for everyone, so a burst of cards produces one banner per
 * person, not one per card. Only a new card (`mode` `new_card`, the default) can
 * re-issue a row; see `ReviewNoticeMode`.
 */
export function planReviewNotice(input: {
  audience: readonly string[];
  existing: readonly ExistingReviewNotice[];
  now: number;
  minIntervalMs?: number;
  mode?: ReviewNoticeMode;
}): ReviewNoticePlan {
  const mode = input.mode ?? 'new_card';
  const quietMs = input.minIntervalMs ?? REVIEW_ALERT_MIN_INTERVAL_MS;
  const people = [...new Set(input.audience)];
  const audience = new Set(people);
  const remove = input.existing.filter((row) => !audience.has(row.userId)).map((row) => row.id);
  const mine = input.existing.filter((row) => audience.has(row.userId));
  remove.push(...extraReviewNoticeIds(mine));
  const removed = new Set(remove);
  const keptByUser = new Map(
    mine.filter((row) => !removed.has(row.id)).map((row) => [row.userId, row] as const),
  );
  const kept = people.flatMap((userId) => {
    const row = keptByUser.get(userId);
    return row ? [row] : [];
  });
  const missing = people.filter((userId) => !keptByUser.has(userId));
  const cutoffIso = new Date(input.now - quietMs).toISOString();
  if (mode !== 'new_card') {
    return {
      insert: mode === 'daily' ? missing : [],
      reissue: [],
      update: kept.map((row) => row.id),
      remove,
      cutoffIso,
      keepReadState: true,
    };
  }
  const lastIssued = Math.max(0, ...kept.map(timeOf));
  const quiet = input.now - lastIssued >= quietMs;
  return {
    insert: missing,
    reissue: quiet ? kept.map((row) => ({ id: row.id, userId: row.userId })) : [],
    update: quiet ? [] : kept.map((row) => row.id),
    remove,
    cutoffIso,
    keepReadState: false,
  };
}
