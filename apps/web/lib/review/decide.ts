/**
 * One camera review decision, executed through the web's own writes.
 *
 * One implementation shared by the handheld
 * (`POST /api/mobile/review/[source]/[id]`), the web review screen's reject
 * (`POST /api/inference-results/[id]/review` and
 * `POST /api/camera-events/[id]/review`), and Argus's
 * `dismiss-camera-review`. It was written for the phone and lived under
 * `lib/mobile/`, but nothing about it is the phone's — so it moved here rather
 * than growing a second, drifting copy for chat.
 *
 * Nothing here decides anything the web does not already decide: an
 * inference-result decision is the two gated RPCs `/api/inference-results/[id]/review`
 * calls (`reject_inference_result`, `approve_inference_result_items`), and a
 * webcam approve is `acceptVisionDetection` — the same wrapper
 * `/api/camera-events/[id]/review` uses. Webcam rejection is gated on
 * `vision.accept` and conditioned on
 * `status = 'needs_review'`, so a retried reject (a lost response, a double tap —
 * decisions never enter the phone's capture queue, the client forwards them
 * directly) reads as "already reviewed" instead of overwriting a colleague's
 * decision. Both web and phone use that same guarded transition.
 *
 * All calls go through the caller's cookie/bearer-bound RLS client, never the
 * service role: the RPCs check `auth.uid()` themselves, so a service-role client
 * would make their capability gates meaningless.
 *
 * `kind: 'not_found'` is RESERVED and no branch of `decideReview` throws it, on
 * purpose. A missing or cross-org `camera_event` id matches zero rows on the
 * guarded reject and so reads as `already_reviewed` — deliberately, because
 * answering "no such record" for an id that exists in another org would be an
 * existence oracle across tenants. WS5-D7 applies the same answer to the exact
 * inference refusal `forbidden: result not in org`, including missing/foreign
 * IDs and a NULL-organization race, superseding the 20260722123100 distinction.
 * Capability refusals keep their 403. The add-from-reading command does
 * answer 404 for a reading its session cannot read, with its own error type:
 * RLS hides a missing and another organization's reading alike, so that is no
 * oracle either.
 *
 * One check here is the web's own, not an RPC's: an approval may not put a
 * camera change on a room item created after the camera saw it
 * (`itemsAddedAfterReading`). Whoever created that item typed a count that
 * already includes the change; applying it again counts it twice. It sits in
 * this seam so the web card and the phone, which shares it, refuse alike.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type {
  MobileReviewDecision,
  MobileReviewDecisionReceipt,
  MobileReviewSource,
} from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import { hasCapability } from '@/lib/auth/capabilities';
import { acceptVisionDetection } from '@/lib/inventory/writes';
import { logger } from '@/lib/logger';
import {
  EARLIER_READING_FIRST,
  PREDATES_STARTING_STOCK,
  REMOVAL_EXCEEDS_STOCK,
  SUPERSEDED_BY_COUNT,
} from '@/lib/review/guidance';
import { scheduleReleaseHeld } from '@/lib/review/release-held';

/**
 * The one message `approve_inference_result_items` / `reject_inference_result`
 * raise for a double-submit. Match EXACTLY, never by substring. WS5-D7 also
 * maps the exact not-in-org message to this answer, superseding 20260722123100
 * for that one refusal; other permission failures remain distinct.
 */
const ALREADY_REVIEWED_MESSAGE = 'conflict: result not awaiting review';

/**
 * The RPCs' other refusals, restated as what the person on the phone should
 * do next. This is the ONE place a refusal's wording is read — the phone
 * relays `error.message` and never parses it; the web card matches only the
 * shared `REMOVAL_EXCEEDS_STOCK` sentence, to link the item whose count needs
 * correcting.
 * Keyed by the exact lowercased
 * message, like `ALREADY_REVIEWED_MESSAGE` and for the same reason; the
 * `conflict:` prefix is kept on the rewrite so `fromRpcError`'s prefix table
 * still decides the status and code (409 `conflict`) and the phone's conflict
 * handling is unchanged. A message not in the table passes through as-is.
 */
