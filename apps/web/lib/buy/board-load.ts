import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { OptimizationMode } from '@/lib/buy-agent/modes';
import { landedUnitCost } from '@/lib/buy-agent/compute';
import { httpUrlFrom } from '@/lib/pricing/findings';
import { getMinSavingsPct, listActiveRecs, type ActiveRecRow } from '@/lib/recommendations/reads';
import { meetsSavingsThreshold } from '@/lib/recommendations/savings-filter';
import {
  buildBuyBoard,
  priceQuotesBefore,
  type BuyCard,
  type BoardItem,
  type BoardPrice,
  type BoardRec,
} from './board';

export interface BuyBoardResult {
  cards: BuyCard[];
  /** Full active recs keyed by id, for rendering savings cards via RecommendationCard. */
  recsById: Map<string, ActiveRecRow>;
}

/** Load inventory + active recs + best current verified prices, then compose the board. */
export async function loadBuyBoard(
  sb: SupabaseClient<Database>,
  organizationId: string,
  mode: OptimizationMode,
): Promise<BuyBoardResult> {
  const [
    { data: itemRows },
    allActiveRecs,
    { data: priceRows },
    { data: flaggedVendors },
    minSavingsPct,
  ] = await Promise.all([
    sb
      .from('inventory_items')
      .select('id, canonical_item_id, display_name, category')
      .eq('organization_id', organizationId)
      .is('removed_at', null),
    listActiveRecs(sb, organizationId),
    sb
      .from('vendor_prices')
      .select(
        'inventory_item_id, vendor_id, unit_price, shipping, pack_size, source, vendors(name, verify_before_ordering)',
      )
      .eq('organization_id', organizationId)
      .eq('is_current', true),
    // Defense-in-depth vs the sweep's purge: never show a price from a vendor
    // flagged as a non-retailer (spam storefront), even if one was cached
    // mid-sweep. .filter(): is_retailer (migration 0084) isn't in the
    // generated types yet; regenerate database.types.ts to use .eq().
    sb
      .from('vendors')
      .select('id')
      .eq('organization_id', organizationId)
      .filter('is_retailer', 'eq', false),
    getMinSavingsPct(sb, organizationId),
  ]);
  const nonRetailerIds = new Set((flaggedVendors ?? []).map((v) => v.id));

  // "Recommend cheaper suppliers when savings exceed X%" — drop recs whose
  // per-unit savings is below the org threshold so they never surface as savings
  // cards (the item can still appear for restock). Default 0 ⇒ no filtering.
  const activeRecs = allActiveRecs.filter((r) => meetsSavingsThreshold(r, minSavingsPct));

  const items: BoardItem[] = (itemRows ?? []).map((r) => ({
    id: r.id,
    canonicalItemId: r.canonical_item_id,
    displayName: r.display_name ?? '—',
    category: r.category,
  }));

  const recsByItemId = new Map<string, BoardRec>();
  const recsById = new Map<string, ActiveRecRow>();
  for (const r of activeRecs) {
    recsById.set(r.id, r);
    // One active rec per item is guaranteed by engine_upsert_savings_rec.
    recsByItemId.set(r.inventory_item_id, {
      id: r.id,
      inventory_item_id: r.inventory_item_id,
      urgency_level: r.urgency_level,
      suggested_landed_cost: r.suggested_landed_cost,
      est_annual_savings: r.est_annual_savings,
    });
  }

  // Best current verified retailer price per item.
  const pricesByItemId = new Map<string, BoardPrice>();
  for (const p of priceRows ?? []) {
    const iid = p.inventory_item_id;
    if (!iid) continue;
    if (nonRetailerIds.has(p.vendor_id)) continue; // spam/non-retailer vendor
    // `source` is overloaded — the engine writes "engine v1: <url>", find-prices
    // writes a bare url, manual rows write a non-url sentinel. httpUrlFrom is the
    // one parser that reads all three; a `^https?` prefix test hid every
    // engine-written row. Still never fabricates: no url in → null out.
    const src = httpUrlFrom(p.source);
    if (!src) continue; // never fabricate — verified URLs only
    const v = Array.isArray(p.vendors) ? p.vendors[0] : p.vendors;
    // Pack-amortized landed cost per unit, matching the engine and item page
    // (vendor_prices has no taxes_fees column, so it amortizes to 0 here).
    const landed = landedUnitCost({
      unitPrice: p.unit_price ?? 0,
      packSize: p.pack_size,
      shipping: p.shipping,
    });
    const candidate: BoardPrice = {
      vendorName: v?.name ?? 'Unknown',
      unitPrice: p.unit_price ?? 0,
      shipping: p.shipping ?? 0,
      packSize: p.pack_size ?? 1,
      sourceUrl: src,
      landedCost: landed,
      verifyBeforeOrdering: v?.verify_before_ordering === true,
    };
    // An accepted seller before a flagged one, then the cheaper: the price
    // Restock's card quotes, so "Needs attention" never names another store.
    const prev = pricesByItemId.get(iid);
    if (!prev || priceQuotesBefore(candidate, prev)) pricesByItemId.set(iid, candidate);
  }

  const cards = buildBuyBoard({ items, recsByItemId, pricesByItemId, mode });
  return {
    cards,
    recsById,
  };
}
