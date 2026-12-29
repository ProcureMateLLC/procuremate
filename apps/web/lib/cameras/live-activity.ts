import { z } from 'zod';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import {
  buildPendingInferenceReviews,
  type InferenceResultRow,
} from '@/lib/inventory/pending-inference';

export const LIVE_ACTIVITY_CAMERA_LIMIT = 32;
export const LIVE_ACTIVITY_EVENT_LIMIT = 12;
export const LIVE_ACTIVITY_MAX_AGE_MS = 120_000;
export const LIVE_ACTIVITY_STALE_MS = 15_000;
export const LIVE_ACTIVITY_DISPLAY_MS = 10_000;
/**
 * How often an open page reads the feed, per request batch: quickly while its window has
 * focus and a camera is watching, so a take shows within seconds of the reading landing,
 * and at the old pace otherwise. Focus, not visibility, picks the pace: Desktop turns off
 * background throttling, so its page never reads as hidden. Desktop 1.1.68 and later say
 * when the window is minimized or in the tray, and the feed stops reading until it is
 * back (`useDesktopWindowShown`); an older Desktop keeps reading at the old pace there.
 * Per batch keeps a site past `LIVE_ACTIVITY_CAMERA_LIMIT`
 * cameras well inside the per-person `standard` limit (60 requests a minute).
 */
export const LIVE_ACTIVITY_WATCHING_POLL_MS = 3_000;
export const LIVE_ACTIVITY_IDLE_POLL_MS = 5_000;

export interface LiveActivityResult extends InferenceResultRow {
  status: string;
  created_at: string;
}

export interface LiveActivityChange {
  id: string;
  inference_result_id: string | null;
  inventory_item_id: string;
  quantity_delta: number;
  created_at: string;
  undo_of_change_id: string | null;
}

const eventSchema = z
  .object({
    id: z.string().min(1).max(200),
    resultId: z.string().min(1).max(100),
    capturedAt: z.string().datetime({ offset: true }),
    at: z.string().datetime({ offset: true }),
    productName: z.string().max(120).nullable(),
    quantity: z
      .number()
      .finite()
      .min(-MAX_INFERENCE_DELTA_QUANTITY)
      .max(MAX_INFERENCE_DELTA_QUANTITY)
      .nullable(),
    state: z.enum(['pending', 'confirmed', 'undone']),
  })
  .strict();

export const cameraLiveActivitySchema = z
  .object({
    organizationId: z.string().uuid(),
    observedAt: z.string().datetime({ offset: true }),
    cameras: z
      .array(
        z
          .object({
            cameraId: z.string().uuid(),
            state: z.enum(['watching', 'paused', 'not_processing']),
            events: z.array(eventSchema).max(LIVE_ACTIVITY_EVENT_LIMIT),
          })
          .strict(),
      )
      .max(LIVE_ACTIVITY_CAMERA_LIMIT),
  })
  .strict();

export type LiveActivityEvent = z.infer<typeof eventSchema>;
export type CameraLiveActivity = z.infer<typeof cameraLiveActivitySchema>;

function recent(value: string, now: number): boolean {
  const age = now - Date.parse(value);
  return Number.isFinite(age) && age >= -1_000 && age < LIVE_ACTIVITY_MAX_AGE_MS;
}

function name(value: string | undefined): string | null {
  const trimmed = (value ?? '').trim().slice(0, 120);
  return trimmed.length > 0 ? trimmed : null;
}

function quantity(value: number): boolean {
  return Number.isFinite(value) && value !== 0 && Math.abs(value) <= MAX_INFERENCE_DELTA_QUANTITY;
}

