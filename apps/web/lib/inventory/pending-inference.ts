/**
 * Pure shaping of `inference_results.pending_deltas` into reviewable cards.
 *
 * The on-site agent posts signed deltas with `inventory_item_id = null`; the
 * confidence gate (`apply_inference_result`) resolves what it can against the
 * org catalog and parks the rest in `pending_deltas` with `status =
 * 'needs_review'`. This module turns those rows into something a human can act
 * on, and is deliberately Supabase-free so it can be unit-tested — the DB read
 * lives in `reads.ts`, per the repo's pure-core / IO-shell seam.
 *
 * Two rules encoded here that the raw row does not make obvious:
 *   - `quantity` is SIGNED in the database but is rendered as a magnitude plus a
 *     direction, so the UI never shows a user "-3".
 *   - An AMBIGUOUS catalog match (0093 sets `matched = true` but withholds
 *     `inventory_item_id`) still needs the reviewer to choose an item. Treating
 *     it as resolved would apply stock to the wrong product.
 */

import {
  isTextContractResult,
  isUnidentifiedObservation,
  shouldSurfaceInferenceReview,
} from '@/lib/agent/result-routing';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import { cameraProductText, cameraUnitKey, isOneToOneUnit } from '@/lib/inventory/camera-unit-key';
import { pluralizeUnit } from '@/lib/inventory/units';
import {
  holdSentence,
  inferenceReviewGuidance,
  PREDATES_STARTING_STOCK,
  type InferenceReviewGuidance,
} from '@/lib/review/guidance';
import type { SinceReading } from '@/lib/review/since-reading';
import { quantityEvidenceSchema, type QuantityEvidence } from '@/lib/vision/clip-quantity';

export type ReviewDirection = 'add' | 'remove';

export interface TextReviewContext {
  /** Which text contract wrote the row. */
  contract: 'text-v1' | 'semantic-v1';
  /**
   * The product name the row carries, or null when the item is the question.
   * Whatever wrote it, it names a room item only where the database gate
   * attached one to a delta; on its own it is where to look first.
   */
  itemName: string | null;
  /**
   * Who wrote `itemName` on a `text-v1` row, as the results route recorded it:
   * `camera` (Helper 0.3.23+, a label the cloud reader read), `matcher` (a
   * pre-0.3.0 local matcher's change), or null when the row predates the mark.
   */
  source?: 'camera' | 'matcher' | null;
  /** Positive magnitude; direction remains a separate explicit human choice. */
  quantity: number;
  /** Known local hand direction, or null when direction is the question. */
  direction: ReviewDirection | null;
}

export interface InferenceDelta {
  source_index?: number | null;
  inventory_item_id?: string | null;
  suggested_inventory_item_id?: string | null;
  class_name?: string | null;
  quantity: number;
  confidence: number;
  unit_name?: string | null;
  package_type?: string | null;
  units_per_package?: number | null;
  total_units?: number | null;
  inventory_delta_direction?: string | null;
  matched?: boolean | null;
  match_score?: number | null;
  match_ambiguous?: boolean | null;
}

export interface InferenceResultRow {
  id: string;
  camera_id: string;
  captured_at: string;
  /** When the reading reached the cloud (`inference_results.created_at`), when read. */
  created_at?: string | null;
  thumbnail_url: string | null;
  thumbnail_path: string | null;
  pending_deltas: unknown[] | null;
  camera_label: string | null;
  room_id: string | null;
  room_name: string | null;
  /** Opaque agent-authored summary (`inference_results.summary`). Only
   * `event_type`/`display_text` are read here — see `extractActivityNote`. */
  summary?: unknown;
  /** The helper that produced this result (`inference_results.agent_ref`). */
  agent_ref?: string | null;
  agent_request_id?: string | null;
  /** Before/after pairs stored on the facility machine (PM-475) — a count
   * only; the pictures are not in the cloud yet. */
  local_evidence_pairs?: number | null;
  /** The watched area and starting count the reading was taken under
   * (`inference_results.monitoring_config_revision`), when read. */
  monitoring_config_revision?: string | null;
  /** The room's current starting count (`camera_stock_state.capture_epoch`),
   * when read; null while the room has never been counted. */
  room_capture_epoch?: string | null;
}

/**
 * The room's current starting count from a `rooms` read that embeds
 * `camera_stock_state(capture_epoch)`, or null. The table is keyed by room, so
 * PostgREST embeds one object; an untyped client describes it as a list, so
 * both shapes are read.
 */
export function roomCaptureEpoch(embed: unknown): string | null {
  const state: unknown = Array.isArray(embed) ? embed[0] : embed;
  if (!state || typeof state !== 'object') return null;
  const epoch = (state as Record<string, unknown>).capture_epoch;
  return typeof epoch === 'string' && epoch !== '' ? epoch : null;
}

/**
 * Gate stamps that kept the camera's room-list choice off the one tap while the
 * row itself is still live in the room: every stamp the gate sets after finding
 * the chosen row live in the reading's room (`apply_semantic_camera_result`,
 * 20261013033052, G7/G2/G8/G9/G4). The card still asks about that item.
 */
export const STAMPS_WITH_LIVE_ROW: ReadonlySet<CatalogStampReason> = new Set([
  'no_canonical',
  'unit_mismatch',
  'out_of_range',
  'not_in_catalog',
  'duplicate_active_row',
]);

/**
 * True when the card's own change is aimed at an item already in the room: the
 * gate tied a change to one (resolved or suggested), or the camera chose one
 * that the gate held back only for a reason that leaves the row in the room.
 * Confirming such a card is an approval, which `guard_camera_stock_review_epoch`
 * refuses once the room was counted after the reading. A reading of a product
 * the room never listed is not: its add (`add_camera_reading_to_room`) closes
 * the reading without approving it, and the count never included that product.
 */
function aimsAtRoomItem(deltas: readonly ReviewDelta[], summary: unknown): boolean {
  if (
    deltas.some(
      (delta) => delta.inventoryItemId !== null || delta.suggestedInventoryItemId !== null,
    )
  ) {
    return true;
  }
  const stamp = extractCatalogStampReason(summary);
  return (
    extractCatalogStatus(summary) === 'matched' &&
    extractCatalogChoiceId(summary) !== null &&
    stamp !== null &&
    STAMPS_WITH_LIVE_ROW.has(stamp)
  );
}

