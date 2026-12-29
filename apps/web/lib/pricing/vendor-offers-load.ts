import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { landedUnitCost } from '@/lib/buy-agent/compute';
import { bestOfferPerVendor, canonicalSiblingIds } from './canonical-offers';
import { httpUrlFrom } from './findings';

/**
 * Best-price-first list of the stored vendor offers for one product, each with
 * its own row's product page. Read by Compare stores (through
 * lib/buy/compare-stores-load.ts, which may re-rank with live Zinc prices and
 * "Too late") and by Argus's `place-order` grounding, so both start from the
 * same quotes and product pages.
 *
 * Vendor prices hang off whichever `inventory_items` row they were researched
 * against, so the product's sibling rows are read together and collapsed to one
 * offer per vendor: its cheapest landed unit, among its linked rows when it has
 * any.
 */
export interface VendorOffer {
  vendorId: string;
  vendorName: string;
  unitPrice: number;
  shipping: number | null;
  packSize: number | null;
  /** Pack-amortized landed cost per unit. */
  landedUnit: number;
  trustScore: number;
  isDefault: boolean;
  quotedAt: string;
  /**
   * Verified product page of THIS offer's own price row, http(s) only, or null —
   * never another room's row, so the page, the price and the pack size describe
   * one listing.
   */
  sourceUrl: string | null;
  /** The vendor must be verified before ordering; the ordering rail refuses it. */
  verifyBeforeOrdering: boolean;
}

/** A price row is one (room-row, vendor): at most one is current per pair. */
function rowKey(itemId: string, vendorId: string): string {
  return `${itemId}:${vendorId}`;
}

export async function loadVendorOffers(
  sb: SupabaseClient<Database>,
  organizationId: string,
  itemId: string,
): Promise<VendorOffer[]> {
  const itemIds = await canonicalSiblingIds(sb, organizationId, itemId);

  const [offerRows, { data: priceRows, error: priceError }] = await Promise.all([
    Promise.all(
      itemIds.map(async (id) => {
        const { data, error } = await sb.rpc('vendor_offers_for_item', {
          p_org: organizationId,
          p_item: id,
        });
        if (error) throw new Error(error.message);
        return (data ?? []).map((row) => ({ ...row, item_id: id }));
      }),
    ),
    // The same current price rows, for what the offer RPC does not return: each
    // row's product page (http(s) only — never a javascript:/data: href) and
    // whether its vendor must be verified before ordering.
    sb
      .from('vendor_prices')
      .select('inventory_item_id, vendor_id, source, vendors(verify_before_ordering)')
      .eq('organization_id', organizationId)
      .in('inventory_item_id', itemIds)
      .eq('is_current', true),
  ]);
  if (priceError) throw new Error(priceError.message);

  // The demote trigger and the SKU merge keep at most one current price per
  // (room-row, vendor), so this key is the offer's own row.
  const priceRowByKey = new Map(
    (priceRows ?? []).flatMap((r) =>
      r.inventory_item_id ? [[rowKey(r.inventory_item_id, r.vendor_id), r] as const] : [],
    ),
  );

  const offers = offerRows.flat().map((o) => {
    const priceRow = priceRowByKey.get(rowKey(o.item_id, o.vendor_id));
    return {
      ...o,
      // `source` is overloaded ("engine v1: <url>", a bare url, or a non-url
      // sentinel). httpUrlFrom reads all three and returns null when there is
      // genuinely no url.
      sourceUrl: httpUrlFrom(priceRow?.source),
      verifyBeforeOrdering: priceRow?.vendors?.verify_before_ordering === true,
    };
  });
  // A store's linked listing must not be hidden by a cheaper unlinked price (an
  // invoice, or research that found no page) in another room — the rule Where
  // to buy applies. The page, price and pack still describe one row.
  const linkedVendors = new Set(offers.filter((o) => o.sourceUrl !== null).map((o) => o.vendor_id));
  const eligible = offers.filter((o) => o.sourceUrl !== null || !linkedVendors.has(o.vendor_id));

  return bestOfferPerVendor(eligible).map((o) => ({
    vendorId: o.vendor_id,
    vendorName: o.vendor_name,
    unitPrice: o.unit_price,
    shipping: o.shipping,
    packSize: o.pack_size,
    landedUnit: landedUnitCost({
      unitPrice: o.unit_price,
      packSize: o.pack_size,
      shipping: o.shipping,
    }),
    trustScore: o.trust_score,
    isDefault: o.is_default,
    quotedAt: o.quoted_at,
    sourceUrl: o.sourceUrl,
    verifyBeforeOrdering: o.verifyBeforeOrdering,
  }));
}
