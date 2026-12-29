import { cameraDisplayName } from '@/lib/cameras/display-name';
/**
 * IO shell for the camera review queue.
 *
 * Reads the two camera paths the web "Needs review" screen already renders —
 * queued `inference_results` (the on-site helper) and `camera_events` (a
 * browser webcam capture). Nothing decides anything here: the predicates are
 * the SAME ones the web reads use, so no surface can show a record the web
 * would hide, or hide one the web counts.
 *
 * It lives under `lib/review/` rather than `lib/mobile/` because the queue is
 * not the handheld's: the same rows back the web screen, and Argus grounds a
 * dismissal on `loadPendingInferenceReview` here. The handheld-shaped output
 * still comes from the phone's own mapper (`lib/mobile/review.ts`) — that
 * module IS the `MobileReviewItem` contract, so it stays where it is.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type {
  MobileReviewItem,
  MobileReviewPage,
  MobileReviewSource,
} from '@procuremate/shared-types';
import {
  inferenceReviewSourceFilter,
  isReviewableInferenceContent,
  isTextContractResult,
} from '@/lib/agent/result-routing';
import { evidenceRetentionCutoffIso } from '@/lib/cameras/event-visibility';
import { getEnv } from '@/lib/env';
import {
  buildPendingInferenceReviews,
  roomCaptureEpoch,
  type InferenceResultRow,
  type PendingInferenceReview,
} from '@/lib/inventory/pending-inference';
import {
  getPendingInferenceReviewPageForOrg,
  PENDING_INFERENCE_PAGE_SIZE,
  readUndecidedInRooms,
} from '@/lib/inventory/reads';
import { logger } from '@/lib/logger';
import {
  buildMobileReviewPage,
  inferenceReviewToMobile,
  webcamEventToMobile,
  type InferenceReviewTargets,
  type WebcamReviewEvent,
} from '@/lib/mobile/review';
import { EVIDENCE_URL_TTL_SECONDS } from '@/lib/storage/signed-url';
import { withTransientRetry } from '@/lib/supabase/transient-retry';
import { readReviewHolds, type ReviewHoldsClient } from '@/lib/review/holds-load';
import { loadSinceReading, withSinceReading } from '@/lib/review/since-reading-load';

interface Sb {
  from: SupabaseClient['from'];
}

/** Inference evidence is minted per read, so this loader needs storage too. */
interface SbWithStorage extends Sb, ReviewHoldsClient {
  storage: Pick<SupabaseClient['storage'], 'from'>;
}

export class ReviewQueueUnavailableError extends Error {
  constructor() {
    super('The camera review queue could not be read.');
    this.name = 'ReviewQueueUnavailableError';
  }
}

/** The `inference_results` columns a review card is built from. */
const INFERENCE_SELECT =
  'id, camera_id, source_room_id, captured_at, created_at, thumbnail_url, thumbnail_path, pending_deltas, summary, monitoring_config_revision';

/**
 * The untyped Supabase client above hands rows back as `any`; these two keep
 * the shaping honest by re-entering the type system through `unknown`.
 */
function rows<T>(data: unknown): T[] {
  return Array.isArray(data) ? (data as T[]) : [];
}

function single<T>(data: unknown): T | null {
  return (data ?? null) as T | null;
}

interface InferenceReadRow {
  id: string;
  camera_id: string;
  source_room_id: string | null;
  captured_at: string;
  created_at: string;
  thumbnail_url: string | null;
  thumbnail_path: string | null;
  pending_deltas: unknown[] | null;
  summary: unknown;
  monitoring_config_revision?: string | null;
}

interface CameraEventDetection {
  inventory_item_id?: string | null;
  quantity?: number;
  confidence?: number;
}

interface CameraEventRow {
  id: string;
  camera_id: string;
  triggered_at: string;
  snapshot_url: string | null;
  detections: CameraEventDetection[] | null;
}

/** Either one page of the webcam queue, or one event by id (the deep link). */
type WebcamReadTarget = { page: number; pageSize: number } | { eventId: string };

/** Keep IN URLs below proxy limits and below the PostgREST row cap. */
const TARGET_LOOKUP_CHUNK = 100;