const PLAIN_REFUSALS: ReadonlyMap<string, string> = new Map([
  ['conflict: earlier camera movement needs review', `conflict: ${EARLIER_READING_FIRST}`],
  ['conflict: stock changed after camera observation', `conflict: ${SUPERSEDED_BY_COUNT}`],
  // Since 20261018190000 only an automatic write meets this; a person's
  // approval applies the movement to the room's count.
  [
    'conflict: camera starting count differs from stock',
    'conflict: The camera’s starting count differs from inventory. Check the current shelf count and dismiss this observation instead of adding it again.',
  ],
  [
    'conflict: camera review requires setup or a current stock check',
    'conflict: Check the camera setup or the current stock before making a correction. This observation cannot change counts.',
  ],
  ['conflict: removal exceeds quantity on hand', `conflict: ${REMOVAL_EXCEEDS_STOCK}`],
  // The room was counted after the camera saw this; the card says the same
  // before the tap (`predatesStartingStock`).
  ['conflict: movement predates starting stock', `conflict: ${PREDATES_STARTING_STOCK}`],
  [
    'conflict: opposing changes for one inventory item',
    'conflict: This record adds and removes the same item, so it cannot be applied as one change. Say nothing changed to close it.',
  ],
  [
    'conflict: result source camera unavailable',
    'conflict: That camera was removed. Say nothing changed to close this.',
  ],
  [
    'conflict: result source room unavailable',
    'conflict: That room was removed. Say nothing changed to close this.',
  ],
]);

/** Signed: negative is stock leaving. Bounded by the same limit agent ingest uses. */
const quantitySchema = z
  .number()
  .int()
  .min(-MAX_INFERENCE_DELTA_QUANTITY)
  .max(MAX_INFERENCE_DELTA_QUANTITY)
  .refine((n) => n !== 0, 'quantity must be non-zero');

const approveItemSchema = z
  .object({
    // null means the reviewer named an item the camera missed; an existing
    // detection keeps its immutable source index so the RPC can validate it.
    source_index: z.number().int().nonnegative().max(499).nullable(),
    inventory_item_id: z.string().uuid(),
    quantity: quantitySchema,
  })
  .strict();

const detectionSchema = z
  .object({
    inventory_item_id: z.string().uuid(),
    // The SAME bound as an inference approval, and the database is NOT a
    // backstop here: `accept_vision_detection` casts `(v_d->>'quantity')::integer`
    // and `apply_inventory_change_v2` only checks `p_delta != 0`, so an
    // unbounded schema would let the phone apply a delta up to int4 max — and
    // anything past it raises 22003, which `fromRpcError` would page as a 500
    // for a client-supplied value. The clamp has to live here.
    quantity: quantitySchema,
    confidence: z.number().min(0).max(1),
    // A handheld approve is a person tapping approve, by definition. The literal
    // makes an unconfirmed detection unrepresentable rather than merely unlikely.
    user_confirmed: z.literal(true),
  })
  .strict();

/**
 * `.strict()` at every level: the phone and the server ship together, so an
 * unrecognised key is a client sending something nobody reads — a bug to fail
 * loudly on, not to drop silently into a jsonb payload.
 *
 * The explicit `z.ZodType<MobileReviewDecision>` annotation makes the
 * contract check BIDIRECTIONAL: a schema that is narrower than the contract
 * (a dropped variant) or wider than it (an extra one) fails typecheck here,
 * not only where the parsed value is passed on.
 */
export const reviewDecisionSchema: z.ZodType<MobileReviewDecision> = z.discriminatedUnion(
  'action',
  [
    z.object({ action: z.literal('reject') }).strict(),
    z
      .object({
        action: z.literal('approve_items'),
        items: z.array(approveItemSchema).min(1).max(500),
      })
      .strict(),
    z
      .object({
        action: z.literal('approve'),
        detections: z.array(detectionSchema).min(1).max(500),
      })
      .strict(),
  ],
);

