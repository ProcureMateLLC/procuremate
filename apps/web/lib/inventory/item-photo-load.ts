import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { pickItemPhotos } from './item-photo';

/**
 * The Inventory list's photos (PM-520): two org-scoped reads, only rows that
 * can carry a photo, then the same rule the item page uses (`pickItemPhoto`).
 */
export async function loadItemPhotos(
  sb: SupabaseClient<Database>,
  organizationId: string,
  items: readonly { id: string; canonical_item_id: string | null }[],
): Promise<Map<string, string>> {
  if (items.length === 0) return new Map();
  const [{ data: prices, error: priceErr }, { data: listings, error: listingErr }] =
    await Promise.all([
      sb
        .from('vendor_prices')
        .select('inventory_item_id, image_url, quoted_at')
        .eq('organization_id', organizationId)
        .not('image_url', 'is', null),
      sb
        .from('item_identifiers')
        .select('canonical_item_id, selected_listing')
        .eq('organization_id', organizationId)
        .not('selected_listing', 'is', null),
    ]);
  if (priceErr) throw new Error(priceErr.message);
  if (listingErr) throw new Error(listingErr.message);
  return pickItemPhotos({ items, prices: prices ?? [], listings: listings ?? [] });
}