export async function loadInferenceReviewTargets(
  sb: Sb,
  organizationId: string,
  reviews: readonly PendingInferenceReview[],
): Promise<InferenceReviewTargets> {
  const ids = [
    ...new Set(
      reviews.flatMap((review) => [
        ...review.deltas.flatMap((delta) => {
          const id = delta.inventoryItemId ?? delta.suggestedInventoryItemId;
          return id ? [id] : [];
        }),
        ...(review.holds ?? []).map((hold) => hold.inventoryItemId),
      ]),
    ),
  ];
  const targets = new Map<
    string,
    { name: string; roomId: string | null; quantityOnHand: number }
  >();
  for (let offset = 0; offset < ids.length; offset += TARGET_LOOKUP_CHUNK) {
    const { data, error } = await sb
      .from('inventory_items')
      .select('id, display_name, room_id, quantity_on_hand')
      .eq('organization_id', organizationId)
      .is('removed_at', null)
      .in('id', ids.slice(offset, offset + TARGET_LOOKUP_CHUNK));
    if (error) throw new Error(error.message);
    for (const item of rows<{
      id: string;
      display_name: string;
      room_id: string | null;
      quantity_on_hand: number;
    }>(data)) {
      targets.set(item.id, {
        name: item.display_name,
        roomId: item.room_id,
        quantityOnHand: item.quantity_on_hand,
      });
    }
  }
  return targets;
}

/**
 * One page of the handheld review feed.
 *
 * Both streams page by the SAME page and size: the inference side through
 * `getPendingInferenceReviewPageForOrg` (the web queue's own read — it never
 * throws and marks a failed read), the webcam side through an offset
 * range on the same page number. Every page carries its slice of each, so no
 * webcam event is ever past a cap the phone cannot reach.
 */
export async function loadMobileReviewPage(
  sb: SbWithStorage,
  organizationId: string,
  page: number,
): Promise<MobileReviewPage> {
  const requestedPage = Number.isSafeInteger(page) && page > 0 ? page : 1;
  const [inference, webcam, webcamTotal] = await Promise.all([
    getPendingInferenceReviewPageForOrg(sb, organizationId, requestedPage),
    loadWebcamReviewEvents(sb, organizationId, {
      page: requestedPage,
      pageSize: PENDING_INFERENCE_PAGE_SIZE,
    }),
    countWebcamReviewEvents(sb, organizationId),
  ]);
  if (inference.readFailed) throw new ReviewQueueUnavailableError();
  // Only the phone shows what was recorded since a reading, so only its
  // loaders read it (never throws: a card whose read fails shows no list).
  const [inferenceTargets, sinceReading] = await Promise.all([
    loadInferenceReviewTargets(sb, organizationId, inference.reviews),
    loadSinceReading(sb, organizationId, inference.reviews),
  ]);
  return buildMobileReviewPage({
    inference: inference.reviews.map((review) => withSinceReading(review, sinceReading)),
    inferenceTargets,
    webcam: webcam.events,
    webcamTotal,
    page: inference.page,
    pageSize: inference.pageSize,
    total: inference.total,
    // A full page on EITHER stream means "ask again". The webcam side is
    // measured on the ROWS the query returned, not on the events that survived
    // resolution. The inference continuation uses its bounded raw-page signal,
    // not the aggregate count ceiling, so even a filtered empty page can advance.
    mayHaveMore:
      (inference.hasNextPage ?? inference.reviews.length >= inference.pageSize) ||
      webcam.rowCount >= PENDING_INFERENCE_PAGE_SIZE,
  });
}

/** One review record by source and id, or null when it is gone or no longer awaiting a decision. */
export async function loadMobileReviewItem(
  sb: SbWithStorage,
  organizationId: string,
  source: MobileReviewSource,
  id: string,
): Promise<MobileReviewItem | null> {
  if (source === 'camera_event') {
    const { events } = await loadWebcamReviewEvents(sb, organizationId, { eventId: id });
    const event = events[0];
    return event ? webcamEventToMobile(event) : null;
  }
  const review = await loadPendingInferenceReview(sb, organizationId, id);
  if (!review) return null;
  const [targets, sinceReading] = await Promise.all([
    loadInferenceReviewTargets(sb, organizationId, [review]),
    loadSinceReading(sb, organizationId, [review]),
  ]);
  return inferenceReviewToMobile(withSinceReading(review, sinceReading), targets);
}

