import { cameraDisplayName } from '@/lib/cameras/display-name';
// Inventory READS — never serve from cache (hard limit #9 in the Build Spec).
import type { SupabaseClient } from '@supabase/supabase-js';
import { withTransientRetry } from '@/lib/supabase/transient-retry';
import { getEnv } from '@/lib/env';
import { evidenceRetentionCutoffIso } from '@/lib/cameras/event-visibility';
import { EVIDENCE_URL_TTL_SECONDS } from '@/lib/storage/signed-url';
import { logger } from '@/lib/logger';
import {
  buildPendingInferenceReviews,
  roomCaptureEpoch,
  type CardItem,
  type InferenceResultRow,
  type PendingInferenceReview,
  type UndecidedReading,
  GATE_PENDING_WINDOW_MS,
} from '@/lib/inventory/pending-inference';
import { effectiveUnit } from '@/lib/inventory/camera-unit-key';
import {
  inferenceReviewSourceFilter,
  PENDING_INFERENCE_READ_LIMIT,
  isReviewableInferenceContent,
  isTextContractResult,
  isUnidentifiedObservation,
} from '@/lib/agent/result-routing';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import { loadActorNames } from '@/lib/inventory/actor-names';
import { isUndoableChange } from '@/lib/inventory/build-timeline';
import { changeSourceText } from '@/lib/inventory/timeline';
import { automaticChangeOf, isAutomaticCameraChange } from '@/lib/cameras/autonomous-mode';
import { loadAutomaticCameraNames } from '@/lib/cameras/automatic-change-load';
import { readReviewHolds, type ReviewHoldsClient } from '@/lib/review/holds-load';

interface Sb {
  from: SupabaseClient['from'];
}

/** The inference review read also mints evidence URLs, so it needs storage. */
interface SbWithStorage extends Sb, ReviewHoldsClient {
  storage: Pick<SupabaseClient['storage'], 'from'>;
}

interface PendingDetection {
  cameraEventId: string;
  inventoryItemId: string;
  quantity: number;
  confidence: number;
  triggeredAt: string;
  /** Stored capture-time signed URL. Never null: no photo, no review item (PM-457). */
  snapshotUrl: string;
  detectionIndex: number;
}

export type PendingDetectionsMap = Record<string, PendingDetection[]>;

export async function listInventory(
  sb: Sb,
  organizationId: string,
  filters?: { zoneId?: string; locationId?: string; category?: string; search?: string },
) {
  // location:rooms is an embed, so this read is fragile during a PostgREST
  // schema-cache reload (post-deploy). Build the query INSIDE the retry thunk —
  // a Supabase builder executes once, so a retry must reconstruct it.
  const { data, error } = await withTransientRetry(() => {
    let q = sb
      .from('inventory_items')
      .select(
        'id, display_name, category, zone_id, room_id, location:rooms(id, name), quantity_on_hand, reorder_point, unit, primary_vendor, brand, source_breakdown, last_updated_at, urgency_frozen, conflict_open_id, removed_at, canonical_item_id',
      )
      .eq('organization_id', organizationId)
      .is('removed_at', null)
      .order('display_name');
    if (filters?.zoneId) q = q.eq('zone_id', filters.zoneId);
    if (filters?.locationId) q = q.eq('room_id', filters.locationId);
    if (filters?.category) q = q.eq('category', filters.category);
    if (filters?.search) q = q.ilike('display_name', `%${filters.search}%`);
    return q;
  });
  if (error) throw new Error(error.message);
  return data ?? [];
}

/** A live stock row with what a picker or a short list needs to name it. */
export interface LiveInventoryRow {
  id: string;
  display_name: string | null;
  category: string | null;
  room_id: string | null;
  /** The room's own counting unit; blank or null means the shared product's. */
  unit: string | null;
  quantity_on_hand: number;
  created_at: string;
  /** The shared product (a to-one embed; the untyped client types it as a list). */
  canonical: { unit_of_measure: string | null } | { unit_of_measure: string | null }[] | null;
}

/**
 * A live row as a camera review card knows it (`CardItem`): its name, the unit
 * its count is in as the camera gate reads it, when it was created and how many
 * are on hand. The web review page and the phone's card extras both read items
 * through this, so the two can never disagree about an item's unit.
 */
export function reviewCardItemOf(row: LiveInventoryRow): CardItem {
  const canonical = Array.isArray(row.canonical) ? row.canonical[0] : row.canonical;
  return {
    id: row.id,
    name: row.display_name ?? '—',
    unit: effectiveUnit(row.unit, canonical?.unit_of_measure),
    createdAt: row.created_at,
    quantityOnHand: row.quantity_on_hand,
  };
}

/** Ids per request, so a long `in` list stays well inside a URL. */
const LIVE_ROW_ID_CHUNK = 100;

/**
 * Every live stock row in the given rooms, or with the given ids. Unlike
 * `listInventory`, this one never stops at PostgREST's 1000-row response cap:
 * the camera review page built its answers from that org-wide alphabetical
 * read, so in a large org a room's items past the cutoff could not be picked
 * and the camera's own suggestion silently became a manual question.
 */
export async function listLiveInventoryRows(
  sb: Sb,
  organizationId: string,
  scope: { roomIds: readonly string[] } | { ids: readonly string[] },
): Promise<LiveInventoryRow[]> {
  const [column, values] =
    'roomIds' in scope ? (['room_id', scope.roomIds] as const) : (['id', scope.ids] as const);
  // An empty `in` would drop the filter rather than match nothing.
  const unique = [...new Set(values)];
  const rows: LiveInventoryRow[] = [];
  for (let start = 0; start < unique.length; start += LIVE_ROW_ID_CHUNK) {
    const chunk = unique.slice(start, start + LIVE_ROW_ID_CHUNK);
    rows.push(
      ...(await readAllPages<LiveInventoryRow>('Live inventory', (cursor) => {
        let query = sb
          .from('inventory_items')
          .select(
            'id, display_name, category, room_id, unit, quantity_on_hand, created_at, canonical:canonical_items!inventory_items_canonical_item_id_fkey(unit_of_measure)',
          )
          .eq('organization_id', organizationId)
          .in(column, chunk)
          .is('removed_at', null)
          .order('id', { ascending: true })
          .limit(KEYSET_PAGE_SIZE);
        if (cursor) query = query.gt('id', cursor);
        return query;
      })),
    );
  }
  return rows;
}

