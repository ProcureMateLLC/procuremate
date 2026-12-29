/**
 * Pure routing policy for Camera Helper results.
 *
 * The helper reports observations; the cloud decides whether an observation is
 * an inventory write, an informational event, or a decision that genuinely
 * needs a person. Keeping that decision here prevents the ingest route, camera
 * hub badge, and inventory queue from inventing three different definitions of
 * "needs review".
 */

const TEXT_RESULT_CONTRACTS = ['text-v1', 'semantic-v1'];

/** All review surfaces read the same bounded, oldest-first backlog. */
export const PENDING_INFERENCE_READ_LIMIT = 1000;

/** Text questions persist until decided. Only image-backed rows expire with their images. */
export function inferenceReviewSourceFilter(imageCutoffIso: string): string {
  return `summary->>contract.in.(${TEXT_RESULT_CONTRACTS.join(',')}),and(thumbnail_path.not.is.null,created_at.gte.${imageCutoffIso})`;
}

export interface RoutedInferenceDelta {
  inventory_item_id?: string | null;
  class_name?: string;
  quantity: number;
  confidence: number;
  user_confirmed?: boolean;
  machine_corroborated?: boolean;
  event_evidence_verified?: boolean;
  quantity_basis?: 'base_units' | 'package_count' | 'unknown';
  unit_name?: string | null;
  package_type?: string | null;
  units_per_package?: number | null;
  total_units?: number | null;
  inventory_delta_direction?: 'add' | 'remove' | 'observe' | 'unknown' | 'none';
}

export type AgentResultKind =
  'inventory_change' | 'no_change' | 'rearranged' | 'unresolved_activity';