/**
 * One queued inference record, read DIRECTLY rather than by filtering page 1 —
 * a record past the first page must still open from a deep link, a
 * notification, or an Argus dismissal. Every filter, the content predicate,
 * and the evidence signing mirror the page read, so the two can never disagree
 * about what is reviewable.
 *
 * The source prefilter is the shared `inferenceReviewSourceFilter` rather
 * than a local copy: this module kept its own string, and it had already
 * drifted — it still named `text-v1` alone after `semantic-v1` joined the
 * contract list, so a semantic-v1 question the queue page listed could not be
 * opened by id.
 *
 * `sameProductCheck` also reads every reading still waiting in the record's
 * room (`readUndecidedInRooms`, the queue's own filters), so the card's
 * `sameProductPending` is decided as the queue page decides it and the one-tap
 * add can stand. Without it the field stays null and holds the one tap back.
 *
 * `textContractOnly` is for a caller that shows no picture (the handheld's card
 * extras): a photo-backed reading then reads as nothing for it, before its
 * evidence is signed or anything more is read, because a card is never built
 * without its photo (PM-457) and signing one nobody will see is a storage call
 * for nothing. A text-contract reading has no photo and reads as usual.
 */
export async function loadPendingInferenceReview(
  sb: SbWithStorage,
  organizationId: string,
  id: string,
  options: { sameProductCheck?: boolean; textContractOnly?: boolean } = {},
): Promise<PendingInferenceReview | null> {
  // Wrapped like the page read: this select ships alongside the migrations that
  // reload PostgREST's schema cache, and a deep link opened inside that window
  // must not 500 (see `readPendingInferenceReviewPage`). The thunk rebuilds the
  // query because a Supabase builder executes once.
  const { data, error } = await withTransientRetry<InferenceReadRow | null>(() =>
    sb
      .from('inference_results')
      .select(INFERENCE_SELECT)
      .eq('organization_id', organizationId)
      .eq('id', id)
      .eq('status', 'needs_review')
      .or(inferenceReviewSourceFilter(evidenceRetentionCutoffIso()))
      .maybeSingle(),
  );
  if (error) throw new Error(error.message);
  const row = data;
  if (!row) return null;
  const thumbnailPath = isTextContractResult(row.summary) ? null : row.thumbnail_path;

  const pendingDeltas = Array.isArray(row.pending_deltas) ? row.pending_deltas : [];
  if (!isReviewableInferenceContent({ summary: row.summary, pendingDeltas })) return null;
  if (options.textContractOnly && !isTextContractResult(row.summary)) return null;

  const semantic =
    row.summary !== null &&
    typeof row.summary === 'object' &&
    !Array.isArray(row.summary) &&
    (row.summary as Record<string, unknown>).contract === 'semantic-v1';
  const [cameraResult, roomResult, signResult, undecided, holds] = await Promise.all([
    sb
      .from('cameras')
      .select(
        'id, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
      )
      .eq('organization_id', organizationId)
      .eq('id', row.camera_id)
      .maybeSingle(),
    row.source_room_id
      ? sb
          .from('rooms')
          // As the page read: the room's current starting count.
          .select('id, name, camera_stock_state(capture_epoch)')
          .eq('organization_id', organizationId)
          .eq('id', row.source_room_id)
          .maybeSingle()
      : Promise.resolve({ data: null, error: null }),
    thumbnailPath
      ? sb.storage
          .from(getEnv().SUPABASE_STORAGE_BUCKET)
          .createSignedUrls([thumbnailPath], EVIDENCE_URL_TTL_SECONDS)
      : Promise.resolve({ data: [], error: null }),
    // Never throws: an unread list is null, which holds the one tap back.
    options.sameProductCheck && row.source_room_id
      ? readUndecidedInRooms(sb, organizationId, [row.source_room_id])
      : Promise.resolve(null),
    semantic ? readReviewHolds(sb, organizationId, [row.id]) : Promise.resolve(null),
  ]);
  if (cameraResult.error) throw new Error(cameraResult.error.message);
  if (roomResult.error) throw new Error(roomResult.error.message);
  if (signResult.error) throw new Error(signResult.error.message);

  const signed = rows<{ signedUrl: string; error: unknown }>(signResult.data).find(
    (entry) => !entry.error && entry.signedUrl,
  );
  const camera = single<{
    id: string;
    rooms: { name: string; cameras: { id: string; created_at: string }[] } | null;
  }>(cameraResult.data);
  const room = single<{
    id: string;
    name: string;
    camera_stock_state?: unknown;
  }>(roomResult.data);
  const thumbnailUrl = signed?.signedUrl ?? null;
  // A row that HAS evidence whose object cannot be signed reads as gone — never
  // as a blank card (no photo, no review item, PM-457). Logged at ERROR with the
  // same message as the page read: a lost object is a fault to investigate, not
  // a soft condition, and one loss is recognisable from either surface.
  if (thumbnailPath && !thumbnailUrl) {
    logger.error('camera review items hidden: evidence image unavailable in storage', {
      subsystem: 'web:mobile',
      orgId: organizationId,
      resultId: row.id,
    });
    return null;
  }
  const resultRow: InferenceResultRow = {
    ...row,
    thumbnail_path: thumbnailPath,
    thumbnail_url: thumbnailUrl,
    camera_label: cameraDisplayName(camera?.rooms, camera?.id),
    room_id: room?.id ?? null,
    room_name: room?.name ?? null,
    room_capture_epoch: roomCaptureEpoch(room?.camera_stock_state),
  };
  return buildPendingInferenceReviews([resultRow], Date.now(), undecided, holds)[0] ?? null;
}