/**
 * True when the room was counted after the camera saw this reading. Mirrors the
 * approval trigger `guard_camera_stock_review_epoch` (20261018190000), which
 * refuses any approval of a reading whose revision does not end in the room's
 * current `:stock:<epoch>` (`right(revision, 43)`). A room never counted has no
 * epoch and refuses nothing. The card flags only a change aimed at a room item
 * (`aimsAtRoomItem`), whose count already includes it.
 */
export function predatesStartingStock(
  row: Pick<InferenceResultRow, 'monitoring_config_revision' | 'room_capture_epoch'>,
): boolean {
  const epoch = row.room_capture_epoch;
  if (!epoch) return false;
  return !(row.monitoring_config_revision ?? '').endsWith(`:stock:${epoch}`);
}

export interface ReviewDelta {
  sourceIndex: number;
  /** Resolved org item, or null when the reviewer must pick one. */
  inventoryItemId: string | null;
  /** Best catalog match from the confidence gate, preselected for one-click review. */
  suggestedInventoryItemId: string | null;
  label: string;
  /**
   * Signed exactly as stored in `pending_deltas` — negative means stock leaving.
   *
   * Kept as ONE signed number rather than a magnitude plus a direction. The
   * split version was a real bug: the UI re-signed from the direction while
   * `approve_inference_result_items` applies the stored sign, so a row whose
   * `inventory_delta_direction` disagreed with its sign could be applied with
   * opposite effects depending on which approve path ran.
   *
   * Never render this raw — a user should never see "-3". Use `displayOf`.
   */
  signedQuantity: number;
  confidence: number;
  /** The package the camera counted (`bag`, `box`, `each`…), or null when it named none. */
  unitName: string | null;
  /** Plain-language packaging note, e.g. "1 case = 24 bottles". */
  packaging: string | null;
  matchScore: number | null;
  ambiguous: boolean;
  /** True when this delta cannot be applied until an item is chosen. */
  needsItemChoice: boolean;
  /** The workflow's stated direction contradicts the stored sign; the sign wins. */
  directionConflict: boolean;
}

export interface PendingInferenceReview {
  resultId: string;
  cameraId: string;
  cameraLabel: string;
  roomId: string | null;
  roomName: string | null;
  capturedAt: string;
  /** Ready-to-render signed URL. Imagery-era rows always carry one (PM-457);
   *  a text-contract question (PM-449) never had a photo and renders without. */
  thumbnailUrl: string | null;
  /** Durable storage path the URL can be re-minted from when it expires. */
  thumbnailPath: string | null;
  deltas: ReviewDelta[];
  /** Problems that must stay visible; a result with issues cannot be approved. */
  issues: string[];
  /**
   * A decision-oriented note from the agent, set only when it could not tell
   * what happened. Routine no-change telemetry and rearrangements are filtered
   * before a card is built and never ask a person for a decision.
   */
  activityNote: string | null;
  /**
   * Before/after pairs stored on the facility machine by the producing helper
   * (PM-475), with everything the View affordance needs. Null for rows with
   * no stored evidence — which must look normal, not broken.
   */
  localEvidence: { agentId: string; requestId: string; pairs: number } | null;
  /** Structured text-v1 facts. Old text-v1 rows lacked this metadata and are
   * treated conservatively as both item and direction unknown. */
  reviewContext: TextReviewContext | null;
  guidance?: InferenceReviewGuidance | null;
  /** Measured stock units; absent for installed Helpers using the old contract. */
  quantityEvidence?: QuantityEvidence | null;
  /** The camera named the product without valid evidence of how many moved. */
  countUnchecked: boolean;
  /** The camera could not identify this grab (`isUnidentifiedObservation`):
   * the one kind of question a camera-area adjustment can fix. */
  unidentified: boolean;
  /**
   * What the camera answered about the room's product list
   * (`summary.catalog_selection.status`): the database files `not_on_list`,
   * `uncertain` and a route-refused choice under one `not_matched`, so this is
   * the only place a card can tell "not on this room's list" from "could not
   * tell which". Null for a reading made without the list.
   */
  catalogStatus: CatalogStatus | null;
  /** The label the camera read (`summary.semantic.product`), or null. */
  cameraProduct: CameraProduct | null;
  /**
   * The room item the camera chose (`summary.catalog_selection.inventory_item_id`,
   * lowercase) when it said `matched`, whether or not the gate kept it as the
   * one-tap suggestion; null otherwise.
   */
  catalogChoiceId: string | null;
  /** Why the gate did or did not keep that choice (`summary.catalog_suggestion.reason`). */
  catalogStampReason: CatalogStampReason | null;
  /** When the reading reached the cloud; null when the read did not ask for it. */
  receivedAt: string | null;
  /**
   * Hold back untied waiting readings, gate-pending readings from the last hour,
   * receipts within three minutes and tied readings in a two-minute burst. Null
   * when the list is unknown. addFromReadingOffer also checks newly created room
   * items independently of names. The one-tap add needs false here.
   */
  sameProductPending: boolean | null;
  /** Web-only: refresh when receipt is settled, if nothing else holds the add. */
  oneTapSettlesAt: string | null;
  /**
   * What the database's ordering rule would answer now for each room item this
   * reading is tied to (`camera_review_holds`), so the card says it before the
   * tap. Absent or empty when nothing holds it, or the read could not tell.
   */
  holds?: ReviewHold[];
  /**
   * Deliveries, moves and other uncounted changes recorded for this reading's
   * items after the camera saw it (`lib/review/since-reading.ts`). They no longer
   * supersede the reading, so the reviewer judges whether they are the same
   * stock. Only the phone's review loaders read it today (`lib/review/load.ts`),
   * and the phone says it in `question`, ending "tap Dismiss"; the web card's
   * line comes with the review panel work, so every other read leaves it absent.
   * Absent also when nothing was recorded or the read could not tell.
   */
  sinceReading?: SinceReading;
}

