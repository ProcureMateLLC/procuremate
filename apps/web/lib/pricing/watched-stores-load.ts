import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { bestOfferPerVendor, canonicalSiblingIds } from './canonical-offers';
import { httpUrlFrom, landedCost } from './findings';
import { derivePriceFreshness, isPriceCheckFailure, type PriceFreshness } from './price-freshness';
import { estimateCheckCostMicros } from './price-watch';

/**
 * "Where to buy" for one product (PM-540): its current store prices across
 * every room that stocks it, how fresh each is, which stores are watched, and
 * what one check costs. The item page and the phone's product detail read this,
 * never their own copies.
 *
 * Watches are per product, and Compare stores lists the product's stores from
 * every room (`loadVendorOffers`), so this reads the same sibling rows and keeps
 * the same one-best-price-per-store — the two lists cannot name different
 * stores.
 */

export interface WatchedStore {
  priceId: string;
  vendorId: string;
  vendorName: string;
  verifyBeforeOrdering: boolean;
  /** Per each. */
  unitPrice: number;
  packSize: number;
  shipping: number;
  /** The delivered pack: unitPrice × packSize + shipping. */
  packTotal: number;
  sourceUrl: string;
  /**
   * The price row belongs to this stock row, so the item page may remove it; a
   * price found for the same product in another room is listed but not this
   * row's to delete.
   */
  removable: boolean;
  watching: boolean;
  freshness: PriceFreshness;
}

export interface WatchedStoresView {
  /**
   * The product's stores, one each: its cheapest current price that links to a
   * product page, in any room. Cheapest delivered unit first.
   */
  stores: WatchedStore[];
  /**
   * Stores watched for the product with no linked price in any room. A save
   * must send these back unchanged, or it would switch them off.
   */
  hiddenWatchedVendorIds: string[];
  /** The measured cost of one check, or null before any check was measured. */
  checkCostMicros: number | null;
}

/** Recent measured checks are the ones that say what a check costs today. */
const COST_SAMPLE_LIMIT = 50;

/** Null when the item is not in this workspace. Throws on a read error. */
export async function loadWatchedStores(
  sb: SupabaseClient<Database>,
  organizationId: string,
  itemId: string,
  /** The clock, as ISO — decides each price's freshness line. */
  now: string,
): Promise<WatchedStoresView | null> {
  const { data: item, error: itemError } = await sb
    .from('inventory_items')
    .select('id, canonical_item_id')
    .eq('id', itemId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (itemError) throw new Error(itemError.message);
  if (!item) return null;

  // A product's watches are shared by every room that stocks it (the catalog
  // id), else they belong to the one stock row — the same key the RPC uses.
  const watchQuery = sb
    .from('price_watches')
    .select('vendor_id, watching, last_attempt_at, last_failure_reason')
    .eq('organization_id', organizationId);
  const [itemIds, watchesRes, costsRes] = await Promise.all([
    canonicalSiblingIds(sb, organizationId, itemId),
    item.canonical_item_id
      ? watchQuery.eq('canonical_item_id', item.canonical_item_id)
      : watchQuery.eq('inventory_item_id', itemId),
    sb
      .from('price_watches')
      .select('last_check_cost_micros')
      .eq('organization_id', organizationId)
      .not('last_check_cost_micros', 'is', null)
      .order('last_attempt_at', { ascending: false })
      .limit(COST_SAMPLE_LIMIT),
  ]);
  if (watchesRes.error) throw new Error(watchesRes.error.message);
  if (costsRes.error) throw new Error(costsRes.error.message);

  const pricesRes = await sb
    .from('vendor_prices')
    .select(
      'id, inventory_item_id, vendor_id, unit_price, pack_size, shipping, source, quoted_at, vendors(name, verify_before_ordering)',
    )
    .eq('organization_id', organizationId)
    .in('inventory_item_id', itemIds)
    .eq('is_current', true);
  if (pricesRes.error) throw new Error(pricesRes.error.message);

  // Only a price that links to a product page is shown (the item page's
  // long-standing verified-source rule) — filtered BEFORE picking each store's
  // best, so an unlinked estimate in one room cannot hide a linked price in
  // another.
  const linked = (pricesRes.data ?? []).flatMap((row) => {
    const sourceUrl = httpUrlFrom(row.source);
    return sourceUrl === null ? [] : [{ ...row, sourceUrl }];
  });
  const watchByVendor = new Map((watchesRes.data ?? []).map((w) => [w.vendor_id, w]));

  const stores: WatchedStore[] = bestOfferPerVendor(linked).map((row) => {
    const vendor = row.vendors;
    const watch = watchByVendor.get(row.vendor_id);
    const reason = watch?.last_failure_reason;
    return {
      priceId: row.id,
      vendorId: row.vendor_id,
      vendorName: vendor?.name ?? 'Unknown',
      verifyBeforeOrdering: vendor?.verify_before_ordering ?? false,
      unitPrice: row.unit_price,
      packSize: row.pack_size,
      shipping: row.shipping,
      packTotal: landedCost(row),
      sourceUrl: row.sourceUrl,
      removable: row.inventory_item_id === itemId,
      watching: watch?.watching ?? false,
      freshness: derivePriceFreshness({
        quotedAt: row.quoted_at,
        lastAttemptAt: watch?.last_attempt_at ?? null,
        lastFailureReason: isPriceCheckFailure(reason) ? reason : null,
        now,
      }),
    };
  });

  const shown = new Set(stores.map((s) => s.vendorId));
  const hiddenWatchedVendorIds = (watchesRes.data ?? [])
    .filter((w) => w.watching && !shown.has(w.vendor_id))
    .map((w) => w.vendor_id);

  return {
    stores,
    hiddenWatchedVendorIds,
    checkCostMicros: estimateCheckCostMicros(
      (costsRes.data ?? []).flatMap((r) => r.last_check_cost_micros ?? []),
    ),
  };
}
