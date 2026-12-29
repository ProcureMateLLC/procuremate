import type { MobileItemCreateResult, Vertical } from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import { logger } from '@/lib/logger';
import { loadCanonicalCatalog } from '@/lib/inventory/canonical-catalog-load';
import { resolveOrCreateCanonical, type OrgItemAlias } from '@/lib/inventory/resolve-canonical';
import { createInventoryItem } from '@/lib/inventory/writes';

// Someone standing in a room naming what's on its shelves. The cap is generous
// for that and still bounds one runaway payload.
const MAX_LINES = 100;

const lineSchema = z
  .object({
    display_name: z.string().trim().min(1).max(200),
    // Zero is a real request: create the product row in this room WITHOUT
    // stocking it. The invoice flow needs that — it creates the product, then
    // the approve stocks the invoiced quantity once, carrying the invoice's
    // proof and unit price. The RPC rejects a negative and only applies a
    // delta when the quantity is > 0.
    quantity: z.number().int().nonnegative(),
  })
  .strict();

export const mobileItemCreateBodySchema = z
  .object({
    room_id: z.string().uuid(),
    lines: z.array(lineSchema).min(1).max(MAX_LINES),
  })
  .strict();

export type MobileItemCreateBody = z.infer<typeof mobileItemCreateBodySchema>;

export type ItemCreateErrorKind = 'conflict' | 'rpc';

export class MobileItemCreateError extends Error {
  readonly kind: ItemCreateErrorKind;

  constructor(kind: ItemCreateErrorKind, message: string) {
    super(message);
    this.name = 'MobileItemCreateError';
    this.kind = kind;
  }
}

type CreateClient = SupabaseClient<Database>;

/**
 * Create items in a specific room from a handheld, at most once.
 *
 * This is the seam that lets the phone seed stock where the person is actually
 * standing: the onboarding items step and the Track add flow both name a room,
 * and the row lands in THAT room — not detoured through Receiving the way the
 * check-in seam stages deliveries. A line with `quantity: 0` creates the
 * product row and applies no change at all — that is how the invoice screen
 * names a product it could not match without stocking it twice (the approve
 * stocks it once, with the invoice as the proof). Canonical resolution is the same
 * `resolveOrCreateCanonical` the web add uses (hard limit #4: never write
 * inventory without a canonical_item_id; auto-create on a miss so the add never
 * fails), and the write is the same org-guarded `create_inventory_item` RPC,
 * which verifies the room belongs to the org and enforces `inventory.create`.
 *
 * The batch is a sequence of writes, not one transaction, and
 * `create_inventory_item` merges into an existing (product, room) row and
 * applies the quantity as a delta — a replayed batch would count the shelf
 * twice. So the request id is claimed on the ledger's unique index before the
 * first write (AT MOST ONCE, not all-or-nothing):
 *
 *   - a replay of a completed create returns the original receipt and writes
 *     nothing;
 *   - a batch that fails part way leaves its key claimed and uncompleted, so a
 *     retry is REFUSED rather than double-counting the lines that did land.
 *     The route turns that refusal into copy that sends the person to the room
 *     list to check before typing the items again.
 */
export async function createItemsInRoom(
  client: CreateClient,
  service: SupabaseClient,
  input: Readonly<{
    organizationId: string;
    vertical: Vertical;
    roomId: string;
    lines: MobileItemCreateBody['lines'];
    requestId: string;
  }>,
): Promise<MobileItemCreateResult> {
  const { data: claim, error: claimError } = await client.rpc('mobile_write_claim', {
    p_command: 'inventory_item_create',
    p_request_id: input.requestId,
  });
  if (claimError) throw new MobileItemCreateError('rpc', claimError.message);

  if (claim === null) {
    const { data: receipt, error: receiptError } = await client.rpc('mobile_write_receipt', {
      p_command: 'inventory_item_create',
      p_request_id: input.requestId,
    });
    if (receiptError) throw new MobileItemCreateError('conflict', receiptError.message);
    return receipt as unknown as MobileItemCreateResult;
  }

  // One catalog read + one alias read for the whole batch (the PM-411 batch
  // pattern), so a full onboarding room costs two queries rather than two per
  // line.
  const canonicals = await loadCanonicalCatalog(client, input.vertical).catch((error: unknown) => {
    throw new MobileItemCreateError('rpc', error instanceof Error ? error.message : String(error));
  });

  const { data: aliasRows, error: aliasError } = await client
    .from('org_item_aliases')
    .select('alias, canonical_item_id')
    .eq('organization_id', input.organizationId);
  if (aliasError) throw new MobileItemCreateError('rpc', aliasError.message);
  const aliases = (aliasRows ?? []) as OrgItemAlias[];

  const itemIds: string[] = [];
  try {
    for (const line of input.lines) {
      const canonical = await resolveOrCreateCanonical(client, service, {
        vertical: input.vertical,
        displayName: line.display_name,
        orgId: input.organizationId,
        canonicals,
        aliases,
      });
      const itemId = await createInventoryItem(client, {
        canonicalItemId: canonical.id,
        displayName: line.display_name,
        initialQuantity: line.quantity,
        source: 'manual',
        locationId: input.roomId,
      });
      itemIds.push(itemId);
    }
  } catch (error) {
    // Controlled RPC rejections ('forbidden: room not found in org',
    // 'invalid: …') must reach the route as typed command errors so they map
    // to 403/422 instead of paging as 500s.
    throw new MobileItemCreateError('rpc', error instanceof Error ? error.message : String(error));
  }

  const receipt: MobileItemCreateResult = {
    lines_applied: itemIds.length,
    item_ids: itemIds,
  };

  const { error: completeError } = await client.rpc('mobile_write_complete', {
    p_claim: claim,
    p_receipt: receipt,
  });
  // The items are already in. Failing the response here would tell the person
  // their add did not happen — and a retype under a fresh key would count the
  // shelf twice — which is strictly worse than an unrecorded receipt. So a
  // completion failure is logged and the receipt returned; the cost is that a
  // later replay of this key conflicts (claimed, never completed) instead of
  // replaying the receipt, and the route's 409 copy sends the person to check
  // the room.
  if (completeError) {
    logger.warn('mobile item create receipt not recorded', { error: completeError.message });
  }

  return receipt;
}
