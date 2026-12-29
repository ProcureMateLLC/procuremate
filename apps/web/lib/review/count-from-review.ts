/**
 * Count an item from a camera card, then close the reading: the way out of a
 * refusal that no retry can clear (WS1-T3). A reading refused because the room
 * holds fewer than it takes, or because the item's count changed after the
 * camera saw it, cannot be confirmed again; what the reviewer needs is the real
 * shelf count. Called by `POST /api/inference-results/[id]/count`.
 *
 * The count goes through `commit_scan_count` (`commitScanCount`), the one
 * absolute, locked and replay-safe count seam the phone's shelf scan and the
 * starting-stock count already use. It writes a `manual` change, never a camera
 * one, so the reading's own change is never applied: the reading is then closed
 * with `reject_inference_result`, which reads as "Nothing changed" in queries.
 * The review gate is unchanged. A person types the number; nothing here applies
 * what the camera saw.
 *
 * Safe to retry. The request id names the reading, the item and the number
 * (`camera-review:<result>:<item>:<count>`), so a replay of the same person's
 * count is answered from `scan_commits` (its `committed_by`) and writes nothing,
 * and the reading's own `needs_review -> rejected` transition decides whether
 * this request may close it. A replay reports the item's count as it stands
 * now, never just the typed number. A reading someone else decided is 409
 * `already_reviewed`, and the same number already counted by someone else is
 * 409 `counted_by_someone_else`; nothing is written either way.
 *
 * The web's Count now on an item's "Count may be off" flag calls it (PM-621,
 * `components/inventory/count-now-form.tsx`); the review card's own count form
 * follows the review panel rework (#1026).
 *
 * Every read and write is the caller's own RLS client; the RPCs check
 * `auth.uid()` and its capabilities themselves. The capability check here only
 * refuses before anything is written, so a reviewer who may count but not
 * decide camera readings never leaves a count behind an open reading.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database } from '@procuremate/shared-types/database.types';
import { hasCapability } from '@/lib/auth/capabilities';
import { commitScanCount, ScanCommitError } from '@/lib/inventory/scan-commit-command';
import { rpcRefusal } from '@/lib/review/decide';
import { scheduleReleaseHeld } from '@/lib/review/release-held';

const INT4_MAX = 2_147_483_647;

/** The person's answer: which item, and how many are in the room now. */
export const countFromReviewBodySchema = z
  .object({
    inventory_item_id: z.string().uuid(),
    // Zero is a real count: the shelf is empty.
    counted_quantity: z.number().int().min(0).max(INT4_MAX),
  })
  .strict();

/** A refusal this command decides itself, with the status and code the route sends. */
export class CountFromReviewError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'CountFromReviewError';
    this.status = status;
    this.code = code;
  }
}

export const COUNT_FORBIDDEN_MESSAGE = 'You can’t count stock here. Ask a manager.';
export const COUNT_ROOM_GONE_MESSAGE = 'That room was removed. Say nothing changed to close this.';
export const COUNT_ITEM_NOT_IN_ROOM_MESSAGE = 'That item is not in this reading’s room.';
export const COUNTED_BY_SOMEONE_ELSE_MESSAGE =
  'Someone else already counted this item at that number for this reading. Check the item’s count, then say nothing changed to close this.';

const RPC_ALREADY_REVIEWED = 'conflict: result not awaiting review';

/** What the person is told: the count the database holds for this request. */
export interface CountFromReviewResult {
  status: 'counted';
  quantityOnHand: number;
  replayed: boolean;
}

interface CountInput {
  organizationId: string;
  userId: string;
  resultId: string;
  inventoryItemId: string;
  countedQuantity: number;
}

type Client = SupabaseClient<Database>;

/** One request id per reading, item and number: a replay of the same count is one count. */
export function countRequestId(
  input: Pick<CountInput, 'resultId' | 'inventoryItemId' | 'countedQuantity'>,
): string {
  return `camera-review:${input.resultId.toLowerCase()}:${input.inventoryItemId.toLowerCase()}:${input.countedQuantity}`;
}

/** Who made the count already stored under `requestId`, if one is. */
async function committedBy(
  sb: Client,
  organizationId: string,
  requestId: string,
): Promise<string | null> {
  const { data, error } = await sb
    .from('scan_commits')
    .select('committed_by')
    .eq('organization_id', organizationId)
    .eq('request_id', requestId)
    .maybeSingle();
  if (error) throw rpcRefusal(error);
  return data?.committed_by ?? null;
}

/**
 * The item's count as it stands now. A replay answers with this, not the typed
 * number: the stock may have moved since the first copy of the request counted
 * it. Falls back to the counted number when the row cannot be read.
 */
