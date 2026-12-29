/**
 * Buy Agent v0 — pure savings math and item prioritization.
 *
 * No I/O here: every function is deterministic so it can be unit-tested without
 * Supabase or Claude..
 */

import type { UrgencyResult } from './urgency';

/** Max items researched per run — bounds Claude/web-search cost & latency (spec §5). */
export const ITEM_CAP = 15;

/**
 * Conservative shipping estimate (USD per order) used when research can't find a
 * real shipping figure. Overstated on purpose so we never claim a saving that a
 * real shipping cost would erase (spec §3).
 */
export const SHIPPING_ESTIMATE = 5.0;

export interface ItemToResearch {
  id: string;
  canonicalItemId: string | null;
  displayName: string;
  /** Product brand, if the user assigned one — sharpens the price-research query. */
  brand?: string | null;
  category: string | null;
  identifiers: { type: string; value: string }[];
  /** The org's current per-unit price from vendor_prices (is_current), if known. */
  currentUnitPrice: number | null;
  quantityOnHand: number;
}

/** What the research step (Claude + web search) returns for one item. */
export interface ResearchedOffer {
  vendorName: string;
  vendorWebsite?: string | null;
  unitPrice: number;
  packSize?: number | null;
  /** null = shipping not found; engine substitutes a conservative estimate. */
  shipping?: number | null;
  taxesFees?: number | null;
  sourceUrl?: string | null;
  /**
   * Typical/market per-unit price, used as the savings baseline ONLY when the org
   * has no known current price for the item. Lets a fresh org still see savings.
   */
  prevailingUnitPrice?: number | null;
  notes?: string | null;
  /**
   * Clean brand + product name + size of the selected offer (no vendor, no prose),
   * used to drive the product-page fallback search. Optional — only populated by
   * extractors that capture it.
   */
  productName?: string | null;
  /**
   * 0–1 — how well the offer matches the requested product. Derived
   * deterministically from extractor-emitted match booleans (never a raw
   * model-graded float). Used only for candidate filtering and tie-break;
   * never persisted to the rec.
   */
  matchConfidence?: number;
  /**
   * Runner-up valid candidates from the same research pass, sorted by landed
   * per-unit cost. The engine caches each as a vendor price so the board can
   * show a multi-vendor comparison; they are never recs themselves.
   */
  alternates?: ResearchedOffer[];
}

/**
 * Canonical landed per-unit cost: unit price + shipping and taxes/fees amortized
 * over the pack. The single source of truth shared by the engine
 * (`landedPerUnit`), the buy board (`lib/buy/board.ts`), and the item page
 * (`vendor-offers` route) so all three agree on what a unit really costs.
 *
 * Nulls/missing fields default to sensible values: pack floors to 1, shipping
 * and taxes/fees floor to 0 (and negatives clamp to 0). Callers that want the
 * conservative SHIPPING_ESTIMATE for *unknown* shipping (the engine) pass it in
 * explicitly — this primitive never invents a shipping figure.
 */
export function landedUnitCost(input: {
  unitPrice: number;
  packSize?: number | null;
  shipping?: number | null;
  taxesFees?: number | null;
}): number {
  const packSize = Math.max(Math.trunc(input.packSize ?? 1), 1);
  const shipping =
    input.shipping != null && Number.isFinite(input.shipping) ? Math.max(input.shipping, 0) : 0;
  const taxesFees =
    input.taxesFees != null && Number.isFinite(input.taxesFees) ? Math.max(input.taxesFees, 0) : 0;
  return input.unitPrice + shipping / packSize + taxesFees / packSize;
}

/**
 * Landed per-unit cost for a researched offer: like {@link landedUnitCost} but
 * substituting the conservative SHIPPING_ESTIMATE when shipping is unknown, so a
 * saving is only ever claimed if it survives an overstated shipping cost. Shared
 * by candidate selection (pipeline) and buildSavingsRec so the two always agree
 * on what "cheapest" means.
 */
export function landedPerUnit(offer: ResearchedOffer): number {
  const shippingKnown = offer.shipping != null && Number.isFinite(offer.shipping);
  return landedUnitCost({
    unitPrice: offer.unitPrice,
    packSize: offer.packSize,
    shipping: shippingKnown ? offer.shipping : SHIPPING_ESTIMATE,
    taxesFees: offer.taxesFees,
  });
}

/** Optional parameters for buildSavingsRec v1+. */
export interface BuildOpts {
  burnRate?: number | null;
  urgency?: UrgencyResult;
  kind?: 'exact_match' | 'equivalent' | 'pack_size';
}

/** Arguments for engine_upsert_savings_rec, produced by buildSavingsRec. */
interface SavingsRecArgs {
  p_inventory_item: string;
  p_canonical_item: string | null;
  p_vendor_name: string;
  p_vendor_website: string | null;
  p_unit_price: number;
  p_pack_size: number;
  p_shipping: number;
  p_taxes_fees: number;
  p_landed_cost: number;
  p_current_unit_price: number | null;
  p_est_annual_savings: number | null;
  p_urgency_level: 'low' | 'medium' | 'high' | 'critical';
  p_days_until_stockout: number | null;
  p_kind: 'exact_match' | 'equivalent' | 'pack_size';
  p_why: string;
  p_shipping_impact: {
    shipping_estimated: boolean;
    tax_estimated: boolean;
    method: string;
    source_url: string | null;
  };
  p_source: string;
}

