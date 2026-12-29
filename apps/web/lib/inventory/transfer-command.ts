import type { MobileTransferReceipt } from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';

const INT4_MAX = 2_147_483_647;

export const inventoryTransferBodySchema = z
  .object({
    quantity: z.number().int().positive().max(INT4_MAX),
    to_location_id: z.string().uuid(),
  })
  .strict();

export const inventoryTransferItemIdSchema = z.string().uuid();

type TransferClient = Pick<SupabaseClient<Database>, 'rpc'>;

export class TransferCommandError extends Error {
  override readonly name = 'TransferCommandError';
}

/**
 * Move stock between rooms.
 *
 * `requestId` is what separates a handheld from a mouse. The web Locations board
 * drags one item at a time and a person watches it land, so a lost response is
 * visibly a lost response and there is nothing to replay — it calls
 * `apply_transfer` directly, exactly as it always has.
 *
 * A handheld is the opposite: the durable capture queue replays a command whose
 * response never arrived, and `apply_transfer` has no state machine to notice,
 * so a replay used to move the stock a second time. When a request id is present
 * the move goes through `apply_transfer_idempotent`, which spends the key in the
 * same transaction as the move (20260803210000).
 *
 * The two branches are one behaviour with an optional durability guarantee, not
 * two transfer implementations — `apply_transfer_idempotent` is a wrapper over
 * the same RPC, so the locking, cross-building rule and destination merge have
 * exactly one definition.
 */
export async function executeInventoryTransfer(
  client: TransferClient,
  input: Readonly<{
    fromItemId: string;
    quantity: number;
    toRoomId: string;
    requestId?: string | undefined;
  }>,
): Promise<MobileTransferReceipt> {
  const { data, error } =
    input.requestId === undefined
      ? await client.rpc('apply_transfer', {
          p_from_item: input.fromItemId,
          p_to_room_id: input.toRoomId,
          p_quantity: input.quantity,
          p_source: 'manual',
        })
      : await client.rpc('apply_transfer_idempotent', {
          p_from_item: input.fromItemId,
          p_to_room_id: input.toRoomId,
          p_quantity: input.quantity,
          p_request_id: input.requestId,
          p_source: 'manual',
        });
  if (error) throw new TransferCommandError(error.message);

  const result = (data ?? {}) as {
    moved?: number;
    to_item_id?: string;
    transfer_id?: string;
    replayed?: boolean;
  };
  return {
    moved: result.moved ?? input.quantity,
    to_location_id: input.toRoomId,
    dest_item_id: result.to_item_id ?? null,
    transfer_id: result.transfer_id ?? null,
    replayed: result.replayed ?? false,
  };
}
