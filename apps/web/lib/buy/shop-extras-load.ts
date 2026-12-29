import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { landedUnitCost } from '@/lib/buy-agent/compute';
import { httpUrlFrom } from '@/lib/pricing/findings';
import { buildOfferSummary, type CardOffer, type OfferSummary } from './offer-summary';
import { safeHttpUrl } from './safe-url';
import { selectedListingPhoto } from './catalogue-search';

/**
 * Extra per-card data for the Restock cards — stock level and current offers — keyed by the same canonical key the buy board uses
 * (`canonical_item_id` or `item:<id>`). Two org-scoped reads, aggregated per
 * canonical product, so the rich card face costs no per-card round-trips.
 */
export interface ShopExtra extends OfferSummary {
  onHand: number;
  par: number;
}

const keyFor = (canonicalItemId: string | null, id: string): string =>
  canonicalItemId ?? `item:${id}`;

/** The price row's vendor, as PostgREST embeds it (an object or a one-row array). */
interface VendorJoin {
  name: string | null;
  verify_before_ordering?: boolean | null;
}

export async function loadShopExtras(
  sb: SupabaseClient<Database>,
  organizationId: string,
): Promise<Map<string, ShopExtra>> {
  const [
    { data: itemRows, error: itemErr },
    { data: priceRows, error: priceErr },
    { data: listingRows, error: listingErr },
  ] = await Promise.all([
    sb
      .from('inventory_items')
      .select('id, canonical_item_id, quantity_on_hand, reorder_point')
      .eq('organization_id', organizationId)
      .is('removed_at', null),
    sb
      .from('vendor_prices')
      .select(
        'inventory_item_id, vendor_id, unit_price, shipping, pack_size, source, image_url, vendors(name, verify_before_ordering)',
      )
      .eq('organization_id', organizationId)
      .eq('is_current', true),
    // Photos kept with picked listings: the fallback when no price row has one.
    sb
      .from('item_identifiers')
      .select('canonical_item_id, selected_listing')
      .eq('organization_id', organizationId)
      .not('selected_listing', 'is', null),
  ]);
  if (itemErr) throw new Error(itemErr.message);
  if (priceErr) throw new Error(priceErr.message);
  if (listingErr) throw new Error(listingErr.message);

  const listingPhoto = new Map<string, string>();
  for (const r of listingRows ?? []) {
    const photo = selectedListingPhoto(r.selected_listing);
    if (photo && r.canonical_item_id) listingPhoto.set(r.canonical_item_id, photo);
  }

  // Stock rollups + the item→canonical map (offers key on item, cards on canonical).
  const onHand = new Map<string, number>();
  const par = new Map<string, number>();
  const canonicalForItem = new Map<string, string>();
  for (const r of itemRows ?? []) {
    const key = keyFor(r.canonical_item_id, r.id);
    canonicalForItem.set(r.id, key);
    onHand.set(key, (onHand.get(key) ?? 0) + (r.quantity_on_hand ?? 0));
    par.set(key, (par.get(key) ?? 0) + (r.reorder_point ?? 0));
  }

  // Group current vendor prices by canonical product.
  const offersByKey = new Map<string, CardOffer[]>();
  for (const p of priceRows ?? []) {
    const iid = p.inventory_item_id;
    if (!iid) continue;
    const key = canonicalForItem.get(iid);
    if (!key) continue;
    const vendors = p.vendors as VendorJoin | VendorJoin[] | null;
    const v = Array.isArray(vendors) ? vendors[0] : vendors;
    const landed = landedUnitCost({
      unitPrice: p.unit_price ?? 0,
      packSize: p.pack_size,
      shipping: p.shipping,
    });
    const offer: CardOffer = {
      vendorId: p.vendor_id ?? `v:${key}`,
      vendorName: v?.name ?? 'Unknown',
      landedUnit: landed,
      // Carried through, not just consumed by landedUnitCost above: the card
      // has to show what a pack costs, because a pack is what the store sells.
      packSize: p.pack_size,
      // `source` is overloaded ("engine v1: <url>", a bare url, or a non-url
      // sentinel) — httpUrlFrom is the one parser that reads all three, and
      // returns null when the row genuinely has no product page.
      sourceUrl: httpUrlFrom(p.source),
      imageUrl: safeHttpUrl(p.image_url),
      verifyBeforeOrdering: v?.verify_before_ordering === true,
    };
    const list = offersByKey.get(key);
    if (list) list.push(offer);
    else offersByKey.set(key, [offer]);
  }

  const out = new Map<string, ShopExtra>();
  const keys = new Set<string>([...onHand.keys(), ...offersByKey.keys()]);
  for (const key of keys) {
    const summary = buildOfferSummary(offersByKey.get(key) ?? []);
    out.set(key, {
      onHand: onHand.get(key) ?? 0,
      par: par.get(key) ?? 0,
      ...summary,
      bestImageUrl: summary.bestImageUrl ?? listingPhoto.get(key) ?? null,
    });
  }
  return out;
}
