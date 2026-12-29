/** Cheapest store and pack price for the Restock card.
 * Pure, fed preloaded offers so there is no per-card database read. */

import { productPageKey } from './compare-stores-model';
import { landedPackPrice, normalizePackSize } from './pack';

export interface CardOffer {
  vendorId: string;
  vendorName: string;
  /** Pack-amortized landed cost per unit. */
  landedUnit: number;
  /** Units in one purchasable pack. 1 (or absent) = sold singly. */
  packSize?: number | null;
  /** Verified product-page URL for this offer, when the price row carries one. */
  sourceUrl?: string | null;
  /** The retailer's own photo saved with this quote (PM-520), when it has one. */
  imageUrl?: string | null;
  /**
   * The seller is flagged "verify before ordering": the ordering rail refuses
   * it (`retailer_order_prepare`, 409 `vendor_unverified`) until someone
   * verifies it, the same rule Compare stores applies.
   */
  verifyBeforeOrdering?: boolean;
}

export interface OfferSummary {
  hasVendors: boolean;
  /**
   * Stores as Compare stores lists them: one per vendor, and vendors whose
   * quotes point at the same product page counted once.
   */
  storeCount: number;
  /**
   * Landed/unit of the offer the card quotes and quick-add buys: the cheapest
   * one the ordering rail accepts, else the cheapest of all.
   */
  min: number;
  bestVendor: string | null;
  bestVendorId: string | null;
  /**
   * Every seller is flagged for verification, so the quoted offer is bought at
   * the store (the cart line's `buyAtStore`), never sent to be refused.
   */
  bestNeedsVerification: boolean;
  /** The quoted offer is also the cheapest of all, so "Lowest price found" is true. */
  bestIsLowest: boolean;
  /**
   * Product page for the cheapest offer, or null when that offer has no
   * verified URL. Never borrowed from another vendor — a link must point at the
   * price the card is showing.
   */
  bestUrl: string | null;
  /**
   * The product's picture (PM-520). Source priority: the quoted offer's own
   * retailer photo, else the photo of the cheapest other current offer that
   * has one. Every offer here is a quote for this same product, so any of
   * their retailer photos shows it; null means the card shows its icon.
   */
  bestImageUrl: string | null;
  /**
   * Pack of the CHEAPEST offer — the one the card quotes and quick-add buys.
   * Comparison stays per unit (a 21-count and a 30-count are otherwise
   * incomparable); these two describe what that winning offer actually sells.
   */
  bestPackSize: number;
  /** What one pack of the cheapest offer costs. */
  bestPackPrice: number;
}

const EMPTY: OfferSummary = {
  hasVendors: false,
  storeCount: 0,
  min: 0,
  bestVendor: null,
  bestVendorId: null,
  bestNeedsVerification: false,
  bestIsLowest: false,
  bestUrl: null,
  bestImageUrl: null,
  bestPackSize: 1,
  bestPackPrice: 0,
};

/**
 * Which of two offers gets quoted: a seller the ordering rail accepts (not
 * flagged "verify before ordering") before one it refuses, then the cheaper.
 * The one rule for Restock's card (and so quick-add, "Add all" and the alert's
 * deep link) and for the Buy board's `found` price that Inventory's "Needs
 * attention" shows, so the two never quote different stores.
 */
export function quotesBefore(
  a: { cost: number; flagged: boolean },
  b: { cost: number; flagged: boolean },
): boolean {
  if (a.flagged !== b.flagged) return !a.flagged;
  return a.cost < b.cost;
}

export function buildOfferSummary(offers: CardOffer[]): OfferSummary {
  if (offers.length === 0) return EMPTY;
  // One entry per vendor at its cheapest landed price.
  const byVendor = new Map<string, CardOffer>();
  for (const o of offers) {
    const prev = byVendor.get(o.vendorId);
    if (!prev || o.landedUnit < prev.landedUnit) byVendor.set(o.vendorId, o);
  }
  const unique = [...byVendor.values()].sort((a, b) => a.landedUnit - b.landedUnit);
  // Quick-add, "Add all" and the alert's deep link buy what the card quotes, so
  // the card quotes a seller the rail will accept whenever one exists.
  const asQuote = (o: CardOffer) => ({
    cost: o.landedUnit,
    flagged: o.verifyBeforeOrdering === true,
  });
  const best = unique.reduce((a, b) => (quotesBefore(asQuote(b), asQuote(a)) ? b : a));
  const min = best.landedUnit;
  // "Amazon" and "amazon.com" are separate vendor rows for one listing; the
  // modal the card opens shows them as one store, so count them once.
  const pages = new Set<string>();
  let storeCount = 0;
  for (const o of unique) {
    const page = productPageKey(o.sourceUrl);
    if (page === null || !pages.has(page)) storeCount += 1;
    if (page !== null) pages.add(page);
  }
  return {
    hasVendors: true,
    storeCount,
    min,
    bestVendor: best.vendorName,
    bestVendorId: best.vendorId,
    bestNeedsVerification: best.verifyBeforeOrdering === true,
    bestIsLowest: min <= unique[0]!.landedUnit,
    bestUrl: best.sourceUrl ?? null,
    bestImageUrl: best.imageUrl ?? unique.find((o) => o.imageUrl)?.imageUrl ?? null,
    bestPackSize: normalizePackSize(best.packSize),
    bestPackPrice: landedPackPrice(min, best.packSize),
  };
}