/**
 * The one webcam queue predicate, applied identically by the rows read and the
 * count read so the feed and its total can never describe different sets.
 * Same as `getPendingDetectionsForOrg`: needs_review, a stored snapshot, and
 * inside the evidence retention window — no photo, no review item (PM-457).
 */
function webcamQueueQuery(
  sb: Sb,
  organizationId: string,
  select: string,
  options?: { count: 'exact'; head: true },
) {
  return sb
    .from('camera_events')
    .select(select, options)
    .eq('organization_id', organizationId)
    .eq('status', 'needs_review')
    .not('snapshot_url', 'is', null)
    .gte('created_at', evidenceRetentionCutoffIso());
}

/**
 * How many webcam events are waiting, org-wide.
 *
 * Counted on EVERY page: a page carries only its slice, so a total derived
 * from the returned events would shrink under a reader who paged forward.
 * This counts the rows the queue predicate admits; whether each one still has
 * a decidable item is only knowable after resolution, so this can run a little
 * ahead of what the feed renders.
 */
async function countWebcamReviewEvents(sb: Sb, organizationId: string): Promise<number> {
  const { count, error } = await webcamQueueQuery(sb, organizationId, 'id', {
    count: 'exact',
    head: true,
  });
  if (error) throw new Error(error.message);
  return typeof count === 'number' ? count : 0;
}

/**
 * The webcam half of the queue, event-centric (the web's own read is
 * item-centric because it hangs detections off an item row; the handheld
 * reviews the whole capture at once, exactly as the web queue does).
 *
 * **More permissive than the web nowhere.** A detection is decidable only if it
 * names an item that still exists and is not soft-removed — the web can reach
 * such an item solely through the Inventory list, which filters `removed_at`,
 * so anything else would be a decision the phone could make and the web could
 * not — and only if it would move stock: a zero (or unreadable) quantity is
 * dropped the way `pending-inference.ts` drops one, since the decision schema
 * refuses it and a confirm that can only fail is no decision. An undecidable
 * detection is DROPPED, and an event left with none is dropped from the feed
 * entirely (so a single-record read of it returns null). Surviving detections
 * keep their original index: `changeIndex` is the position in the persisted
 * array, and a drop leaves a gap rather than renumbering.
 *
 * `snapshot_url` is already a URL, so nothing is signed here.
 */