async function onHandNow(sb: Client, input: CountInput): Promise<number> {
  const { data, error } = await sb
    .from('inventory_items')
    .select('quantity_on_hand')
    .eq('id', input.inventoryItemId)
    .eq('organization_id', input.organizationId)
    .maybeSingle();
  if (error) throw rpcRefusal(error);
  return data?.quantity_on_hand ?? input.countedQuantity;
}

/**
 * Count `inventoryItemId` in the reading's room at `countedQuantity` and close
 * the reading. Every refusal throws `CountFromReviewError` (decided here),
 * `ScanCommitError` (the count seam's own refusal) or `ReviewDecisionError`
 * (the reject RPC's, through the review's plain-language table).
 */
export async function countFromReview(
  sb: Client,
  input: CountInput,
): Promise<CountFromReviewResult> {
  const [mayCount, mayDecide] = await Promise.all([
    hasCapability(sb, input.userId, 'inventory.adjust'),
    hasCapability(sb, input.userId, 'vision.accept'),
  ]);
  if (!mayCount || !mayDecide) {
    throw new CountFromReviewError(403, 'forbidden', COUNT_FORBIDDEN_MESSAGE);
  }

  const { data: reading, error: readingError } = await sb
    .from('inference_results')
    .select('id, status, source_room_id')
    .eq('id', input.resultId)
    .eq('organization_id', input.organizationId)
    .maybeSingle();
  if (readingError) throw rpcRefusal(readingError);
  // RLS answers a missing and another organization's reading alike, so this is
  // no existence oracle.
  if (!reading) throw new CountFromReviewError(404, 'not_found', 'Detection not found');
  const roomId = reading.source_room_id;
  if (!roomId) throw new CountFromReviewError(409, 'room_unavailable', COUNT_ROOM_GONE_MESSAGE);

  const requestId = countRequestId(input);
  if (reading.status !== 'needs_review') {
    // This person's own count already closed it (a lost response, a double
    // tap). The same number from anyone else is a different count, and the
    // reading is already decided for them.
    if ((await committedBy(sb, input.organizationId, requestId)) === input.userId) {
      return { status: 'counted', quantityOnHand: await onHandNow(sb, input), replayed: true };
    }
    throw new CountFromReviewError(409, 'already_reviewed', 'Already reviewed');
  }

  const { data: item, error: itemError } = await sb
    .from('inventory_items')
    .select('id, room_id, removed_at')
    .eq('id', input.inventoryItemId)
    .eq('organization_id', input.organizationId)
    .maybeSingle();
  if (itemError) throw rpcRefusal(itemError);
  // A missing item reads `undefined` here, so it is refused too.
  if (item?.removed_at !== null || item.room_id !== roomId) {
    throw new CountFromReviewError(409, 'item_not_in_room', COUNT_ITEM_NOT_IN_ROOM_MESSAGE);
  }

  let replayed: boolean;
  let storedBy: string | null | undefined;
  try {
    const receipt = await commitScanCount(sb, {
      roomId,
      lines: [
        { inventory_item_id: input.inventoryItemId, counted_quantity: input.countedQuantity },
      ],
      requestId,
    });
    replayed = receipt.replayed;
  } catch (error) {
    // Two copies of one request at once: the seam's replay check runs before
    // its write, so the slower copy meets the request id's unique index
    // instead. The faster copy's count is this request's count.
    if (!(error instanceof ScanCommitError)) throw error;
    storedBy = await committedBy(sb, input.organizationId, requestId);
    if (storedBy === null) throw error;
    replayed = true;
  }
  // A replay is this request only when this person made the stored count. The
  // same number from someone else was their count, not this one, and it left
  // the reading open; say so rather than claim this count was saved.
  if (replayed) {
    storedBy ??= await committedBy(sb, input.organizationId, requestId);
    if (storedBy !== input.userId) {
      throw new CountFromReviewError(
        409,
        'counted_by_someone_else',
        COUNTED_BY_SOMEONE_ELSE_MESSAGE,
      );
    }
  }

  const { error: rejectError } = await sb.rpc('reject_inference_result', {
    p_result: input.resultId,
  });
  // Someone closed it between the read and the count: the count stands, and
  // the reading is closed either way.
  if (rejectError && (rejectError.message ?? '').trim().toLowerCase() !== RPC_ALREADY_REVIEWED) {
    throw rpcRefusal(rejectError);
  }
  // The count is the item's new baseline: readings seen after it may go on.
  scheduleReleaseHeld(input.organizationId, input.resultId, [input.inventoryItemId]);
  return {
    status: 'counted',
    quantityOnHand: replayed ? await onHandNow(sb, input) : input.countedQuantity,
    replayed,
  };
}