/**
 * Every category the org's live items use, once each whatever its casing,
 * sorted — what an add-item picker offers so a category coined in one room is
 * not retyped in another.
 */
export async function listInventoryCategories(sb: Sb, organizationId: string): Promise<string[]> {
  const rows = await readAllPages<{ id: string; category: string | null }>(
    'Inventory category',
    (cursor) => {
      let query = sb
        .from('inventory_items')
        .select('id, category')
        .eq('organization_id', organizationId)
        .is('removed_at', null)
        .not('category', 'is', null)
        .order('id', { ascending: true })
        .limit(KEYSET_PAGE_SIZE);
      if (cursor) query = query.gt('id', cursor);
      return query;
    },
  );
  const byKey = new Map<string, string>();
  for (const { category } of rows) {
    const name = category?.trim();
    if (name && !byKey.has(name.toLowerCase())) byKey.set(name.toLowerCase(), name);
  }
  return [...byKey.values()].sort((a, b) => a.localeCompare(b));
}

export async function getInventoryItem(sb: Sb, organizationId: string, itemId: string) {
  // Vendor lives on the row as the plain-text `primary_vendor` column — there is
  // no inventory_items→vendors FK, so a `vendors(name)` embed makes PostgREST
  // throw "Could not find a relationship … in the schema cache" on every call
  // (PM-280). Select the row as-is; `primary_vendor` is already covered by `*`.
  // maybeSingle (not single): a just-deleted / merged / transferred-away item is
  // filtered out by `removed_at`, so the row count is 0. single() throws PGRST116
  // there — surfacing as a generic 500 — whereas maybeSingle returns null so the
  // route can answer a clean 404. (No embed here, so no schema-cache retry.)
  const { data, error } = await sb
    .from('inventory_items')
    .select('*')
    .eq('organization_id', organizationId)
    .eq('id', itemId)
    .is('removed_at', null)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

interface CameraEventDetection {
  inventory_item_id?: string | null;
  quantity?: number;
  confidence?: number;
}

interface CameraEventRow {
  id: string;
  triggered_at: string;
  snapshot_url: string | null;
  detections: CameraEventDetection[] | null;
}

export async function getPendingDetectionsForOrg(
  sb: Sb,
  organizationId: string,
  cameraId?: string,
): Promise<PendingDetectionsMap> {
  // No photo, no review item (PM-457): an event stored without its snapshot, or
  // one old enough that the retention cron has deleted the image, must never be
  // offered as a decision — the reviewer would be approving a change they
  // cannot see.
  let query = sb
    .from('camera_events')
    .select('id, triggered_at, snapshot_url, detections')
    .eq('organization_id', organizationId)
    .eq('status', 'needs_review')
    .not('snapshot_url', 'is', null)
    .gte('created_at', evidenceRetentionCutoffIso());
  if (cameraId) query = query.eq('camera_id', cameraId);
  const { data, error } = await query.order('triggered_at', { ascending: true });
  if (error) throw new Error(error.message);

  const map: PendingDetectionsMap = {};
  for (const event of (data ?? []) as CameraEventRow[]) {
    // The query excludes null snapshots; the guard narrows the type and keeps
    // the invariant if a caller's mock (or a future query edit) forgets it.
    const snapshotUrl = event.snapshot_url;
    if (!snapshotUrl) continue;
    const detections = event.detections ?? [];
    detections.forEach((d, index) => {
      const itemId = d.inventory_item_id;
      if (!itemId) return;
      const list = map[itemId] ?? [];
      list.push({
        cameraEventId: event.id,
        inventoryItemId: itemId,
        quantity: d.quantity ?? 0,
        confidence: d.confidence ?? 0,
        triggeredAt: event.triggered_at,
        snapshotUrl,
        detectionIndex: index,
      });
      map[itemId] = list;
    });
  }
  // Match the review page's oldest-first promise, including stable ordering for
  // multiple photos or detections captured at the same time.
  for (const itemId of Object.keys(map)) {
    map[itemId]?.sort(
      (a, b) =>
        a.triggeredAt.localeCompare(b.triggeredAt) ||
        a.cameraEventId.localeCompare(b.cameraEventId) ||
        a.detectionIndex - b.detectionIndex,
    );
  }
  return map;
}

/**
 * Agent-produced detections awaiting a human decision.
 *
 * The IO half of `pending-inference.ts`. This is the read that was missing:
 * `apply_inference_result` parks un-corroborated deltas in
 * `inference_results.pending_deltas` with `status = 'needs_review'`, and until
 * now nothing in the app ever selected them — so they accumulated forever.
 * RLS already scopes `inference_results` to the caller's org (migration 0088),
 * but we filter explicitly too so a service-role caller cannot leak across orgs.
 */
export interface PendingInferenceReviewPage {
  reviews: PendingInferenceReview[];
  page: number;
  pageSize: number;
  total: number;
  /**
   * How many of `total` came with a photo: every row outside the PM-449 text
   * contract, counted over the same filtered backlog as `total` rather than
   * this page. Helper 0.2.0 stopped writing photo rows, so a page of `reviews`
   * holds some, all or none of them depending on where it falls, and a count
   * taken off it misreads exactly the mixed backlog Dismiss-all has to warn
   * about. A floor under the same read cap as `total` (`mayHaveMore`).
   */
  photoTotal: number;
  /**
   * Every camera with decisions still waiting, with its share of `total`.
   * Computed from the same filtered backlog the pager slices — but that read
   * is capped at PENDING_INFERENCE_READ_LIMIT rows, so past the cap these
   * counts (and `total`) are floors, not exact numbers, and a camera can be
   * missing entirely. `mayHaveMore` says when that is the case; the Dismiss-all
   * sweep itself is uncapped, so its reported count can exceed `total`.
   * Scoped reads (cameraId passed) return just that camera's entry.
   */
  cameras: PendingReviewCameraCount[];
  /**
   * True when the backlog read hit PENDING_INFERENCE_READ_LIMIT — `total` and
   * the per-camera counts are then lower bounds ("1000+"), not exact.
   */
  mayHaveMore: boolean;
  /** Whether another bounded page can be read, independent of the count ceiling. */
  hasNextPage?: boolean;
  /** The empty fallback came from a failed read, rather than a clear queue. */
  readFailed?: boolean;
}

export interface PendingReviewCameraCount {
  id: string;
  label: string | null;
  total: number;
  /** How many of `total` the camera could not identify (`isUnidentifiedObservation`). */
  unidentified: number;
}

export const PENDING_INFERENCE_PAGE_SIZE = 10;

interface PendingInferenceReadRow {
  id: string;
  camera_id: string;
  source_room_id: string | null;
  captured_at: string;
  created_at: string;
  thumbnail_url: string | null;
  thumbnail_path: string | null;
  pending_deltas: unknown[] | null;
  summary: unknown;
  agent_ref: string | null;
  agent_request_id: string | null;
  local_evidence_pairs: number | null;
  monitoring_config_revision: string | null;
}

/**
 * The camera review queue for /inventory's "Needs review" tab.
 *
 * **Never throws.** This read sits inside the page-level `Promise.all` in
 * `app/(app)/inventory/page.tsx`, so a rejection here took down the ENTIRE
 * inventory page — the list, the stats, every tab — for every user in the org.
 * That is exactly what happened in PM-389: code shipped ahead of its migration,
 * PostgREST rejected the select for 78 minutes, and a degraded review panel
 * became a total outage on the app's most-used screen.
 *
 * One optional panel must not be able to do that, so a failure degrades to an
 * empty page marked `readFailed` and is logged at ERROR (which mirrors to Sentry,
 * so the fault is still investigated — it no longer takes the page with it).
 * Queue-only surfaces use the marker to show a load failure. The inventory page
 * keeps its empty-panel fallback so the rest of the page remains available.
 */
export async function getPendingInferenceReviewPageForOrg(
  sb: SbWithStorage,
  organizationId: string,
  requestedPage: number,
  cameraId?: string,
): Promise<PendingInferenceReviewPage> {
  const page = Number.isSafeInteger(requestedPage) && requestedPage > 0 ? requestedPage : 1;
  try {
    return await readPendingInferenceReviewPage(sb, organizationId, page, cameraId);
  } catch (e) {
    logger.error('pending inference review read failed; degrading to an empty queue', {
      subsystem: 'web:inventory',
      orgId: organizationId,
      page,
      cameraId,
      error: e instanceof Error ? e.message : String(e),
    });
    return {
      reviews: [],
      page,
      pageSize: PENDING_INFERENCE_PAGE_SIZE,
      total: 0,
      photoTotal: 0,
      cameras: [],
      mayHaveMore: false,
      readFailed: true,
    };
  }
}

/**
 * Every reading still waiting for a decision in `roomIds`, from any camera, under
 * the queue's own filters: what `sameProductPending` is decided over when the
 * queue's backlog does not hold it. Null when the list may be incomplete (the read
 * filled its cap) or could not be read. Never throws: a fault here costs the
 * one-tap add, never the queue.
 */
async function readWaitingInRooms(
  sb: Sb,
  organizationId: string,
  roomIds: string[],
  status: 'pending' | 'needs_review',
): Promise<UndecidedReading[] | null> {
  if (roomIds.length === 0) return [];
  try {
    const { data, error } = await withTransientRetry<UndecidedReading[]>(() => {
      let query = sb
        .from('inference_results')
        .select('id, source_room_id, summary, pending_deltas, status, captured_at, created_at')
        .eq('organization_id', organizationId)
        .eq('status', status)
        .or(inferenceReviewSourceFilter(evidenceRetentionCutoffIso()))
        .in('source_room_id', roomIds);
      if (status === 'pending')
        query = query.gte(
          'created_at',
          new Date(Date.now() - GATE_PENDING_WINDOW_MS).toISOString(),
        );
      return query.limit(PENDING_INFERENCE_READ_LIMIT);
    });
    if (error) throw new Error(error.message);
    if (data.length >= PENDING_INFERENCE_READ_LIMIT) return null;
    return data.filter((row) =>
      isReviewableInferenceContent({
        summary: row.summary,
        pendingDeltas: Array.isArray(row.pending_deltas) ? row.pending_deltas : [],
      }),
    );
  } catch (e) {
    logger.warn('waiting readings of the review rooms unread; one-tap add held back', {
      subsystem: 'web:inventory',
      orgId: organizationId,
      rooms: roomIds.length,
      status,
      error: e instanceof Error ? e.message : String(e),
    });
    return null;
  }
}

/** Gate-pending readings from the last hour; null when a bounded read is incomplete. */
export function readPendingInRooms(
  sb: Sb,
  organizationId: string,
  roomIds: string[],
): Promise<UndecidedReading[] | null> {
  return readWaitingInRooms(sb, organizationId, roomIds, 'pending');
}

export async function readUndecidedInRooms(
  sb: Sb,
  organizationId: string,
  roomIds: string[],
): Promise<UndecidedReading[] | null> {
  const [waiting, pending] = await Promise.all([
    readWaitingInRooms(sb, organizationId, roomIds, 'needs_review'),
    readPendingInRooms(sb, organizationId, roomIds),
  ]);
  return waiting === null || pending === null ? null : [...waiting, ...pending];
}

/** The actual read. Throws on failure; the exported wrapper above absorbs it. */
/** The review queue's read, in its order: what every page and `reviewPageOf` page over. */
function pendingInferenceReviewQuery(sb: Sb, organizationId: string, cameraId?: string) {
  let query = sb
    .from('inference_results')
    .select(
      'id, camera_id, source_room_id, captured_at, created_at, thumbnail_url, thumbnail_path, pending_deltas, summary, agent_ref, agent_request_id, local_evidence_pairs, monitoring_config_revision',
    )
    .eq('organization_id', organizationId)
    .eq('status', 'needs_review')
    // Photo-backed imagery-era rows, OR text-contract rows (PM-449) whose
    // question needs no photo — mirrored by every surface that counts this
    // queue (camera hub, mobile today, push, digest).
    .or(inferenceReviewSourceFilter(evidenceRetentionCutoffIso()));
  if (cameraId) query = query.eq('camera_id', cameraId);
  // Oldest first, the order the database lets one item's readings be answered
  // (`buildPendingInferenceReviews`).
  return query.order('captured_at', { ascending: true }).order('id', { ascending: true });
}

/**
 * The queue page that shows one waiting reading, so a link to a card opens the
 * page it is on rather than page 1 (PM-621's Count now links here). Pages over
 * the same bounded, filtered backlog as `getPendingInferenceReviewPageForOrg`.
 * `not_waiting` only when the whole backlog was read and the reading is not
 * in it; `unknown` when the read failed or hit its cap before finding it, so
 * the reading may still be waiting further back. Either way the caller opens
 * no other card in its place.
 */
export type PendingInferenceReviewPageOf = { page: number } | 'not_waiting' | 'unknown';

export async function getPendingInferenceReviewPageOf(
  sb: Sb,
  organizationId: string,
  resultId: string,
  cameraId?: string,
): Promise<PendingInferenceReviewPageOf> {
  try {
    const { data, error } = await withTransientRetry<PendingInferenceReadRow[]>(() =>
      pendingInferenceReviewQuery(sb, organizationId, cameraId).limit(PENDING_INFERENCE_READ_LIMIT),
    );
    if (error) throw new Error(error.message);
    const rows = data ?? [];
    const index = rows
      .filter((row) =>
        isReviewableInferenceContent({
          summary: row.summary,
          pendingDeltas: Array.isArray(row.pending_deltas) ? row.pending_deltas : [],
        }),
      )
      .findIndex((row) => row.id.toLowerCase() === resultId.toLowerCase());
    if (index >= 0) return { page: Math.floor(index / PENDING_INFERENCE_PAGE_SIZE) + 1 };
    return rows.length >= PENDING_INFERENCE_READ_LIMIT ? 'unknown' : 'not_waiting';
  } catch (e) {
    logger.warn('review page of a reading unread; opening no card in its place', {
      subsystem: 'web:inventory',
      orgId: organizationId,
      error: e instanceof Error ? e.message : String(e),
    });
    return 'unknown';
  }
}

async function readPendingInferenceReviewPage(
  sb: SbWithStorage,
  organizationId: string,
  page: number,
  cameraId?: string,
): Promise<PendingInferenceReviewPage> {
  const from = (page - 1) * PENDING_INFERENCE_PAGE_SIZE;
  // Wrapped in the schema-cache retry like the other reads in this file: this is
  // the first code to select `pending_deltas`, and it ships alongside a migration
  // whose `notify pgrst, 'reload schema'` guarantees a PostgREST reload window on
  // the very deploy that introduces it. Without the retry, PGRST204/205 during
  // that window throws — and this read sits inside page-level Promise.all calls.
  // Pull a bounded backlog before paging because legacy helpers stored routine
  // no-change checks as needs_review. Paging/counting those raw rows would show
  // an empty first page while still claiming dozens of decisions were waiting.
  //
  // No photo, no review item (PM-457): photo-less rows (ingest now rejects new
  // ones, but older rows exist) and rows past the snapshot retention window —
  // whose thumbnail objects the prune cron has deleted — are excluded in SQL so
  // they are neither rendered nor counted, here or on any surface that mirrors
  // these filters. The Dismiss-all sweep is deliberately broader and still
  // clears them.
  const buildQuery = () => pendingInferenceReviewQuery(sb, organizationId, cameraId);
  const { data, error } = await withTransientRetry<PendingInferenceReadRow[]>(() =>
    buildQuery().limit(PENDING_INFERENCE_READ_LIMIT),
  );
  if (error) throw new Error(error.message);
  const reviewRows = (data ?? []).filter((row) =>
    isReviewableInferenceContent({
      summary: row.summary,
      pendingDeltas: Array.isArray(row.pending_deltas) ? row.pending_deltas : [],
    }),
  );
  let baseRows = reviewRows.slice(from, from + PENDING_INFERENCE_PAGE_SIZE);
  const atReadLimit = (data ?? []).length >= PENDING_INFERENCE_READ_LIMIT;
  let hasNextPage = from + PENDING_INFERENCE_PAGE_SIZE < reviewRows.length || atReadLimit;
  // Keep aggregate reads bounded, while allowing individual decisions beyond
  // that window. Past it, pages advance over raw rows so filtered telemetry can
  // never strand older questions. An empty filtered page may still have a next.
  if (atReadLimit && from + PENDING_INFERENCE_PAGE_SIZE >= reviewRows.length) {
    const remainingSlots = PENDING_INFERENCE_PAGE_SIZE - baseRows.length;
    const rawFrom = PENDING_INFERENCE_READ_LIMIT + Math.max(0, from - reviewRows.length);
    const tail = await withTransientRetry<PendingInferenceReadRow[]>(() =>
      buildQuery().range(rawFrom, rawFrom + remainingSlots),
    );
    if (tail.error) throw new Error(tail.error.message);
    const tailRows = tail.data ?? [];
    baseRows = [
      ...baseRows,
      ...tailRows.slice(0, remainingSlots).filter((row) =>
        isReviewableInferenceContent({
          summary: row.summary,
          pendingDeltas: Array.isArray(row.pending_deltas) ? row.pending_deltas : [],
        }),
      ),
    ];
    hasNextPage = tailRows.length > remainingSlots;
  }
  // Per-camera share of the filtered backlog, not just this page, so the
  // Dismiss-all confirmation quotes the same numbers the queue shows. Both are
  // still bounded by the read limit above — when the raw read fills it,
  // `mayHaveMore` marks every count here as a floor rather than a total.
  const cameraTotals = new Map<string, { total: number; unidentified: number }>();
  for (const row of reviewRows) {
    const counts = cameraTotals.get(row.camera_id) ?? { total: 0, unidentified: 0 };
    counts.total += 1;
    if (
      isUnidentifiedObservation({
        summary: row.summary,
        pendingDeltas: Array.isArray(row.pending_deltas) ? row.pending_deltas : [],
      })
    ) {
      counts.unidentified += 1;
    }
    cameraTotals.set(row.camera_id, counts);
  }
  const cameraIds = [...new Set([...cameraTotals.keys(), ...baseRows.map((row) => row.camera_id)])];
  const sourceRoomIds = [
    ...new Set(
      baseRows
        .map((row) => row.source_room_id)
        .filter((roomId): roomId is string => typeof roomId === 'string'),
    ),
  ];
  // The signing batch mints the evidence URLs up front, one call per page, so
  // every card opens with its photo already loading — no button, no waiting.
  // It only needs `baseRows`, so it runs alongside the camera/room lookups.
  const evidencePaths = baseRows.flatMap((row) =>
    !isTextContractResult(row.summary) && row.thumbnail_path ? [row.thumbnail_path] : [],
  );
  // Every reading still waiting in the page's rooms, so a card offers the one-tap
  // add only when no other one may be of the same product (`sameProductPending`).
  // The backlog is that list when it is the whole org's and was not cut off at
  // its cap; one camera's queue, or a capped one, reads the rooms on their own.
  const undecidedRead: Promise<readonly UndecidedReading[] | null> =
    !cameraId && !atReadLimit
      ? readPendingInRooms(sb, organizationId, sourceRoomIds).then((pending) =>
          pending === null ? null : [...reviewRows, ...pending],
        )
      : readUndecidedInRooms(sb, organizationId, sourceRoomIds);
  const [cameraResult, roomResult, signResult, undecided, holds] = await Promise.all([
    cameraIds.length > 0
      ? sb
          .from('cameras')
          .select(
            'id, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))',
          )
          .eq('organization_id', organizationId)
          .in('id', cameraIds)
      : Promise.resolve({ data: [], error: null }),
    sourceRoomIds.length > 0
      ? sb
          .from('rooms')
          // The room's current starting count, so a card the count already
          // includes says so before the tap (`predatesStartingStock`).
          .select('id, name, camera_stock_state(capture_epoch)')
          .eq('organization_id', organizationId)
          .in('id', sourceRoomIds)
      : Promise.resolve({ data: [], error: null }),
    evidencePaths.length > 0
      ? sb.storage
          .from(getEnv().SUPABASE_STORAGE_BUCKET)
          .createSignedUrls(evidencePaths, EVIDENCE_URL_TTL_SECONDS)
      : Promise.resolve({ data: [], error: null }),
    undecidedRead,
    readReviewHolds(
      sb,
      organizationId,
      baseRows.filter((row) => isTextContractResult(row.summary)).map((row) => row.id),
      // The pager slices this same oldest-first backlog, so a reading's position
      // in it is its page.
      (resultId) => {
        const index = reviewRows.findIndex((row) => row.id === resultId);
        return index < 0 ? null : Math.floor(index / PENDING_INFERENCE_PAGE_SIZE) + 1;
      },
    ),
  ]);
  if (cameraResult.error) throw new Error(cameraResult.error.message);
  if (roomResult.error) throw new Error(roomResult.error.message);
  if (signResult.error) throw new Error(signResult.error.message);

  const cameras = new Map(
    (
      (cameraResult.data ?? []) as { id: string; rooms: Parameters<typeof cameraDisplayName>[0] }[]
    ).map((camera) => [camera.id, cameraDisplayName(camera.rooms, camera.id)] as const),
  );
  const rooms = new Map((roomResult.data ?? []).map((room) => [room.id, room] as const));

  // A path that cannot be signed (the object was lost inside its retention
  // window) fails the no-photo-no-review rule: the row is dropped and the loss
  // logged, never rendered as a blank card. Rare by construction — routine
  // pruning is already excluded by the created_at cutoff above.
  const evidenceUrls = new Map<string, string>();
  const droppedUnavailable: string[] = [];
  for (const entry of signResult.data ?? []) {
    if (!entry.error && entry.path && entry.signedUrl) {
      evidenceUrls.set(entry.path, entry.signedUrl);
    }
  }

  const rows: InferenceResultRow[] = baseRows.flatMap((row) => {
    const thumbnailPath = isTextContractResult(row.summary) ? null : row.thumbnail_path;
    const thumbnailUrl = thumbnailPath ? (evidenceUrls.get(thumbnailPath) ?? null) : null;
    // A row that HAS evidence but whose object cannot be signed is dropped —
    // never rendered as a blank card. A text-contract row has no evidence to
    // sign; its question stands on its own.
    if (thumbnailPath && !thumbnailUrl) {
      droppedUnavailable.push(row.id);
      return [];
    }
    const room = row.source_room_id ? (rooms.get(row.source_room_id) ?? null) : null;
    return [
      {
        ...row,
        thumbnail_path: thumbnailPath,
        thumbnail_url: thumbnailUrl,
        camera_label: cameras.get(row.camera_id) ?? null,
        room_id: room?.id ?? null,
        room_name: room?.name ?? null,
        room_capture_epoch: roomCaptureEpoch(room?.camera_stock_state),
      },
    ];
  });
  if (droppedUnavailable.length > 0) {
    logger.error('camera review items hidden: evidence image unavailable in storage', {
      subsystem: 'web:inventory',
      orgId: organizationId,
      hidden: droppedUnavailable.length,
      resultIds: droppedUnavailable.slice(0, 20),
    });
  }
  return {
    reviews: buildPendingInferenceReviews(rows, Date.now(), undecided, holds),
    page,
    pageSize: PENDING_INFERENCE_PAGE_SIZE,
    total: reviewRows.length,
    photoTotal: reviewRows.filter((row) => !isTextContractResult(row.summary)).length,
    cameras: [...cameraTotals.entries()]
      .map(([id, counts]) => ({ id, label: cameras.get(id) ?? null, ...counts }))
      .sort((a, b) => b.total - a.total),
    mayHaveMore: atReadLimit,
    hasNextPage,
  };
}

export async function getOpenConflictForItem(sb: Sb, organizationId: string, itemId: string) {
  const { data, error } = await sb
    .from('inventory_conflicts')
    .select('id, value_a, value_b, conflict_type, opened_at')
    .eq('organization_id', organizationId)
    .eq('inventory_item_id', itemId)
    .is('resolved_at', null)
    .order('opened_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

export async function countActiveRecommendationsForItem(
  sb: Sb,
  organizationId: string,
  itemId: string,
): Promise<number> {
  const { count, error } = await sb
    .from('recommendations')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', organizationId)
    .eq('inventory_item_id', itemId)
    .in('status', ['active', 'snoozed']);
  if (error) throw new Error(error.message);
  return count ?? 0;
}

// ── Lifecycle reads ─────────────────────────────────────────────────────────
// What was taken out of inventory, and what moved a count — the two things a
// user asks to take back. Both are org-scoped through the caller's RLS client.

/** Names for the room ids present; no ids, no query. */
async function loadRoomNames(
  sb: Sb,
  organizationId: string,
  ids: (string | null)[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids.filter((id): id is string => typeof id === 'string'))];
  if (unique.length === 0) return new Map();
  const { data, error } = await sb
    .from('rooms')
    .select('id, name')
    .eq('organization_id', organizationId)
    .in('id', unique);
  if (error) throw new Error(error.message);
  return new Map(((data ?? []) as { id: string; name: string }[]).map((r) => [r.id, r.name]));
}

/** One soft-removed stock row — a product removed from three rooms is three of these. */
export interface RemovedInventoryItem {
  id: string;
  name: string;
  roomName: string | null;
  /** Soft-remove never zeroed the count, so this is the quantity it comes back with. */
  quantity: number;
  unit: string | null;
  /** The product key its siblings in the other rooms share. */
  canonicalItemId: string | null;
  removedAt: string;
  removedBy: string | null;
  reason: string | null;
  /** Whether putting it back would restore the product rather than split or collide with it. */
  restorable: boolean;
  /** Why it cannot come back, in words a person can act on; null when it can. */
  blockedReason: string | null;
}

const REMOVED_ITEMS_LIMIT = 50;

interface RemovedItemRow {
  id: string;
  display_name: string;
  quantity_on_hand: number;
  unit: string | null;
  canonical_item_id: string | null;
  room_id: string | null;
  removed_at: string;
  removed_by: string | null;
  removed_reason: string | null;
}

/**
 * The refusal for a removed row whose room already holds a live row of the
 * same product. Exported so a restore that loses the race to a re-stock — the
 * unique index refusing it after this read said yes — says the same thing.
 */
export function alreadyStockedReason(name: string, roomName: string | null): string {
  return `${name} is already stocked in ${roomName ?? 'that room'} — adjust that count instead`;
}

/**
 * What stands between removed rows and a restore that `restore_inventory_item`
 * would happily attempt. It only clears `removed_at`, so:
 * - a row whose product was merged away since would come back under the
 *   merged-away key — merging moves only LIVE rows, and only intake follows
 *   `canonical_redirects` — splitting the survivor's stock in two again;
 * - a row whose room holds a live row of the same product again (moved back
 *   in, re-added, or the row a room deletion merged it into) breaks the
 *   one-live-row-per-product-per-room index, so the restore can only fail.
 * Returns, per merged-away product key, the name of what it became, and the
 * `product|room` pairs already stocked.
 */
async function loadRestoreBlockers(
  sb: Sb,
  organizationId: string,
  rows: RemovedItemRow[],
): Promise<{ mergedInto: Map<string, string>; stocked: Set<string> }> {
  const productIds = [
    ...new Set(rows.flatMap((r) => (r.canonical_item_id ? [r.canonical_item_id] : []))),
  ];
  // Without a product key the index cannot collide and there is nothing to
  // redirect — and an empty `in` would drop the filter rather than match nothing.
  if (productIds.length === 0) return { mergedInto: new Map(), stocked: new Set() };

  const redirectsRes = await sb
    .from('canonical_redirects')
    .select('from_canonical_item_id, to_canonical_item_id')
    .eq('organization_id', organizationId)
    .in('from_canonical_item_id', productIds);
  if (redirectsRes.error) throw new Error(redirectsRes.error.message);
  // Merges compress chains, so one hop always lands on the product that survives.
  const redirects = new Map(
    (
      (redirectsRes.data ?? []) as {
        from_canonical_item_id: string;
        to_canonical_item_id: string;
      }[]
    ).map((r) => [r.from_canonical_item_id, r.to_canonical_item_id] as const),
  );
  const survivorIds = [...new Set(redirects.values())];

  const liveRes = await sb
    .from('inventory_items')
    .select('canonical_item_id, room_id, display_name')
    .eq('organization_id', organizationId)
    .is('removed_at', null)
    .in('canonical_item_id', [...new Set([...productIds, ...survivorIds])]);
  if (liveRes.error) throw new Error(liveRes.error.message);
  const live = (liveRes.data ?? []) as {
    canonical_item_id: string;
    room_id: string | null;
    display_name: string;
  }[];
  const stocked = new Set(live.map((r) => `${r.canonical_item_id}|${r.room_id}`));
  // A survivor is named the way the org's own rows name it — what the merge
  // card showed — and from the catalog only when no room stocks it any more.
  const names = new Map(live.map((r) => [r.canonical_item_id, r.display_name] as const));
  const unnamed = survivorIds.filter((id) => !names.has(id));
  if (unnamed.length > 0) {
    const catalogRes = await sb
      .from('canonical_items')
      .select('id, canonical_name')
      .in('id', unnamed);
    if (catalogRes.error) throw new Error(catalogRes.error.message);
    for (const c of (catalogRes.data ?? []) as { id: string; canonical_name: string }[]) {
      names.set(c.id, c.canonical_name);
    }
  }

  // The catalog is readable by every user and a redirect is deleted with its
  // product, so the fallback only satisfies the type.
  const mergedInto = new Map(
    [...redirects].map(([from, to]) => [from, names.get(to) ?? 'another product'] as const),
  );
  return { mergedInto, stocked };
}

/**
 * Soft-removed stock rows, newest removal first.
 *
 * The only read in the product that looks PAST `removed_at`: `listInventory`,
 * `getInventoryItem`, `searchInventoryFuzzy` and the room reads all filter
 * removed rows out, so without this nothing can offer to put one back. Pass
 * `ids` to read named rows (how a restore grounds and re-checks its targets),
 * `search` to match the name. Each row carries whether it can come back and,
 * when not, why — the one verdict every restore surface offers from.
 */
export async function listRemovedInventoryItems(
  sb: Sb,
  organizationId: string,
  opts: { ids?: string[]; search?: string; limit?: number } = {},
): Promise<RemovedInventoryItem[]> {
  // An empty `ids` means "those rows, of which there are none". Handing it to
  // PostgREST would drop the filter and return the whole removed list instead.
  if (opts.ids?.length === 0) return [];
  const limit = Math.min(opts.limit ?? REMOVED_ITEMS_LIMIT, REMOVED_ITEMS_LIMIT);
  let query = sb
    .from('inventory_items')
    .select(
      'id, display_name, quantity_on_hand, unit, canonical_item_id, room_id, removed_at, removed_by, removed_reason',
    )
    .eq('organization_id', organizationId)
    .not('removed_at', 'is', null);
  if (opts.ids) query = query.in('id', opts.ids);
  if (opts.search) query = query.ilike('display_name', `%${opts.search}%`);
  const { data, error } = await query.order('removed_at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as RemovedItemRow[];
  if (rows.length === 0) return [];
  const [roomNames, actorNames, blockers] = await Promise.all([
    loadRoomNames(
      sb,
      organizationId,
      rows.map((r) => r.room_id),
    ),
    loadActorNames(
      sb,
      organizationId,
      rows.map((r) => r.removed_by),
    ),
    loadRestoreBlockers(sb, organizationId, rows),
  ]);
  // Newest first, so the first restorable row per product and room is the one
  // that can come back; the unique index admits only one live row there.
  const offered = new Set<string>();
  return rows.map((r) => {
    const roomName = r.room_id ? (roomNames.get(r.room_id) ?? null) : null;
    const mergedInto = r.canonical_item_id
      ? blockers.mergedInto.get(r.canonical_item_id)
      : undefined;
    // The index treats a missing room as distinct, so only a real room collides.
    const stockedHere =
      r.canonical_item_id !== null &&
      r.room_id !== null &&
      blockers.stocked.has(`${r.canonical_item_id}|${r.room_id}`);
    const slot =
      r.canonical_item_id !== null && r.room_id !== null
        ? `${r.canonical_item_id}|${r.room_id}`
        : null;
    const blockedReason = mergedInto
      ? `${r.display_name} was merged into ${mergedInto} — add the stock to ${mergedInto} instead`
      : stockedHere
        ? alreadyStockedReason(r.display_name, roomName)
        : slot !== null && offered.has(slot)
          ? `${r.display_name} was removed from ${roomName ?? 'that room'} more than once, and only the most recent removal can be put back`
          : null;
    if (blockedReason === null && slot !== null) offered.add(slot);
    return {
      id: r.id,
      name: r.display_name,
      roomName,
      quantity: r.quantity_on_hand,
      unit: r.unit,
      canonicalItemId: r.canonical_item_id,
      removedAt: r.removed_at,
      removedBy: r.removed_by ? (actorNames.get(r.removed_by) ?? null) : null,
      reason: r.removed_reason,
      restorable: blockedReason === null,
      blockedReason,
    };
  });
}

/** One applied count change, with whether the undo RPC would take it back. */
export interface RecentCountChange {
  id: string;
  itemId: string;
  itemName: string;
  roomName: string | null;
  /** Signed, as it was applied. */
  delta: number;
  quantityOnHand: number;
  /** Where the count would land after an undo — the live count less this delta. */
  quantityAfterUndo: number;
  source: string;
  sourceLabel: string;
  at: string;
  who: string | null;
  undoable: boolean;
  /** Why the RPC would refuse, in words a person can act on; null when it would not. */
  blockedReason: string | null;
}

const RECENT_CHANGES_LIMIT = 25;
const RECENT_CHANGES_MAX = 100;

interface CountChangeRow {
  id: string;
  inventory_item_id: string;
  quantity_delta: number;
  source: string;
  created_at: string;
  created_by: string | null;
  transfer_id: string | null;
  inference_result_id: string | null;
}

/**
 * `isUndoableChange` is the one verdict on whether `undo_inventory_change`
 * would accept a row; this only puts the clause that failed into words, in the
 * RPC's own order, so a surface can say why rather than grey a control out.
 */
function undoBlockedReason(input: {
  source: string | null;
  transferId: string | null;
  delta: number;
  onHand: number;
  alreadyUndone: boolean;
}): string | null {
  if (isUndoableChange(input)) return null;
  if (input.source === 'correction')
    return 'a correction cannot be undone — fix it with a plain count adjustment instead';
  if (input.transferId !== null)
    return 'a transfer leg cannot be undone — move the stock back instead';
  if (input.alreadyUndone) return 'that change has already been undone';
  if (input.delta === 0)
    return 'that entry records a merge and changed no count — there is nothing to undo';
  return `undoing it would take the count below zero — ${input.onHand} on hand, ${input.delta} to take back`;
}

/**
 * Applied count changes, newest first — the ledger rows an undo takes back, and
 * the only place a change id is available to offer one from. `changeId` reads a
 * single row (how an undo grounds and re-checks its target), `itemId` narrows to
 * one stock row.
 *
 * Whether a row was already reversed is looked up exactly, by its correction,
 * rather than inferred from the window, so a narrowed read is as honest as a
 * full one.
 */
export async function listRecentCountChanges(
  sb: Sb,
  organizationId: string,
  opts: { changeId?: string; itemId?: string; limit?: number } = {},
): Promise<RecentCountChange[]> {
  const limit = Math.min(opts.limit ?? RECENT_CHANGES_LIMIT, RECENT_CHANGES_MAX);
  let query = sb
    .from('inventory_changes')
    .select(
      'id, inventory_item_id, quantity_delta, source, created_at, created_by, transfer_id, inference_result_id',
    )
    .eq('organization_id', organizationId);
  if (opts.changeId) query = query.eq('id', opts.changeId);
  if (opts.itemId) query = query.eq('inventory_item_id', opts.itemId);
  const { data, error } = await query.order('created_at', { ascending: false }).limit(limit);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as CountChangeRow[];
  if (rows.length === 0) return [];

  const itemIds = [...new Set(rows.map((r) => r.inventory_item_id))];
  const attribution = (c: CountChangeRow) => ({
    source: c.source,
    actorId: c.created_by,
    inferenceResultId: c.inference_result_id,
  });
  const [itemsRes, undoneRes, actorNames, cameraNames] = await Promise.all([
    // Deliberately unfiltered by `removed_at`: the RPC reverses a change on a
    // removed row too, so hiding the item here would strand the change.
    sb
      .from('inventory_items')
      .select('id, display_name, quantity_on_hand, room_id')
      .eq('organization_id', organizationId)
      .in('id', itemIds),
    sb
      .from('inventory_changes')
      .select('undo_of_change_id')
      .eq('organization_id', organizationId)
      .in(
        'undo_of_change_id',
        rows.map((r) => r.id),
      ),
    loadActorNames(
      sb,
      organizationId,
      rows.map((r) => r.created_by),
    ),
    loadAutomaticCameraNames(
      sb,
      organizationId,
      rows.flatMap((r) =>
        isAutomaticCameraChange(attribution(r)) && r.inference_result_id
          ? [r.inference_result_id]
          : [],
      ),
    ),
  ]);
  if (itemsRes.error) throw new Error(itemsRes.error.message);
  if (undoneRes.error) throw new Error(undoneRes.error.message);

  const items = new Map(
    (
      (itemsRes.data ?? []) as {
        id: string;
        display_name: string;
        quantity_on_hand: number;
        room_id: string | null;
      }[]
    ).map((i) => [i.id, i] as const),
  );
  const undone = new Set(
    ((undoneRes.data ?? []) as { undo_of_change_id: string | null }[]).flatMap((c) =>
      c.undo_of_change_id === null ? [] : [c.undo_of_change_id],
    ),
  );
  const roomNames = await loadRoomNames(
    sb,
    organizationId,
    [...items.values()].map((i) => i.room_id),
  );

  return rows.flatMap((c) => {
    // An FK guarantees the item exists; only RLS could hide it, and a change
    // whose item we cannot see is one we can neither describe nor undo.
    const item = items.get(c.inventory_item_id);
    if (!item) return [];
    const clauses = {
      source: c.source,
      transferId: c.transfer_id,
      delta: c.quantity_delta,
      onHand: item.quantity_on_hand,
      alreadyUndone: undone.has(c.id),
    };
    return [
      {
        id: c.id,
        itemId: item.id,
        itemName: item.display_name,
        roomName: item.room_id ? (roomNames.get(item.room_id) ?? null) : null,
        delta: c.quantity_delta,
        quantityOnHand: item.quantity_on_hand,
        quantityAfterUndo: item.quantity_on_hand - c.quantity_delta,
        source: c.source,
        sourceLabel: changeSourceText(c.source, automaticChangeOf(attribution(c), cameraNames)),
        at: c.created_at,
        who: c.created_by ? (actorNames.get(c.created_by) ?? null) : null,
        undoable: isUndoableChange(clauses),
        blockedReason: undoBlockedReason(clauses),
      },
    ];
  });
}
