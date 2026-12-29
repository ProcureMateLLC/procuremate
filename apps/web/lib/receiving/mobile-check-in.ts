import type { MobileReceivingCheckInResult } from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { DeliveryLine } from '@/lib/receiving/stock-delivery';
import { stockDelivery } from '@/lib/receiving/stock-delivery-load';

// A handheld check-in is someone standing at a pallet typing what arrived. The
// cap is generous for that and still bounds one runaway payload.
const MAX_LINES = 100;

const lineSchema = z.discriminatedUnion('mode', [
  z
    .object({
      mode: z.literal('existing'),
      recommendation_id: z.string().uuid().optional(),
      inventory_item_id: z.string().uuid(),
      quantity: z.number().int().positive(),
      unit_price: z.number().nonnegative().nullable().optional(),
    })
    .strict(),
  z
    .object({
      mode: z.literal('new'),
      recommendation_id: z.string().uuid().optional(),
      canonical_item_id: z.string().uuid().nullable().optional(),
      display_name: z.string().trim().min(1).max(200),
      zone_id: z.string().uuid().nullable().optional(),
      quantity: z.number().int().positive(),
      unit_price: z.number().nonnegative().nullable().optional(),
    })
    .strict(),
]);

export const mobileCheckInBodySchema = z
  .object({ lines: z.array(lineSchema).min(1).max(MAX_LINES) })
  .strict();

export type MobileCheckInBody = z.infer<typeof mobileCheckInBodySchema>;

export type CheckInErrorKind = 'conflict' | 'rpc';

export class MobileCheckInError extends Error {
  readonly kind: CheckInErrorKind;

  constructor(kind: CheckInErrorKind, message: string) {
    super(message);
    this.name = 'MobileCheckInError';
    this.kind = kind;
  }
}

type CheckInClient = SupabaseClient<Database>;

/**
 * Check a delivery in from a handheld, at most once.
 *
 * The stocking itself is `stockDelivery` — the single path invoice-approve also
 * uses, so the two can never drift about what "received" means. What this adds
 * is durability of the request id, because that engine is a sequence of writes
 * rather than one transaction: it creates items, applies changes, then
 * transitions matched orders. A handheld that retries a check-in whose response
 * was lost would otherwise stock the pallet a second time.
 *
 * The guarantee is therefore AT MOST ONCE, not all-or-nothing. The request id is
 * claimed on the ledger's unique index before the first write, so:
 *
 *   - a replay of a completed check-in returns the original receipt and writes
 *     nothing;
 *   - a check-in that fails part way leaves its key claimed and uncompleted, so
 *     a retry is REFUSED rather than double-stocking a partially applied pallet.
 *
 * Refusing the retry is the deliberate choice. Stock that was half-received is a
 * thing a person must look at; silently adding it again is an inventory error
 * nobody would trace back to a dropped connection. The route turns that refusal
 * into copy that sends them to Receiving to check.
 */
export async function checkInDelivery(
  client: CheckInClient,
  input: Readonly<{
    organizationId: string;
    vertical: string;
    lines: MobileCheckInBody['lines'];
    requestId: string;
  }>,
): Promise<MobileReceivingCheckInResult> {
  const { data: claim, error: claimError } = await client.rpc('mobile_write_claim', {
    p_command: 'receiving_check_in',
    p_request_id: input.requestId,
  });
  if (claimError) throw new MobileCheckInError('rpc', claimError.message);

  if (claim === null) {
    const { data: receipt, error: receiptError } = await client.rpc('mobile_write_receipt', {
      p_command: 'receiving_check_in',
      p_request_id: input.requestId,
    });
    if (receiptError) throw new MobileCheckInError('conflict', receiptError.message);
    return receipt as unknown as MobileReceivingCheckInResult;
  }

  const lines: DeliveryLine[] = input.lines.map((line) =>
    line.mode === 'existing'
      ? {
          mode: 'existing',
          ...(line.recommendation_id ? { recommendation_id: line.recommendation_id } : {}),
          inventory_item_id: line.inventory_item_id,
          quantity: line.quantity,
          unit_price: line.unit_price ?? null,
        }
      : {
          mode: 'new',
          ...(line.recommendation_id ? { recommendation_id: line.recommendation_id } : {}),
          canonical_item_id: line.canonical_item_id ?? null,
          display_name: line.display_name,
          zone_id: line.zone_id ?? null,
          quantity: line.quantity,
          unit_price: line.unit_price ?? null,
        },
  );

  const result = await stockDelivery(client, {
    organizationId: input.organizationId,
    vertical: input.vertical,
    lines,
    // No invoice here, so the proof is the person: they looked at the pallet and
    // said this is what arrived. Same proof the web standalone check-in records.
    proof: { kind: 'user_confirmed', ref_id: null },
    invoiceId: null,
    // A handheld check-in lands everything in Receiving to be placed afterwards,
    // matching the web standalone flow rather than invoice-approve.
    stageAllInReceiving: true,
  });

  const receipt: MobileReceivingCheckInResult = {
    lines_applied: result.linesApplied,
    received_matched: result.receivedMatched,
    ...(result.unmatched.length > 0 ? { unmatched: result.unmatched } : {}),
  };

  const { error: completeError } = await client.rpc('mobile_write_complete', {
    p_claim: claim,
    p_receipt: receipt,
  });
  // The stock is already in. Failing the response here would tell the person
  // their check-in did not happen, which is worse than an unrecorded receipt —
  // and the claim staying uncompleted still blocks a double-stocking retry.
  if (completeError) throw new MobileCheckInError('rpc', completeError.message);

  return receipt;
}
