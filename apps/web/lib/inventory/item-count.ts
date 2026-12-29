/**
 * Count one item: the "Count may be off" flag's Count now when no camera reading
 * is waiting (a camera drift write, 20261023193000). Called by
 * `POST /api/inventory/[id]/count`.
 *
 * The count goes through `commit_scan_count` (`commitScanCount`), the one
 * absolute, locked and replay-safe count seam the phone's shelf scan, the
 * starting-stock count and a count from a camera card already use, as a
 * one-line count of the item's room. It writes a `manual` change only when the
 * number differs; a count that confirms the record writes no change but still
 * stores the counted item's identity, which clears the flag and protects the
 * count from older camera readings. The request id also names the item
 * (`item-count:<item>:<request>`) for receipts stored before coverage was explicit.
 *
 * Safe to retry: the client sends one request id per count, and a replay is
 * answered from the stored receipt with the item's count as it stands now. The
 * RPC checks tenancy, the `inventory.adjust` capability and that the item is in
 * its room; nothing here re-decides any of it.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database } from '@procuremate/shared-types/database.types';
import { commitScanCount } from '@/lib/inventory/scan-commit-command';

const INT4_MAX = 2_147_483_647;

/** The person's count of the item, and the id that makes a retry one count. */
export const itemCountBodySchema = z
  .object({
    // Zero is a real count: the shelf is empty.
    counted_quantity: z.number().int().min(0).max(INT4_MAX),
    request_id: z.string().uuid(),
  })
  .strict();

export const ITEM_COUNT_NOT_FOUND_MESSAGE = 'That item was removed or is not in a room.';

/** A refusal this command decides itself, with the status and code the route sends. */
export class ItemCountError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'ItemCountError';
    this.status = status;
    this.code = code;
  }
}

/** The stored request id of one item's count. */
export function itemCountRequestId(itemId: string, requestId: string): string {
  return `item-count:${itemId.toLowerCase()}:${requestId.toLowerCase()}`;
}

interface ItemCountInput {
  organizationId: string;
  itemId: string;
  countedQuantity: number;
  requestId: string;
}

export interface ItemCountResult {
  quantityOnHand: number;
  replayed: boolean;
}

type Client = SupabaseClient<Database>;

async function liveItem(sb: Client, input: ItemCountInput) {
  const { data, error } = await sb
    .from('inventory_items')
    .select('room_id, quantity_on_hand, removed_at')
    .eq('id', input.itemId)
    .eq('organization_id', input.organizationId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (data?.removed_at !== null || !data.room_id) return null;
  return data;
}

export async function countItem(sb: Client, input: ItemCountInput): Promise<ItemCountResult> {
  const item = await liveItem(sb, input);
  if (!item?.room_id) {
    throw new ItemCountError(404, 'not_found', ITEM_COUNT_NOT_FOUND_MESSAGE);
  }
  const receipt = await commitScanCount(sb, {
    roomId: item.room_id,
    lines: [{ inventory_item_id: input.itemId, counted_quantity: input.countedQuantity }],
    requestId: itemCountRequestId(input.itemId, input.requestId),
  });
  if (!receipt.replayed) return { quantityOnHand: input.countedQuantity, replayed: false };
  // A replay: the stock may have moved since the first copy counted it.
  const now = await liveItem(sb, input);
  return { quantityOnHand: now?.quantity_on_hand ?? input.countedQuantity, replayed: true };
}