async function loadWebcamReviewEvents(
  sb: Sb,
  organizationId: string,
  target: WebcamReadTarget,
): Promise<{ events: WebcamReviewEvent[]; rowCount: number }> {
  let query = webcamQueueQuery(
    sb,
    organizationId,
    'id, camera_id, triggered_at, snapshot_url, detections',
  )
    .order('triggered_at', { ascending: true })
    .order('id', { ascending: true });
  if ('eventId' in target) {
    query = query.eq('id', target.eventId).limit(1);
  } else {
    const from = (target.page - 1) * target.pageSize;
    query = query.range(from, from + target.pageSize - 1);
  }
  const { data, error } = await query;
  if (error) throw new Error(error.message);

  const eventRows = rows<CameraEventRow>(data);
  if (eventRows.length === 0) return { events: [], rowCount: 0 };

  const cameraIds = [...new Set(eventRows.map((row) => row.camera_id))];
  const itemIds = [
    ...new Set(
      eventRows.flatMap((row) =>
        (row.detections ?? []).flatMap((detection) =>
          typeof detection.inventory_item_id === 'string' ? [detection.inventory_item_id] : [],
        ),
      ),
    ),
  ];
  const [cameraResult, itemResult] = await Promise.all([
    sb
      .from('cameras')
      .select(
        'id, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
      )
      .eq('organization_id', organizationId)
      .in('id', cameraIds),
    itemIds.length > 0
      ? sb
          .from('inventory_items')
          .select('id, display_name, room_id')
          .eq('organization_id', organizationId)
          .is('removed_at', null)
          .in('id', itemIds)
      : Promise.resolve({ data: [], error: null }),
  ]);
  if (cameraResult.error) throw new Error(cameraResult.error.message);
  if (itemResult.error) throw new Error(itemResult.error.message);

  const cameras = new Map(
    rows<{ id: string; rooms: Parameters<typeof cameraDisplayName>[0] }>(cameraResult.data).map(
      (camera) => [camera.id, cameraDisplayName(camera.rooms, camera.id)] as const,
    ),
  );
  const items = new Map(
    rows<{ id: string; display_name: string; room_id: string | null }>(itemResult.data).map(
      (item) => [item.id, item] as const,
    ),
  );

  // A webcam event has no room column of its own: its room is the room of the
  // stock it touched, so the first resolved item names it.
  const roomIds = [
    ...new Set(
      [...items.values()].flatMap((item) =>
        typeof item.room_id === 'string' ? [item.room_id] : [],
      ),
    ),
  ];
  const rooms = new Map<string, string>();
  if (roomIds.length > 0) {
    const { data: roomRows, error: roomError } = await sb
      .from('rooms')
      .select('id, name')
      .eq('organization_id', organizationId)
      .in('id', roomIds);
    if (roomError) throw new Error(roomError.message);
    for (const room of rows<{ id: string; name: string }>(roomRows)) {
      rooms.set(room.id, room.name);
    }
  }

  const events = eventRows.flatMap((row) => {
    // The query excludes null snapshots; the guard narrows the type and keeps
    // the invariant if a caller's mock (or a future query edit) forgets it.
    const snapshotUrl = row.snapshot_url;
    if (!snapshotUrl) return [];
    const detections = (row.detections ?? []).flatMap((detection, index) => {
      const itemId =
        typeof detection.inventory_item_id === 'string' ? detection.inventory_item_id : null;
      const item = itemId ? items.get(itemId) : undefined;
      // Unnamed, deleted, or foreign-org item → not a decision anyone can make.
      if (!itemId || !item) return [];
      const quantity = detection.quantity;
      // Zero or unreadable → cannot move stock; the approve schema refuses it.
      if (typeof quantity !== 'number' || !Number.isFinite(quantity) || quantity === 0) return [];
      return [
        {
          index,
          inventoryItemId: itemId,
          itemName: item.display_name,
          quantity,
          confidence: detection.confidence ?? 0,
          roomId: item.room_id,
        },
      ];
    });
    if (detections.length === 0) return [];
    const roomId = detections.find((detection) => detection.roomId !== null)?.roomId ?? null;
    return [
      {
        id: row.id,
        cameraId: row.camera_id,
        cameraLabel: cameras.get(row.camera_id) ?? null,
        roomId,
        roomName: roomId ? (rooms.get(roomId) ?? null) : null,
        triggeredAt: row.triggered_at,
        snapshotUrl,
        detections: detections.map(({ roomId: _roomId, ...detection }) => detection),
      },
    ];
  });
  return { events, rowCount: eventRows.length };
}