export type ReviewDecisionErrorKind =
  'already_reviewed' | 'forbidden' | 'not_found' | 'invalid' | 'rpc';

/**
 * Every refusal this seam can produce, named so the route maps it to a status
 * without re-parsing messages. `rpc` keeps the raw, prefixed RPC message so the
 * route can hand it to `fromRpcError` — the one prefix table — rather than this
 * module growing a second, drifting copy of that mapping.
 */
export class ReviewDecisionError extends Error {
  readonly kind: ReviewDecisionErrorKind;

  constructor(kind: ReviewDecisionErrorKind, message: string) {
    super(message);
    this.name = 'ReviewDecisionError';
    this.kind = kind;
  }
}

type ReviewClient = SupabaseClient<Database>;

interface DecideInput {
  organizationId: string;
  userId: string;
  source: MobileReviewSource;
  id: string;
  decision: MobileReviewDecision;
}

/**
 * An RPC's refusal as a `ReviewDecisionError`: the double-submit message as
 * `already_reviewed`, the rest rewritten through `PLAIN_REFUSALS` with their
 * prefix kept. Shared with the add-from-reading command so a refusal reads the
 * same whichever review action met it.
 */
export function rpcRefusal(error: { message?: string | null }): ReviewDecisionError {
  const raw = (error.message ?? '').trim();
  const lower = raw.toLowerCase();
  if (lower === 'forbidden: result not in org') {
    logger.warn(
      'review rpc refused a reading outside the session organization; answered as already reviewed',
      { subsystem: 'web:review' },
    );
    return new ReviewDecisionError('already_reviewed', 'Already reviewed');
  }
  if (lower === ALREADY_REVIEWED_MESSAGE) {
    return new ReviewDecisionError('already_reviewed', 'Already reviewed');
  }
  return new ReviewDecisionError('rpc', PLAIN_REFUSALS.get(lower) ?? (raw || 'rpc error'));
}

/**
 * The refusal for an item created after the camera saw the change. `conflict:`
 * keeps the route's 409 and the phone's conflict handling; the sentence is what
 * both show.
 */
export function addedAfterReadingRefusal(name: string | null): string {
  const given = name?.trim();
  const item = given === undefined || given === '' ? 'That item' : given;
  return `conflict: You added ${item} after the camera saw this, so its count already includes it. Say nothing changed to close this.`;
}

/**
 * The first picked item created after the camera saw this change, or null. The
 * reading's time is the earlier of the Helper's capture time and the cloud's
 * receipt, so a Helper clock running fast can only refuse more, never miss one.
 * A reading or item this session cannot read is left to the RPC, which refuses
 * it in its own words.
 */
async function itemsAddedAfterReading(
  sb: ReviewClient,
  input: DecideInput,
  itemIds: string[],
): Promise<{ display_name: string | null } | null> {
  const [reading, items] = await Promise.all([
    sb
      .from('inference_results')
      .select('captured_at, created_at')
      .eq('id', input.id)
      .eq('organization_id', input.organizationId)
      .maybeSingle(),
    sb
      .from('inventory_items')
      .select('id, display_name, created_at')
      .eq('organization_id', input.organizationId)
      .in('id', [...new Set(itemIds.map((id) => id.toLowerCase()))]),
  ]);
  if (reading.error) throw rpcRefusal(reading.error);
  if (items.error) throw rpcRefusal(items.error);
  if (!reading.data) return null;
  const seen = [reading.data.captured_at, reading.data.created_at]
    .map((value) => (value ? Date.parse(value) : Number.NaN))
    .filter((value) => Number.isFinite(value));
  if (seen.length === 0) return null;
  const readingTime = Math.min(...seen);
  return (
    (items.data ?? []).find((item) => {
      const created = item.created_at ? Date.parse(item.created_at) : Number.NaN;
      return Number.isFinite(created) && created > readingTime;
    }) ?? null
  );
}

