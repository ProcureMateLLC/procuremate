import type { SupabaseClient } from '@supabase/supabase-js';
import { z } from 'zod';
import type { Database } from '@procuremate/shared-types/database.types';
import { MAX_WATCHED_STORES } from './price-watch';

/** The body both watch routes accept (web and phone): the whole watched set. */
export const watchedStoresBodySchema = z
  .object({ vendorIds: z.array(z.string().uuid()).max(MAX_WATCHED_STORES) })
  .strict();

/**
 * Choose which stores are re-priced weekly for one product (PM-540). The one
 * write seam for watched stores — the web item page and the phone both call it.
 *
 * It sets the WHOLE watched set rather than toggling one store, so a retried
 * save (a dropped response, the phone's replay) is a no-op and can never flip a
 * watch the wrong way. Callers send every store they show as watched plus the
 * `hiddenWatchedVendorIds` they were given, unchanged — leaving those out would
 * switch them off.
 *
 * `set_price_watches` enforces the tenant, the owner/manager capability, the
 * 20-store limit and that every store is the workspace's own; its controlled
 * `forbidden:` / `not found:` / `invalid:` messages are thrown as-is for the
 * route to map.
 */
export async function setWatchedStores(
  sb: Pick<SupabaseClient<Database>, 'rpc'>,
  input: { itemId: string; vendorIds: string[] },
): Promise<{ watchedVendorIds: string[] }> {
  const { data, error } = await sb.rpc('set_price_watches', {
    p_item: input.itemId,
    p_vendor_ids: input.vendorIds,
  });
  if (error) throw new Error(error.message);
  return { watchedVendorIds: data ?? [] };
}
