/**
 * Vendor-price removal — the one seam behind DELETE /api/inventory/[id]/price
 * and Argus's remove-vendor-price action, so both surfaces report the same
 * truth about what happened.
 *
 * The truth is the reason this is a function at all. PostgREST answers a delete
 * that matched NO row exactly as it answers one that deleted a row: no error,
 * empty body. The inline chain this replaced turned that into `{ deleted: id }`,
 * so a stale id, an already-removed quote, or another org's row all came back
 * as a cheerful success. Asking for the deleted rows back (`.select('id')`)
 * makes the difference observable, and callers must act on it: the route 404s
 * and the action refuses rather than print a receipt for nothing.
 *
 * Deleting is all this does. `is_current` is maintained ONLY by the AFTER
 * INSERT trigger `vendor_prices_demote_old` (0015_vendor_pricing.sql), so
 * removing the current quote does not promote the previous one — the item
 * simply has no current price from that vendor any more.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';

interface Sb {
  from: SupabaseClient<Database>['from'];
}

export interface RemoveVendorPriceResult {
  /**
   * False when no row matched — a stale or already-deleted id, or one belonging
   * to another item or org. Never report a removal on this.
   */
  removed: boolean;
}

/**
 * The one row that can pin a quote: `recommendations.price_source_id` references
 * `vendor_prices(id)` with NO ACTION (0028_recommendations_schema.sql), so
 * deleting a quote the savings engine priced from raises 23503
 * (foreign_key_violation) rather than deleting anything.
 *
 * That is a state the user can clear, not a server fault, and it is permanent
 * until they do — so it must not collapse to "temporary failure" / a 500, both
 * of which invite a retry that can never succeed. It leaves here as the house
 * `conflict:` refusal (`RPC_USER_PREFIXES` in lib/api/respond.ts) so each caller
 * classifies it without re-deriving the code: the route answers 409 through
 * `fromRpcError`, and Argus relays this sentence through `refusalToToolError`.
 */
export const PRICE_IN_USE_REFUSAL =
  'conflict: that price is attached to a savings recommendation — dismiss or accept that recommendation first';

export async function removeVendorPrice(
  sb: Sb,
  {
    organizationId,
    inventoryItemId,
    priceId,
  }: { organizationId: string; inventoryItemId: string; priceId: string },
): Promise<RemoveVendorPriceResult> {
  const { data, error } = await sb
    .from('vendor_prices')
    .delete()
    .eq('id', priceId)
    .eq('inventory_item_id', inventoryItemId)
    .eq('organization_id', organizationId)
    .select('id');
  if (error) {
    if (error.code === '23503') throw new Error(PRICE_IN_USE_REFUSAL);
    throw new Error(error.message);
  }
  return { removed: (data ?? []).length > 0 };
}