export type BuildResult = { skip: true; reason: string } | { skip: false; args: SavingsRecArgs };

const round2 = (n: number): number => Math.round(n * 100) / 100;

/**
 * Decide whether a researched offer is a defensible savings rec, and if so build
 * the RPC args. Returns skip+reason otherwise. Pure — the heart of the engine.
 *
 * Honors the landed-cost hard limit: a missing shipping figure becomes a
 * conservative (overstated) estimate, and a rec is only produced when the saving
 * survives that estimate. Urgency, annual savings, and rec kind are populated via
 * the optional opts parameter when the caller has burn-rate context.
 */
export function buildSavingsRec(
  item: ItemToResearch,
  offer: ResearchedOffer | null,
  opts: BuildOpts = {},
): BuildResult {
  if (!offer) return { skip: true, reason: 'no offer found' };

  const vendorName = offer.vendorName?.trim();
  if (!vendorName) return { skip: true, reason: 'offer missing vendor name' };

  // Hard limit: never fabricate a comparison from an unverifiable unit price.
  if (!Number.isFinite(offer.unitPrice) || offer.unitPrice <= 0) {
    return { skip: true, reason: 'offer missing/invalid unit price' };
  }

  // Baseline: prefer the org's real current price; else the researched prevailing price.
  const baselineFromCurrent = item.currentUnitPrice != null && item.currentUnitPrice > 0;
  const baselineUnit = baselineFromCurrent
    ? item.currentUnitPrice!
    : offer.prevailingUnitPrice != null && offer.prevailingUnitPrice > 0
      ? offer.prevailingUnitPrice
      : null;
  if (baselineUnit == null) {
    return { skip: true, reason: 'no baseline price to compare against' };
  }

  // Math.max(..., 1) already floors a 0/negative/fractional pack to 1.
  const packSize = Math.max(Math.trunc(offer.packSize ?? 1), 1);
  const shippingEstimated = offer.shipping == null || !Number.isFinite(offer.shipping);
  const shipping = shippingEstimated ? SHIPPING_ESTIMATE : Math.max(offer.shipping!, 0);
  const taxesFees =
    offer.taxesFees != null && Number.isFinite(offer.taxesFees) ? Math.max(offer.taxesFees, 0) : 0;

  // Per-unit landed cost for the suggested vendor (shipping/tax amortized over the pack).
  const suggestedLandedPerUnit = landedPerUnit(offer);

  // Conservative: compare against the BARE baseline unit price (no baseline shipping
  // added), so a saving is only claimed if it holds even on the least favorable terms.
  const savingsPerUnit = round2(baselineUnit - suggestedLandedPerUnit);
  if (savingsPerUnit <= 0) {
    return { skip: true, reason: 'no savings after conservative landed-cost estimate' };
  }

  const pct = Math.round((savingsPerUnit / baselineUnit) * 100);

  // Guard against price-unit mismatches: when the org's baseline is a per-pack
  // price (e.g. $10 for a box) but the researched offer is per individual piece
  // (e.g. $0.10/glove x 100), the naive comparison invents a ~99% "saving". A
  // >=90% drop on a comparable product is almost always a unit/parsing error,
  // not a real deal — suppress it rather than surface a fabricated saving.
  if (pct >= 90) {
    return {
      skip: true,
      reason: 'implausible savings (likely a price-unit mismatch) — suppressed',
    };
  }

  const landedCost = round2(offer.unitPrice * packSize + shipping + taxesFees);
  const baselineLabel = baselineFromCurrent ? 'your current' : 'typical market';

  const packDesc = offer.notes?.trim() ? ` · ${offer.notes.trim()}` : '';
  const why =
    `[engine v1] Save $${savingsPerUnit.toFixed(2)}/unit (${pct}% less) vs ${baselineLabel} ` +
    `$${baselineUnit.toFixed(2)} — best price found at ${vendorName}${packDesc}` +
    (shippingEstimated ? ' (shipping estimated, not researched)' : '');

  const annualSavings =
    opts.burnRate != null && opts.burnRate > 0
      ? round2(opts.burnRate * 365 * savingsPerUnit)
      : null;

  return {
    skip: false,
    args: {
      p_inventory_item: item.id,
      p_canonical_item: item.canonicalItemId,
      p_vendor_name: vendorName,
      // '' is normalized to null by the RPC's nullif(p_vendor_website, '').
      p_vendor_website: offer.vendorWebsite?.trim() ?? null,
      p_unit_price: round2(offer.unitPrice),
      p_pack_size: packSize,
      p_shipping: round2(shipping),
      p_taxes_fees: round2(taxesFees),
      p_landed_cost: landedCost,
      p_current_unit_price: baselineFromCurrent ? round2(baselineUnit) : null,
      p_est_annual_savings: annualSavings,
      p_urgency_level: opts.urgency?.urgency ?? 'low',
      p_days_until_stockout: opts.urgency?.daysUntilStockout ?? null,
      p_kind: opts.kind ?? 'exact_match',
      p_why: why,
      p_shipping_impact: {
        shipping_estimated: shippingEstimated,
        tax_estimated: false,
        method: shippingEstimated ? `flat $${SHIPPING_ESTIMATE.toFixed(2)} estimate` : 'researched',
        source_url: offer.sourceUrl ?? null,
      },
      p_source: offer.sourceUrl ? `engine v1: ${offer.sourceUrl}` : 'engine v1 research',
    },
  };
}