/**
 * One answer of `camera_review_holds` (20261018190000): the approval of this
 * reading for `inventoryItemId` would be refused right now.
 * - `superseded`: the item's count was changed after the camera saw this.
 * - `earlier_waiting`: an earlier reading of the item must be answered first;
 *   `blockingResultId` is the earliest of them.
 */
export interface ReviewHold {
  inventoryItemId: string;
  kind: 'superseded' | 'earlier_waiting';
  blockingResultId: string | null;
  /**
   * The queue page the blocking reading is on (oldest first, so this page or an
   * earlier one), or null when the queue does not show it: it is still being
   * read, or another camera's queue holds it.
   */
  blockingPage?: number | null;
}

/** The hold on approving `review` for `itemId`, or null when nothing holds it. */
export function holdFor(review: PendingInferenceReview, itemId: string | null): ReviewHold | null {
  if (!itemId) return null;
  const id = itemId.toLowerCase();
  return review.holds?.find((hold) => hold.inventoryItemId.toLowerCase() === id) ?? null;
}

/** Argus explains holds as issues; the review's approval-blocking issues stay unchanged. */
export function reviewIssuesWithHolds(
  review: PendingInferenceReview,
  targets?: ReadonlyMap<string, { name: string; roomId: string | null }>,
): string[] {
  return [
    ...review.issues,
    ...(review.holds ?? []).map((hold) => {
      const id = hold.inventoryItemId.toLowerCase();
      const delta = review.deltas.find(
        (entry) => (entry.inventoryItemId ?? entry.suggestedInventoryItemId)?.toLowerCase() === id,
      );
      const target = targets?.get(id);
      const targetName = target?.roomId === review.roomId ? target?.name.trim() : undefined;
      const itemName =
        targetName !== undefined && targetName.length > 0
          ? targetName
          : (delta?.label ?? review.reviewContext?.itemName ?? 'this item');
      return holdSentence(hold.kind, itemName);
    }),
  ];
}

/**
 * The camera's shelf count before the movement and the room's count, when the
 * two disagree for the item the camera chose. The camera sees only the watched
 * shelf, so a room holding stock elsewhere, or a count that drifted, differs.
 * A person's confirm still applies the movement to the room's count
 * (20261018190000); only an automatic write needs the two to agree.
 */
export function shelfCountDiffers(
  review: Pick<PendingInferenceReview, 'quantityEvidence' | 'catalogChoiceId'>,
  item: { id: string; quantityOnHand?: number | null },
): { shelf: number; room: number } | null {
  const shelf = review.quantityEvidence?.before;
  const room = item.quantityOnHand;
  if (typeof shelf !== 'number' || typeof room !== 'number') return null;
  if (review.catalogChoiceId?.toLowerCase() !== item.id.toLowerCase()) return null;
  return shelf === room ? null : { shelf, room };
}

/**
 * A reading still waiting for a decision, as the queue read holds it: enough to
 * tell its capture room and whether it is tied to an item already on the list. A `status` other than
 * `needs_review` or `pending` marks a reading already decided, which never counts.
 */
export interface UndecidedReading {
  id: string;
  source_room_id: string | null;
  summary?: unknown;
  pending_deltas?: unknown;
  status?: string | null;
  captured_at?: string | null;
  created_at?: string | null;
}

export type CatalogStatus = 'matched' | 'not_on_list' | 'uncertain';

/**
 * The gate's stamp. Since 20261012180000 a failed row check names itself;
 * `row_gate_failed` is what cards stamped before then carry for all of them.
 */
export type CatalogStampReason =
  | 'survived'
  | 'not_matched'
  | 'snapshot_changed_or_truncated'
  | 'row_gate_failed'
  | 'unit_mismatch'
  | 'duplicate_active_row'
  | 'out_of_range'
  | 'no_canonical'
  | 'not_in_catalog'
  | 'row_removed_or_other_room';

const CATALOG_STAMP_REASONS: readonly CatalogStampReason[] = [
  'survived',
  'not_matched',
  'snapshot_changed_or_truncated',
  'row_gate_failed',
  'unit_mismatch',
  'duplicate_active_row',
  'out_of_range',
  'no_canonical',
  'not_in_catalog',
  'row_removed_or_other_room',
];

export interface CameraProduct {
  brand: string;
  name: string;
  variant: string;
  size: string;
  /** The package the camera counted, e.g. `bottle`. */
  packageType: string;
}

const FALLBACK_LABEL = 'Unidentified item';

function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return value < 0 ? 0 : value > 1 ? 1 : value;
}

/**
 * How a delta should read to a human: a direction plus a positive magnitude.
 *
 * Derived from the SIGN, never from `inventory_delta_direction`. The sign is
 * what every writer in the system actually acts on — `apply_inference_result`
 * at ingest and `approve_inference_result_items` at review both apply `quantity` as
 * stored — so the sign is authoritative and the direction field is metadata.
 * Displaying the metadata instead meant the UI could say "Remove 5" for a row
 * that would be applied as +5.
 */
export function displayOf(delta: ReviewDelta): {
  direction: ReviewDirection;
  magnitude: number;
} {
  return delta.signedQuantity < 0
    ? { direction: 'remove', magnitude: -delta.signedQuantity }
    : { direction: 'add', magnitude: delta.signedQuantity };
}

/** Ask for the count without hiding a product the camera identified. */
export function countUncheckedQuestion(review: PendingInferenceReview): string | null {
  if (!review.countUnchecked || review.deltas.length !== 1 || review.guidance?.blocksApproval) {
    return null;
  }
  const delta = review.deltas[0]!;
  const { direction } = displayOf(delta);
  return `The camera saw ${delta.label} ${direction === 'remove' ? 'taken' : 'put back'} but could not count them. Check the shelf and set how many before you confirm.`;
}

/**
 * What the camera itself counted, e.g. "3 bags taken". The package is the
 * camera's, not the item's: a reading the gate held back because the units
 * differ must show it, so the person picking an item can check the count
 * against what is on the shelf. No package named, none invented.
 */
export function describeCameraReading(delta: ReviewDelta): string {
  const { direction, magnitude } = displayOf(delta);
  const unit = delta.unitName ? ` ${pluralizeUnit(delta.unitName, magnitude)}` : '';
  return `${magnitude}${unit} ${direction === 'remove' ? 'taken' : 'added'}`;
}