/**
 * Each source accepts exactly one approve shape, because the two are not
 * interchangeable: an inference result is approved item by item (the RPC
 * validates each against its immutable source index), a webcam capture is
 * approved as a whole record. Sending the other one is a client bug, so it is a
 * 422 rather than a best-effort translation.
 */
function wrongShape(source: MobileReviewSource): ReviewDecisionError {
  return new ReviewDecisionError(
    'invalid',
    source === 'inference_result'
      ? 'A queued detection is approved item by item'
      : 'A camera capture is approved as a whole record',
  );
}

async function decideInferenceResult(
  sb: ReviewClient,
  input: DecideInput,
): Promise<MobileReviewDecisionReceipt> {
  if (input.decision.action === 'approve') throw wrongShape('inference_result');

  if (input.decision.action === 'reject') {
    const { error } = await sb.rpc('reject_inference_result', { p_result: input.id });
    if (error) throw rpcRefusal(error);
    // Readings of the same item the camera saw after this one were held behind it.
    scheduleReleaseHeld(input.organizationId, input.id);
    return { status: 'rejected' };
  }

  const late = await itemsAddedAfterReading(
    sb,
    input,
    input.decision.items.map((item) => item.inventory_item_id),
  );
  if (late) throw new ReviewDecisionError('rpc', addedAfterReadingRefusal(late.display_name));

  const { error } = await sb.rpc('approve_inference_result_items', {
    p_result: input.id,
    p_items: input.decision.items,
  });
  if (error) throw rpcRefusal(error);
  scheduleReleaseHeld(
    input.organizationId,
    input.id,
    input.decision.items.map((item) => item.inventory_item_id),
  );
  return { status: 'approved' };
}

async function decideCameraEvent(
  sb: ReviewClient,
  input: DecideInput,
): Promise<MobileReviewDecisionReceipt> {
  if (input.decision.action === 'approve_items') throw wrongShape('camera_event');

  if (input.decision.action === 'approve') {
    try {
      // The RPC is a no-op on a row that is no longer awaiting review, so a
      // retried approve is already idempotent; the receipt stays `approved`
      // rather than inventing a conflict.
      await acceptVisionDetection(sb, {
        cameraEventId: input.id,
        detections: input.decision.detections,
      });
    } catch (error) {
      throw rpcRefusal({ message: error instanceof Error ? error.message : String(error) });
    }
    return { status: 'approved' };
  }

  if (!(await hasCapability(sb, input.userId, 'vision.accept'))) {
    throw new ReviewDecisionError('forbidden', 'You cannot decide camera reviews');
  }

  const { data, error } = await sb
    .from('camera_events')
    .update({
      status: 'rejected',
      reviewed_by: input.userId,
      reviewed_at: new Date().toISOString(),
    })
    .eq('id', input.id)
    .eq('organization_id', input.organizationId)
    .eq('status', 'needs_review')
    .select('id');
  if (error) throw rpcRefusal(error);
  // The `status` guard makes this the conditional transition the retry contract
  // wants: zero rows means somebody (or an earlier copy of this same request)
  // already decided it.
  if (!data || data.length === 0) {
    throw new ReviewDecisionError('already_reviewed', 'Already reviewed');
  }
  return { status: 'rejected' };
}

/**
 * Apply one review decision. Resolves with the receipt the caller reports;
 * every refusal is a `ReviewDecisionError` carrying its kind, so a caller maps
 * it to its own contract without re-parsing messages.
 */
export async function decideReview(
  sb: ReviewClient,
  input: DecideInput,
): Promise<MobileReviewDecisionReceipt> {
  return input.source === 'inference_result'
    ? decideInferenceResult(sb, input)
    : decideCameraEvent(sb, input);
}