export function buildLiveActivityEvents(
  results: readonly LiveActivityResult[],
  changes: readonly LiveActivityChange[],
  undos: readonly Pick<LiveActivityChange, 'undo_of_change_id' | 'created_at'>[],
  itemNames: ReadonlyMap<string, string>,
  now: number,
): LiveActivityEvent[] {
  const events: LiveActivityEvent[] = [];
  const undone = new Map(undos.map((undo) => [undo.undo_of_change_id, undo.created_at]));
  for (const result of results) {
    // Delivery of an old queued clip must not look like movement in the current picture.
    if (!recent(result.captured_at, now)) continue;
    if (result.status === 'needs_review' && recent(result.created_at, now)) {
      const review = buildPendingInferenceReviews([result], now)[0];
      for (const delta of review?.deltas ?? []) {
        if (!quantity(delta.signedQuantity)) continue;
        events.push({
          id: `${result.id}:pending:${delta.sourceIndex}`,
          resultId: result.id,
          capturedAt: result.captured_at,
          at: result.created_at,
          productName: name(delta.label === 'Unidentified item' ? undefined : delta.label),
          quantity: review?.countUnchecked ? null : delta.signedQuantity,
          state: 'pending',
        });
      }
      if (review?.activityNote && review.deltas.length === 0) {
        events.push({
          id: `${result.id}:pending:unknown`,
          resultId: result.id,
          capturedAt: result.captured_at,
          at: result.created_at,
          productName: null,
          quantity: null,
          state: 'pending',
        });
      }
    }
    // A result can be partially applied while its other deltas await review.
    // Conversely, 'approved' includes empty/no-change results: only the ledger confirms stock.
    for (const change of changes) {
      if (
        change.inference_result_id !== result.id ||
        change.undo_of_change_id ||
        !quantity(change.quantity_delta)
      )
        continue;
      const undoAt = undone.get(change.id);
      const at = undoAt ?? change.created_at;
      if (!recent(at, now)) continue;
      events.push({
        id: `${change.id}:${undoAt ? 'undone' : 'confirmed'}`,
        resultId: result.id,
        capturedAt: result.captured_at,
        at,
        productName: name(itemNames.get(change.inventory_item_id)),
        quantity: undoAt ? null : change.quantity_delta,
        state: undoAt ? 'undone' : 'confirmed',
      });
    }
  }
  return events
    .sort((a, b) => Date.parse(a.at) - Date.parse(b.at) || a.id.localeCompare(b.id))
    .slice(-LIVE_ACTIVITY_EVENT_LIMIT);
}

/** The events a camera's pill shows (one reading's), until when, and every one shown. */
export interface LiveActivityDisplay {
  scope: string;
  seen: string[];
  ids: string[];
  until: number;
}

/**
 * The pill is a live glance, so it shows the newest reading the moment it arrives, for
 * `LIVE_ACTIVITY_DISPLAY_MS`: every product that reading named, in the same state,
 * together. Older events it has not shown are passed over, never queued: playing them
 * oldest first, 10 s each, held a fresh take behind every movement of the last two
 * minutes. Pending readings still wait in Review; applied ones are in the item's history.
 * Only a newer reading, or a newer state of the same one, replaces what is on screen.
 * `events` come oldest first, as `buildLiveActivityEvents` returns them.
 */
export function nextLiveActivityDisplay(
  previous: LiveActivityDisplay,
  scope: string,
  events: readonly LiveActivityEvent[],
  now: number,
): LiveActivityDisplay {
  const state: LiveActivityDisplay =
    previous.scope === scope ? previous : { scope, seen: [], ids: [], until: 0 };
  const unseen = events.filter((event) => !state.seen.includes(event.id));
  const newest = unseen.at(-1);
  if (newest) {
    return {
      scope,
      seen: [...state.seen, ...unseen.map((event) => event.id)].slice(-128),
      ids: unseen
        .filter((event) => event.resultId === newest.resultId && event.state === newest.state)
        .map((event) => event.id),
      until: now + LIVE_ACTIVITY_DISPLAY_MS,
    };
  }
  if (state.until > now && events.some((event) => state.ids.includes(event.id))) return state;
  return state.ids.length === 0 ? state : { ...state, ids: [], until: 0 };
}

/** How long to wait before reading the feed again; see `LIVE_ACTIVITY_WATCHING_POLL_MS`. */
export function liveActivityPollMs(
  data: CameraLiveActivity | undefined,
  batches: number,
  focused: boolean,
): number {
  const watching = data?.cameras.some((camera) => camera.state === 'watching') ?? false;
  return (
    (focused && watching ? LIVE_ACTIVITY_WATCHING_POLL_MS : LIVE_ACTIVITY_IDLE_POLL_MS) *
    Math.max(1, batches)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * What the bell's camera review notice (`needs_review`) currently says, across every
 * cached bell list. A new id or new words mean a reading arrived or was decided, so the
 * feed is read again at once. Other rows, and anything that is not a bell row, are
 * ignored.
 */
export function reviewNoticeSignature(feeds: readonly unknown[]): string {
  const notices: string[] = [];
  for (const feed of feeds) {
    if (!Array.isArray(feed)) continue;
    for (const item of feed as unknown[]) {
      if (!isRecord(item) || item.kind !== 'needs_review' || typeof item.id !== 'string') continue;
      notices.push(
        JSON.stringify([
          item.id,
          typeof item.title === 'string' ? item.title : '',
          typeof item.context === 'string' ? item.context : '',
        ]),
      );
    }
  }
  return notices.sort().join('|');
}