/**
 * True when the workflow's stated direction contradicts the stored sign. Surfaced
 * to the reviewer rather than silently resolved: it means the upstream event was
 * self-inconsistent, and the count that gets applied follows the sign.
 */
function hasDirectionConflict(delta: InferenceDelta): boolean {
  const explicit = (delta.inventory_delta_direction ?? '').trim().toLowerCase();
  if (explicit !== 'add' && explicit !== 'remove') return false;
  if (typeof delta.quantity !== 'number' || !Number.isFinite(delta.quantity)) return false;
  return (delta.quantity < 0 ? 'remove' : 'add') !== explicit;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSemanticProductSummary(summary: unknown): summary is Record<string, unknown> {
  return (
    isRecord(summary) &&
    summary.contract === 'semantic-v1' &&
    isRecord(summary.semantic) &&
    isRecord(summary.semantic.product)
  );
}

/** Legacy semantic readings also need a typed count when they have no evidence. */
export function cameraCountUnchecked(summary: unknown): boolean {
  return (
    isSemanticProductSummary(summary) &&
    !quantityEvidenceSchema.safeParse(summary.quantity_evidence).success
  );
}

/**
 * Pull the agent's explanation out of a genuine action-unknown observation.
 * Legacy `ambiguous_activity` rows are accepted here only after the shared
 * routing predicate has excluded the old count-unchanged sentinel.
 */
function extractActivityNote(summary: unknown): string | null {
  if (!isRecord(summary)) return null;
  if (summary.event_type !== 'unresolved_activity' && summary.event_type !== 'ambiguous_activity') {
    return null;
  }
  const text = summary.display_text;
  return typeof text === 'string' && text.trim().length > 0 ? text.trim() : null;
}

function extractTextReviewContext(summary: unknown): TextReviewContext | null {
  if (!isTextContractResult(summary) || !isRecord(summary)) return null;
  const raw = isRecord(summary.review) ? summary.review : {};
  const item = typeof raw.item_name === 'string' ? raw.item_name.trim() : '';
  const quantity = raw.quantity;
  const safeQuantity =
    typeof quantity === 'number' &&
    Number.isSafeInteger(quantity) &&
    quantity > 0 &&
    quantity <= MAX_INFERENCE_DELTA_QUANTITY
      ? quantity
      : 1;
  return {
    // Only a row that says text-v1 gets the matcher's trust; anything else
    // that reached here is a camera reading.
    contract:
      typeof summary.contract === 'string' && summary.contract.trim() === 'text-v1'
        ? 'text-v1'
        : 'semantic-v1',
    itemName: item || null,
    ...(raw.source === 'camera' || raw.source === 'matcher' ? { source: raw.source } : {}),
    quantity: safeQuantity,
    direction: raw.direction === 'taken' ? 'remove' : raw.direction === 'added' ? 'add' : null,
  };
}

/**
 * Whether a `text-v1` row carries a camera's hint, even when its label was unreadable,
 * rather than a local matcher's result. Rows stored before the route marked the source count
 * as camera hints too: the only other writer, the pre-0.3.0 local matcher, is
 * refused at CAMERA_AGENT_MIN_VERSION 0.3.0.
 */
export function isCameraHint(context: TextReviewContext | null): boolean {
  return context !== null && context.contract === 'text-v1' && context.source !== 'matcher';
}

const CATALOG_STATUSES: readonly CatalogStatus[] = ['matched', 'not_on_list', 'uncertain'];

function extractCatalogStatus(summary: unknown): CatalogStatus | null {
  if (!isRecord(summary) || !isRecord(summary.catalog_selection)) return null;
  const status = summary.catalog_selection.status;
  return CATALOG_STATUSES.find((known) => known === status) ?? null;
}

function extractCameraProduct(summary: unknown): CameraProduct | null {
  if (!isRecord(summary) || summary.contract !== 'semantic-v1') return null;
  const product = isRecord(summary.semantic) ? summary.semantic.product : null;
  if (!isRecord(product)) return null;
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const name = text(product.name);
  const packageType = text(product.package_type);
  if (!name || !packageType) return null;
  return {
    brand: text(product.brand),
    name,
    variant: text(product.variant),
    size: text(product.size),
    packageType,
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractCatalogChoiceId(summary: unknown): string | null {
  if (!isRecord(summary) || !isRecord(summary.catalog_selection)) return null;
  const { status, inventory_item_id: id } = summary.catalog_selection;
  return status === 'matched' && typeof id === 'string' && UUID.test(id) ? id.toLowerCase() : null;
}

function extractCatalogStampReason(summary: unknown): CatalogStampReason | null {
  if (!isRecord(summary) || !isRecord(summary.catalog_suggestion)) return null;
  const reason = summary.catalog_suggestion.reason;
  return CATALOG_STAMP_REASONS.find((known) => known === reason) ?? null;
}

/** A camera product's whole label: brand, name, variant and size, as read. */
function productLabel(product: CameraProduct): string {
  return [product.brand, product.name, product.variant, product.size].filter(Boolean).join(' ');
}

/** What the camera read on the label, in its own words ("Listerine Cool Mint"), or null. */
export function cameraLabelOf(review: PendingInferenceReview): string | null {
  const product = review.cameraProduct;
  if (product) return productLabel(product);
  return review.reviewContext?.itemName ?? null;
}

function hasItemId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

/**
 * The items already on the room's list that the camera or the gate tied a
 * reading to: the camera chose one (`catalog_selection`), the gate suggested one
 * (`catalog_suggestion`), or one of its changes names one. Once each.
 *
 * The verdict sweep reads it too: a reading still waiting for review means that
 * item's count may be about to change, so its buy decision holds.
 */
export function readingItemIds(reading: { summary?: unknown; pending_deltas?: unknown }): string[] {
  const ids = new Set<string>();
  const choice = extractCatalogChoiceId(reading.summary);
  if (choice) ids.add(choice);
  const summary = isRecord(reading.summary) ? reading.summary : null;
  const suggestion =
    summary && isRecord(summary.catalog_suggestion)
      ? summary.catalog_suggestion.suggested_inventory_item_id
      : null;
  if (hasItemId(suggestion)) ids.add(suggestion);
  const deltas = Array.isArray(reading.pending_deltas) ? reading.pending_deltas : [];
  for (const delta of deltas) {
    if (!isRecord(delta)) continue;
    if (hasItemId(delta.inventory_item_id)) ids.add(delta.inventory_item_id);
    if (hasItemId(delta.suggested_inventory_item_id)) ids.add(delta.suggested_inventory_item_id);
  }
  return [...ids];
}

/**
 * Whether a reading is tied to an item already on the room's list
 * (`readingItemIds`). Such a reading is of that item, so it cannot be another
 * reach of a product the room does not list.
 */
function tiedToListedItem(reading: UndecidedReading): boolean {
  return readingItemIds(reading).length > 0;
}

export const ONE_TAP_SETTLE_MS = 3 * 60_000;
export const TIED_READING_BURST_MS = 2 * 60_000;
export const GATE_PENDING_WINDOW_MS = 60 * 60_000;

export interface HoldBackWindows {
  settleMs: number;
  tiedBurstMs: number;
}

export const DEFAULT_HOLD_BACK_WINDOWS: HoldBackWindows = {
  settleMs: ONE_TAP_SETTLE_MS,
  tiedBurstMs: TIED_READING_BURST_MS,
};

interface WaitingReading {
  id: string;
  roomId: string | null;
  tied: boolean;
  capturedAt: string | null;
}

interface HoldBackTarget {
  id: string;
  roomId: string | null;
  capturedAt: string | null;
  receivedAt: string | null;
}

/** Keep gate-pending and undecided readings, including possible listed-item misreads. */
function waitingReadings(undecided: readonly UndecidedReading[] | null): WaitingReading[] | null {
  if (undecided === null) return null;
  return undecided
    .filter((reading) => ['needs_review', 'pending'].includes(reading.status ?? 'needs_review'))
    .map((reading) => ({
      id: reading.id,
      roomId: reading.source_room_id,
      tied: tiedToListedItem(reading),
      capturedAt: reading.captured_at ?? null,
    }));
}

/** Names cannot prove two reaches are different products. Hold untied waiting
 * readings (including gate-pending rows from the last hour), recent receipts,
 * and tied readings captured in the same burst. Newly created room items are
 * checked separately by addFromReadingOffer and the command's fresh read. */
function sameProductPendingFor(
  target: HoldBackTarget,
  waiting: readonly WaitingReading[] | null,
  now: number,
  windows: HoldBackWindows = DEFAULT_HOLD_BACK_WINDOWS,
): boolean | null {
  if (waiting === null) return null;
  if (target.roomId === null) return false;
  const received = Date.parse(target.receivedAt ?? target.capturedAt ?? '');
  if (windows.settleMs > 0 && (!Number.isFinite(received) || now - received < windows.settleMs))
    return true;
  const captured = Date.parse(target.capturedAt ?? '');
  return waiting.some((other) => {
    if (other.id === target.id || other.roomId !== target.roomId) return false;
    if (!other.tied) return true;
    if (windows.tiedBurstMs <= 0) return false;
    const otherCaptured = Date.parse(other.capturedAt ?? '');
    return (
      !Number.isFinite(captured) ||
      !Number.isFinite(otherCaptured) ||
      Math.abs(captured - otherCaptured) <= windows.tiedBurstMs
    );
  });
}

function oneTapSettlesAt(
  target: HoldBackTarget,
  waiting: readonly WaitingReading[] | null,
  now: number,
): string | null {
  const received = Date.parse(target.receivedAt ?? target.capturedAt ?? '');
  if (!target.roomId || !Number.isFinite(received) || now - received >= ONE_TAP_SETTLE_MS)
    return null;
  if (
    sameProductPendingFor(target, waiting, now, { ...DEFAULT_HOLD_BACK_WINDOWS, settleMs: 0 }) !==
    false
  )
    return null;
  return new Date(received + ONE_TAP_SETTLE_MS).toISOString();
}

/** The route rechecks waiting/gate-pending readings, receipt settlement and tied
 * bursts at the tap; it then checks live room items created after this reading. */
export function oneTapHeldBack(
  id: string,
  roomId: string | null,
  undecided: readonly UndecidedReading[] | null,
  timing: { capturedAt: string | null; receivedAt: string | null; now: number },
  windows: HoldBackWindows = DEFAULT_HOLD_BACK_WINDOWS,
): boolean {
  if (roomId === null) return true;
  return (
    sameProductPendingFor(
      { id, roomId, ...timing },
      waitingReadings(undecided),
      timing.now,
      windows,
    ) !== false
  );
}

/**
 * The sentence for a reading of a product the camera said is not on the room's
 * list, or null for any other reading. A setup or stock check that blocks the
 * reading keeps its own sentence: that is the thing to do first.
 */
export function notOnListQuestion(review: PendingInferenceReview): string | null {
  if (review.catalogStatus !== 'not_on_list' || review.guidance?.blocksApproval) return null;
  const room = review.roomName?.trim() ? `${review.roomName.trim()}’s` : 'this room’s';
  return `${cameraLabelOf(review) ?? 'This product'} isn’t on ${room} list.`;
}

function labelWords(value: string): Set<string> {
  return new Set(
    value
      .normalize('NFKC')
      .toLowerCase()
      .match(/[a-z0-9%]+/g) ?? [],
  );
}

/**
 * The room's items ordered by how much of each name the camera's label shares
 * (the share of all words in either, so "Total Care Mouthwash" beats "Total Care
 * Alcohol Free Mouthwash" for a label read as "Total Care"). The caller's order
 * breaks ties, so an alphabetical list stays alphabetical below the matches.
 * Nothing is chosen for the person: this is only where to look first.
 */
export function rankItemsByCameraLabel<T extends { name: string }>(items: T[], label: string): T[] {
  const read = labelWords(label);
  if (read.size === 0) return items;
  const share = (name: string) => {
    const words = labelWords(name);
    const shared = [...words].filter((word) => read.has(word)).length;
    return shared === 0 ? 0 : shared / (words.size + read.size - shared);
  };
  return items
    .map((item, index) => ({ item, index, score: share(item.name) }))
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map(({ item }) => item);
}

/** A room item as the review card knows it: enough to name it and read its unit. */
export interface CardItem {
  id: string;
  name: string;
  /** The unit its count is in: the room unit when set, else the shared product's. */
  unit?: string | null;
  /** When the room row was created; null when unknown. */
  createdAt?: string | null;
  /** The count on hand now; null when unknown. */
  quantityOnHand?: number | null;
}

/**
 * What to say when the gate held back the camera's own choice only because the
 * units differ (`unit_mismatch`), or null for any other card:
 *   - `count_in_package`: the item is counted one at a time and the camera
 *     counted a package. The person may say they are the same thing, once
 *     ("Count Soap in bottles"), which changes no count; the next reading of the
 *     item can then be a one-tap.
 *   - `counted_in_other_unit`: the item is counted in cases, packs or another
 *     package. A case is not a bottle, so nothing is offered; the change has to
 *     be entered in the item's own unit.
 * Null once the item's unit and the camera's package are the same unit (after a
 * person switched it), and whenever something blocks the card.
 */
export type UnitAdvice<T extends CardItem = CardItem> =
  | { kind: 'count_in_package'; item: T; packageType: string }
  | { kind: 'counted_in_other_unit'; item: T; unit: string; packageType: string };

export function unitAdvice<T extends CardItem>(
  review: PendingInferenceReview,
  items: readonly T[],
): UnitAdvice<T> | null {
  if (review.catalogStampReason !== 'unit_mismatch' || !review.catalogChoiceId) return null;
  if (!review.cameraProduct || review.issues.length > 0 || review.guidance?.blocksApproval) {
    return null;
  }
  const choice = review.catalogChoiceId.toLowerCase();
  const item = items.find((candidate) => candidate.id.toLowerCase() === choice);
  const unit = item?.unit?.trim();
  if (!item || !unit) return null;
  const packageType = review.cameraProduct.packageType;
  if (cameraUnitKey(unit) === cameraUnitKey(packageType)) return null;
  if (isOneToOneUnit(unit) && !isOneToOneUnit(packageType)) {
    return { kind: 'count_in_package', item, packageType };
  }
  return { kind: 'counted_in_other_unit', item, unit, packageType };
}

/**
 * True when a picked item's count is in another unit than the camera's package
 * and is not one at a time either (a case, a pack): the camera's count cannot be
 * applied to it as it is, so the person enters the change in the item's unit.
 */
export function countsInOtherPackage(
  item: Pick<CardItem, 'unit'>,
  packageType: string | null | undefined,
  options: { packageUnknown?: boolean } = {},
): boolean {
  const unit = item.unit?.trim();
  if (!unit) return false;
  // A camera hint that named no package: its count is of things one at a time,
  // so it cannot stand for an item counted in cases or packs either.
  if (!packageType) return options.packageUnknown === true && !isOneToOneUnit(unit);
  return !isOneToOneUnit(unit) && cameraUnitKey(unit) !== cameraUnitKey(packageType);
}

/** The longest name the add takes (`add_camera_reading_to_room`). */
export const ADD_NAME_MAX = 200;

/** The camera's own words for a new room item, at most ADD_NAME_MAX characters. */
export function addNamePrefill(product: CameraProduct): string {
  const join = (parts: string[]) => parts.filter(Boolean).join(' ');
  const full = join([product.brand, product.name, product.variant, product.size]);
  if (full.length <= ADD_NAME_MAX) return full;
  const withoutVariant = join([product.brand, product.name, product.size]);
  if (withoutVariant.length <= ADD_NAME_MAX) return withoutVariant;
  return join([product.brand, product.name]).slice(0, ADD_NAME_MAX).trim();
}

/**
 * What the add asks the person, from what the camera saw (2026-10-12: "if it
 * sees I am adding inventory through the camera it should add it"):
 *   - `confirm_added`: the camera saw `shelfCount` go on the shelf of a product the
 *     room's list does not have, so those are what is on the shelf now. One tap
 *     adds the product with that count; the count and the name can still be changed.
 *   - `count_left`: the camera saw some taken. The product was on the shelf
 *     untracked, so no reading can say how many are left: that one number is asked.
 *   - `count_on_shelf`: anything else (adding as a second choice, a reading whose
 *     direction or count is in doubt, or one with another reading of the product
 *     still waiting in the room): the name and the count on the shelf now.
 * Each is the same add (`add_camera_reading_to_room`): the count written is the one
 * the person confirmed, and the camera's change is never applied on top of it.
 *
 * The first two stand only for the one reading of the product still waiting
 * (`sameProductPending === false`): no untied waiting or recent gate-pending
 * reading, no receipt still settling, and no tied reading in the same burst.
 * A room item created after the reading also requires a typed shelf count.
 * An approval refuses any reading made before
 * the item was added (`lib/review/decide.ts`), because the added count is meant to
 * include it. A typed shelf count does; one reach's own count does not. So when
 * one product was stocked over two reaches, a one tap on either card would write
 * that reach alone and leave the other one unappliable: the shelf count is asked.
 */
export type AddFromReadingAsk = 'confirm_added' | 'count_left' | 'count_on_shelf';

/**
 * The one-step add a card offers: the product the camera read, added to the
 * reading's room with the count on the shelf now, or null where it does not
 * apply (no camera product, no room, a blocked card, a reading of several
 * changes, one already naming a room item, or one whose suggestion the gate kept,
 * which is a one-tap instead). It leads the card when the camera said the product
 * is not on the list, unless an item of the room has the very name the camera
 * read: then picking that item comes first (`sameNameItemId`). A newly created
 * room item holds the one tap back regardless of its name (`addedSince`).
 */
export interface AddFromReadingOffer {
  name: string;
  packageType: string;
  primary: boolean;
  sameNameItemId: string | null;
  ask: AddFromReadingAsk;
  /** The count the one tap writes (`confirm_added`), else null. */
  shelfCount: number | null;
  /** Web-only: any room item added after this reading, regardless of its name. */
  addedSince: { id: string; name: string }[];
}

/**
 * Which way the camera's one change went, when the reading says it the same way
 * twice: its own direction agrees with the stored sign, and the workflow's stated
 * direction does not contradict that sign. Null when the direction is in doubt.
 */
function statedDirection(
  review: PendingInferenceReview,
  delta: ReviewDelta,
): ReviewDirection | null {
  if (delta.directionConflict) return null;
  const { direction } = displayOf(delta);
  return review.reviewContext?.direction === direction ? direction : null;
}

/**
 * How many packages the camera saw go on the shelf, when that count is one the add
 * may write unseen: the stored change and the reading agree on it, it is a count a
 * camera change may carry, and it is in the package the add takes as the unit.
 */
function statedCount(
  review: PendingInferenceReview,
  delta: ReviewDelta,
  packageType: string,
): number | null {
  if (review.countUnchecked) return null;
  const { magnitude } = displayOf(delta);
  if (review.reviewContext?.quantity !== magnitude) return null;
  if (!Number.isSafeInteger(magnitude) || magnitude < 1) return null;
  if (magnitude > MAX_INFERENCE_DELTA_QUANTITY) return null;
  const unit = delta.unitName?.trim().toLowerCase();
  return unit && unit !== packageType.trim().toLowerCase() ? null : magnitude;
}

export function addFromReadingOffer(
  review: PendingInferenceReview,
  items: readonly CardItem[] = [],
): AddFromReadingOffer | null {
  const product = review.cameraProduct;
  if (!product || !review.roomId) return null;
  if (review.issues.length > 0 || review.guidance?.blocksApproval) return null;
  if (review.deltas.length !== 1) return null;
  const delta = review.deltas[0]!;
  if (delta.inventoryItemId !== null || delta.suggestedInventoryItemId !== null) return null;
  const name = addNamePrefill(product);
  const read = cameraProductText(name);
  const sameName = items.find((item) => cameraProductText(item.name) === read) ?? null;
  const addedSince = items
    .filter((item) => itemAddedAfterReading(review, item))
    .map(({ id, name }) => ({ id, name }));
  const primary =
    review.catalogStatus === 'not_on_list' && sameName === null && addedSince.length === 0;
  // Only the add that leads the card, for the one reading of the product still
  // waiting, is shaped by what the camera saw; anything else keeps the name and
  // the count on the shelf.
  const direction =
    primary && review.sameProductPending === false ? statedDirection(review, delta) : null;
  const shelfCount = direction === 'add' ? statedCount(review, delta, product.packageType) : null;
  return {
    name,
    packageType: product.packageType,
    primary,
    sameNameItemId: sameName?.id ?? null,
    addedSince,
    ask:
      shelfCount !== null
        ? 'confirm_added'
        : direction === 'remove'
          ? 'count_left'
          : 'count_on_shelf',
    shelfCount,
  };
}

export function addedSinceQuestion(
  review: PendingInferenceReview,
  offer: AddFromReadingOffer | null,
  closeAnswer = 'choose Nothing changed',
): string | null {
  if (!offer?.addedSince.length) return null;
  const first = offer.addedSince[0]!.name;
  const more = offer.addedSince.length - 1;
  const room = review.roomName?.trim() ? review.roomName.trim() : 'this room';
  return `You added ${first}${more > 0 ? ` and ${more} more` : ''} to ${room} after the camera saw this. If it is the same product, its count already includes it — ${closeAnswer}.`;
}

/**
 * True when a room item was created after the camera saw this change: its count
 * was typed by a person who could already see the result, so applying the camera's
 * change to it again would count it twice. The reading's time is the earlier of
 * the Helper's capture time and the cloud's receipt, so a Helper clock running
 * fast can only cause an extra warning, never a missed one.
 */
export function itemAddedAfterReading(
  review: Pick<PendingInferenceReview, 'capturedAt' | 'receivedAt'>,
  item: Pick<CardItem, 'createdAt'>,
): boolean {
  const created = item.createdAt ? Date.parse(item.createdAt) : Number.NaN;
  const times = [review.capturedAt, review.receivedAt]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  if (!Number.isFinite(created) || times.length === 0) return false;
  return created > Math.min(...times);
}

function resolveLabel(delta: InferenceDelta): string {
  const name = (delta.class_name ?? '').trim();
  return name.length > 0 ? name : FALLBACK_LABEL;
}

/**
 * Describe a multi-unit package for the review UI, or null when there is
 * nothing worth saying. `quantity` stays the package count everywhere else, so
 * this explains what ONE package contains.
 */
export function describePackaging(delta: InferenceDelta): string | null {
  const per = delta.units_per_package;
  const pack = (delta.package_type ?? '').trim();
  if (!pack || typeof per !== 'number' || !Number.isFinite(per) || per <= 1) return null;
  const unit = (delta.unit_name ?? '').trim() || 'units';
  return `1 ${pack} = ${per} ${unit}`;
}

function toReviewDelta(delta: InferenceDelta, fallbackIndex: number): ReviewDelta | null {
  if (typeof delta.quantity !== 'number' || !Number.isFinite(delta.quantity)) return null;
  // A zero-quantity delta can never move stock — showing it would ask the
  // reviewer to approve a no-op.
  if (delta.quantity === 0) return null;

  const itemId = delta.inventory_item_id ?? null;
  return {
    sourceIndex:
      typeof delta.source_index === 'number' &&
      Number.isSafeInteger(delta.source_index) &&
      delta.source_index >= 0
        ? delta.source_index
        : fallbackIndex,
    inventoryItemId: itemId,
    suggestedInventoryItemId: delta.suggested_inventory_item_id ?? null,
    label: resolveLabel(delta),
    signedQuantity: delta.quantity,
    directionConflict: hasDirectionConflict(delta),
    confidence: clampConfidence(delta.confidence),
    unitName: (delta.unit_name ?? '').trim() || null,
    packaging: describePackaging(delta),
    matchScore: typeof delta.match_score === 'number' ? delta.match_score : null,
    ambiguous: delta.match_ambiguous === true,
    needsItemChoice: itemId === null,
  };
}

/**
 * Shape raw `inference_results` rows into review cards, oldest-first: the order
 * things happened and the order the database approves one item's readings in.
 *
 * Per-delta tolerant: one malformed entry is skipped rather than discarding the
 * whole result, mirroring the agent-side parsers. A result left with no usable
 * delta is dropped entirely — an empty card is not something to review.
 *
 * No photo, no review item (PM-457): a card is only built when the row carries
 * BOTH its durable evidence path and a ready-to-render URL (minted by the IO
 * read). A reviewer must never be asked to approve a change they cannot see, so
 * a photo-less row is refused here even if a caller forgets to filter it.
 *
 * `undecided` is every reading still waiting in the rooms of `rows` (the rows
 * themselves may be among them), which sets each card's `sameProductPending`. A
 * caller that cannot vouch for the whole list leaves it null, and no card then
 * offers the one-tap add.
 *
 * `holds` is `camera_review_holds` by reading id; a reading absent from it
 * carries none.
 */
export function buildPendingInferenceReviews(
  rows: InferenceResultRow[],
  now = Date.now(),
  undecided: readonly UndecidedReading[] | null = null,
  holds: ReadonlyMap<string, ReviewHold[]> | null = null,
): PendingInferenceReview[] {
  const waiting = waitingReadings(undecided);
  const reviews: PendingInferenceReview[] = [];
  for (const row of rows) {
    const raw = Array.isArray(row.pending_deltas) ? row.pending_deltas : [];
    if (
      !shouldSurfaceInferenceReview({
        summary: row.summary,
        pendingDeltas: raw,
        thumbnailPath: row.thumbnail_path,
      })
    ) {
      continue;
    }
    // Imagery-era rows must carry their evidence photo end to end; a
    // text-contract row (PM-449) never had one and surfaces on its content.
    if (!isTextContractResult(row.summary) && (!row.thumbnail_url || !row.thumbnail_path)) {
      continue;
    }
    const activityNote = extractActivityNote(row.summary);
    const guidance = inferenceReviewGuidance(row.summary);
    const reviewContext = extractTextReviewContext(row.summary);
    const measured = quantityEvidenceSchema.safeParse(
      isRecord(row.summary) ? row.summary.quantity_evidence : undefined,
    );
    const quantityEvidence = measured.success ? measured.data : null;
    const deltas: ReviewDelta[] = [];
    const issues: string[] = [];
    if (guidance?.blocksApproval) issues.push(`${guidance.message} ${guidance.action}.`);
    if (!row.room_id) {
      issues.push(
        'The room captured with this detection is no longer available. Reject it to keep inventory safe.',
      );
    }
    for (const [index, entry] of raw.entries()) {
      if (entry === null || typeof entry !== 'object') {
        issues.push('The camera returned an unreadable item. Reject this detection and try again.');
        continue;
      }
      const delta = entry as InferenceDelta;
      if (typeof delta.quantity !== 'number' || !Number.isFinite(delta.quantity)) {
        issues.push('An item has an invalid quantity and cannot be approved.');
        continue;
      }
      if (delta.quantity === 0) {
        // A genuine action-unknown row uses a zero sentinel to remain behind
        // the database confidence gate. The note is the decision; a zero stock
        // line itself is never rendered.
        if (!activityNote) {
          issues.push('An item has a zero quantity and cannot update inventory.');
        }
        continue;
      }
      const shaped = toReviewDelta(delta, index);
      if (shaped && raw.length === 1 && quantityEvidence?.kind === 'beverage_pack') {
        shaped.packaging = `${quantityEvidence.packages_moved} ${pluralizeUnit('pack', quantityEvidence.packages_moved)} = ${Math.abs(shaped.signedQuantity)} ${pluralizeUnit(shaped.unitName, Math.abs(shaped.signedQuantity))}`;
      }
      if (shaped !== null) deltas.push(shaped);
    }
    // Only a change aimed at an item already in the room is refused: the count
    // already holds it. A product the room never listed can still be added.
    if (row.room_id && predatesStartingStock(row) && aimsAtRoomItem(deltas, row.summary)) {
      issues.push(PREDATES_STARTING_STOCK);
    }
    if (deltas.length === 0 && issues.length === 0 && !activityNote && !reviewContext) {
      issues.push('No inventory changes were included. Reject this detection and try again.');
    }
    const pairs = row.local_evidence_pairs ?? 0;
    // The Helper retains selected crops for at most seven days (and may prune
    // sooner at its 400-event cap). An old text question does not promise pixels.
    const captureAge = now - Date.parse(row.captured_at);
    const localEvidence =
      pairs > 0 &&
      row.agent_ref &&
      row.agent_request_id &&
      captureAge >= 0 &&
      captureAge < 7 * 24 * 60 * 60 * 1000
        ? { agentId: row.agent_ref, requestId: row.agent_request_id, pairs }
        : null;
    const holdTarget = {
      id: row.id,
      roomId: row.room_id,
      capturedAt: row.captured_at,
      receivedAt: row.created_at ?? null,
    };
    reviews.push({
      resultId: row.id,
      cameraId: row.camera_id,
      cameraLabel: row.camera_label?.trim() ? row.camera_label.trim() : 'Camera',
      roomId: row.room_id,
      roomName: row.room_name,
      capturedAt: row.captured_at,
      thumbnailUrl: row.thumbnail_url,
      thumbnailPath: row.thumbnail_path,
      deltas,
      issues,
      activityNote,
      localEvidence,
      reviewContext,
      guidance,
      quantityEvidence,
      countUnchecked: isSemanticProductSummary(row.summary) && !measured.success,
      unidentified: isUnidentifiedObservation({ summary: row.summary, pendingDeltas: raw }),
      catalogStatus: extractCatalogStatus(row.summary),
      cameraProduct: extractCameraProduct(row.summary),
      catalogChoiceId: extractCatalogChoiceId(row.summary),
      catalogStampReason: extractCatalogStampReason(row.summary),
      receivedAt: row.created_at ?? null,
      sameProductPending: sameProductPendingFor(holdTarget, waiting, now),
      oneTapSettlesAt: oneTapSettlesAt(holdTarget, waiting, now),
      holds: holds?.get(row.id) ?? [],
    });
  }
  reviews.sort((a, b) => {
    const order = Date.parse(a.capturedAt) - Date.parse(b.capturedAt);
    return order !== 0 && Number.isFinite(order) ? order : a.resultId.localeCompare(b.resultId);
  });
  return reviews;
}