export interface RoutedAgentResult {
  kind: AgentResultKind;
  summary: Record<string, unknown>;
  deltas: RoutedInferenceDelta[];
  /** True only when the result represents a decision a person can make. */
  decisionRequired: boolean;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function eventType(summary: Record<string, unknown>): string {
  return text(summary.event_type).toLowerCase();
}

function displayText(summary: Record<string, unknown>): string {
  return text(summary.display_text).toLowerCase();
}

/**
 * v0.1.16 and older intentionally sent count-unchanged activity as an
 * `ambiguous_activity` zero delta. That made the database gate do exactly what
 * it should do with an unusable delta: send it to review. Recognize that legacy
 * shape so an old helper cannot refill the queue after the web fix ships.
 */
export function isRoutineNoChange(
  summary: Record<string, unknown>,
  deltas: readonly { quantity?: unknown }[],
): boolean {
  if (eventType(summary) === 'no_change') return true;
  return (
    eventType(summary) === 'ambiguous_activity' &&
    deltas.length > 0 &&
    deltas.every((delta) => delta.quantity === 0) &&
    displayText(summary).includes('count unchanged')
  );
}

export function isRearrangedObservation(summary: Record<string, unknown>): boolean {
  if (eventType(summary) === 'rearranged') return true;
  return (
    eventType(summary) === 'shelf_change' &&
    text(summary.direction).toLowerCase() === 'none' &&
    displayText(summary).includes('rearranged')
  );
}

function unresolvedSentinel(summary: Record<string, unknown>): RoutedInferenceDelta {
  const subject = text(summary.subject) || 'Unidentified shelf activity';
  return {
    inventory_item_id: null,
    class_name: subject,
    quantity: 0,
    confidence: 0,
    user_confirmed: false,
    machine_corroborated: false,
    event_evidence_verified: false,
    quantity_basis: 'unknown',
    inventory_delta_direction: 'none',
  };
}

/** Normalize new and legacy helper payloads before they reach the DB gate. */
export function routeAgentResult(
  summary: Record<string, unknown>,
  deltas: RoutedInferenceDelta[],
): RoutedAgentResult {
  if (isRoutineNoChange(summary, deltas)) {
    return {
      kind: 'no_change',
      decisionRequired: false,
      summary: {
        ...summary,
        event_type: 'no_change',
        direction: 'none',
        needs_backend_correlation: false,
      },
      // A no-change observation is telemetry, not a proposed inventory write.
      deltas: [],
    };
  }

  if (isRearrangedObservation(summary)) {
    return {
      kind: 'rearranged',
      decisionRequired: false,
      summary: {
        ...summary,
        event_type: 'rearranged',
        direction: 'none',
        needs_backend_correlation: false,
      },
      deltas: [],
    };
  }

  const type = eventType(summary);
  if (type === 'ambiguous_activity' || type === 'unresolved_activity') {
    return {
      kind: 'unresolved_activity',
      decisionRequired: true,
      summary: {
        ...summary,
        event_type: 'unresolved_activity',
        review_reason: 'action_unknown',
        needs_backend_correlation: true,
      },
      // An unresolved event has no safe inventory delta, but it still needs one
      // DB-gate entry so it remains a reviewable exception instead of being
      // auto-approved as an empty array. The UI never offers to apply this zero
      // sentinel; it offers dismissal or an explicit human statement naming the
      // room item, direction and quantity through the guarded review writer.
      deltas: deltas.length > 0 ? deltas : [unresolvedSentinel(summary)],
    };
  }

  return {
    kind: 'inventory_change',
    decisionRequired: false,
    summary,
    deltas,
  };
}

/** The shape the confidence gate leaves in `pending_deltas` after catalog matching. */
interface GatedDelta {
  quantity?: unknown;
  inventory_item_id?: unknown;
  suggested_inventory_item_id?: unknown;
  matched?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasCatalogCandidate(delta: GatedDelta): boolean {
  return (
    (typeof delta.inventory_item_id === 'string' && delta.inventory_item_id.length > 0) ||
    (typeof delta.suggested_inventory_item_id === 'string' &&
      delta.suggested_inventory_item_id.length > 0) ||
    delta.matched === true
  );
}

/**
 * A shelf change the camera described but the catalog could not place at all.
 *
 * `apply_inference_result` sends text-v1/legacy deltas through the validated
 * core's `match_inventory_item` (exact → alias/canonical → similarity), which
 * stamps `matched` / `suggested_inventory_item_id` when it finds a candidate.
 * semantic-v1 rows are matched inside `apply_semantic_camera_result` by
 * catalog_selection or exact identifier/name/alias and never carry `matched`.
 * A result where NO non-zero delta earned a candidate is therefore
 * not a decision about tracked stock — it is the camera seeing a bed, a phone,
 * a hand, or a product nobody has added to that room. Asking a person to
 * "review" it offers no action that changes inventory, so it is kept as
 * history and surfaced as one plain note on the camera row instead.
 *
 * Scoped to the helper's explicit `shelf_change` results: the unresolved-activity
 * sentinel is deliberately unmatched and routed separately above, and anything
 * without a recognisable event type fails open into the queue.
 */
export function isUnrecognizedChange(summary: unknown, deltas: unknown[] | null): boolean {
  if (!isRecord(summary) || eventType(summary) !== 'shelf_change') return false;
  const stockDeltas = (Array.isArray(deltas) ? deltas : []).filter(
    (delta): delta is GatedDelta =>
      isRecord(delta) && typeof delta.quantity === 'number' && delta.quantity !== 0,
  );
  if (stockDeltas.length === 0) return false;
  return stockDeltas.every((delta) => !hasCatalogCandidate(delta));
}

/**
 * Content half of the queue predicate: is this observation something a person
 * can act on at all? Existing routine-check rows may remain `needs_review` in
 * storage, but they no longer count as user decisions. Readers whose query
 * already excludes photo-less rows use this directly; everyone else goes
 * through `shouldSurfaceInferenceReview`.
 */
export function isReviewableInferenceContent(input: {
  summary: unknown;
  pendingDeltas: unknown[] | null;
}): boolean {
  const summary = isRecord(input.summary) ? input.summary : {};
  const deltas = Array.isArray(input.pendingDeltas) ? input.pendingDeltas : [];
  if (isRoutineNoChange(summary, deltas as { quantity?: unknown }[])) return false;
  if (isRearrangedObservation(summary)) return false;
  if (isUnrecognizedChange(summary, deltas)) return false;
  return true;
}

/**
 * A result delivered over the PM-449 text results contract. These rows carry no
 * photo — the results route accepts text only, and any clips sent for cloud
 * identification travel on a separate agent route — so the question they pose
 * ("someone took something; what was it?") is answered from the room's own
 * items, not from an image.
 */
export function isTextContractResult(summary: unknown): boolean {
  return isRecord(summary) && TEXT_RESULT_CONTRACTS.includes(text(summary.contract));
}

function hasItemId(value: unknown): boolean {
  return typeof value === 'string' && value.length > 0;
}

/**
 * A grab the camera could not identify — what a bad angle or bad lighting
 * produces, and the only thing the review screen's "keeps seeing grabs it
 * cannot identify" note may count. Either the helper said it could not tell
 * what happened (an unresolved or action-unknown observation), or the row
 * names no product and the gate attached no room item to any change.
 *
 * A reading that names its product and is only waiting for a person — every
 * `semantic_policy_not_accepted` row while automatic counts stay off — is the
 * camera working, even when the gate withheld a suggestion.
 */
export function isUnidentifiedObservation(input: {
  summary: unknown;
  pendingDeltas: unknown[] | null;
}): boolean {
  const summary = isRecord(input.summary) ? input.summary : {};
  const type = eventType(summary);
  if (type === 'unresolved_activity' || type === 'ambiguous_activity') return true;
  if (text(summary.review_reason) === 'action_unknown') return true;
  const review = isRecord(summary.review) ? summary.review : {};
  if (isTextContractResult(summary) && text(review.item_name) !== '') return false;
  const deltas = Array.isArray(input.pendingDeltas) ? input.pendingDeltas : [];
  return !deltas.some(
    (delta) =>
      isRecord(delta) &&
      (hasItemId(delta.inventory_item_id) || hasItemId(delta.suggested_inventory_item_id)),
  );
}

/**
 * Full queue predicate. For imagery-era rows `thumbnailPath` is required
 * (PM-457): those results described what a photo showed, so reviewing one
 * without its photo is guessing into the authoritative counts, and legacy
 * photo-less rows stay hidden on every surface. A text-contract row (PM-449)
 * is different in kind — it never had a photo, and the decision it asks for
 * is picking an item from the room, so it surfaces on its content alone.
 */
export function shouldSurfaceInferenceReview(input: {
  summary: unknown;
  pendingDeltas: unknown[] | null;
  thumbnailPath: string | null;
}): boolean {
  if (!input.thumbnailPath && !isTextContractResult(input.summary)) return false;
  return isReviewableInferenceContent(input);
}
