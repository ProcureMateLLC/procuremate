import type { UnifiedCard, Urgency } from './unified-board';
import type { ActiveRecRow } from '@/lib/recommendations/reads';
import type { Verdict } from '@procuremate/shared-types';
import { safeHttpUrl } from './safe-url';
import type { ShopExtra } from './shop-extras-load';
import type { ReorderByView } from '@/lib/buy-agent/reorder-by';
import type { RestockStockView } from './restock-health';

/**
 * Serializable per-card prop for the Restock grid — the single
 * server→client contract for a product card. Built from a `UnifiedCard` plus the
 * active rec (for the Approve/Deny/Explain wiring on savings cards).
 */
export interface ShopCardVM {
  key: string;
  itemId: string;
  displayName: string;
  category: string | null;
  urgency: Urgency;
  savings: number | null;
  productUrl: string | null;
  /**
   * The retailer's own photo saved with a current quote (PM-520), shown through
   * the image proxy without scraping the product page. Absent/null: the card
   * falls back to scraping `productUrl`, then its category icon.
   */
  imageUrl?: string | null;
  belowPar: number;
  recId: string | null;
  /** The store the recommendation suggests (`recIdForLine` keeps them together). */
  recVendorId: string | null;
  verdict: Verdict | null;
  why: string | null;
  // Stock and offers from loadShopExtras.
  onHand: number;
  /** Web read-side qualification; never infer a verified zero from missing extras. */
  stock?: RestockStockView;
  par: number;
  hasVendors: boolean;
  storeCount: number;
  priceMin: number;
  bestStore: string | null;
  bestVendorId: string | null;
  /**
   * Every seller is flagged "verify before ordering", so what this card quotes
   * is bought at the store: its cart line is `buyAtStore`, never sent.
   */
  bestNeedsVerification: boolean;
  /** The quoted offer is the cheapest of all ("Lowest price found"). */
  bestIsLowest: boolean;
  /** Units in one purchasable pack of the quoted offer (1 = sold singly). */
  packSize: number;
  /** What one pack costs — the figure the store will actually charge. */
  packPrice: number;
  /**
   * When to order so it arrives before the product runs out (PM-539): the
   * earliest dated plan among its buildings when all are qualified. An uncertain
   * building keeps its shared count/history explanation instead of a date.
   * Null when the plan is unavailable or an internal move fixes it.
   */
  reorderBy: ReorderByView | null;
}

/**
 * The recommendation a cart line may carry: the card's, only when the line
 * buys from the store that recommendation suggests. Checkout advances a
 * carried rec to purchased and Past orders shows the rec's store and price, so
 * a line bought elsewhere carries none; the order's purchase trigger then
 * records a "Purchased through Restock" rec from the order line itself.
 */
export function recIdForLine(
  vm: Pick<ShopCardVM, 'recId' | 'recVendorId'>,
  vendorId: string,
): string | null {
  return vm.recId !== null && vm.recVendorId !== null && vm.recVendorId === vendorId
    ? vm.recId
    : null;
}

export function toShopCardVM(
  u: UnifiedCard,
  recsById: Map<string, ActiveRecRow>,
  extra?: ShopExtra,
  reorderBy: ReorderByView | null = null,
  stock?: RestockStockView,
): ShopCardVM {
  const { card, restock } = u;
  // PM-430: the card's health dot/label describe ITEM HEALTH in the settled
  // vocabulary, not rec urgency. Short of par with an empty room -> critical
  // dot ("Out of stock"); short with stock -> high dot ("Critical"); not short
  // -> low dot ("Healthy"), however exciting the savings rec is.
  const displayUrgency: Urgency =
    restock && restock.totalBuyQty > 0 ? (restock.worstOnhand <= 0 ? 'critical' : 'high') : 'low';
  const rec = card.recId ? (recsById.get(card.recId) ?? null) : null;
  const bestPrice =
    card.state === 'savings' && rec
      ? rec.suggested_landed_cost
      : card.found
        ? card.found.landedCost
        : null;
  const bestVendor =
    card.state === 'savings' && rec
      ? (rec.suggested_vendor?.name ?? null)
      : card.found
        ? card.found.vendorName
        : null;
  return {
    key: card.canonicalKey,
    itemId: card.itemId,
    displayName: card.displayName,
    category: card.category,
    urgency: displayUrgency,
    savings: card.estAnnualSavings,
    // The URL, vendor and price must describe the SAME offer. Never borrow a
    // recommendation URL while quoting a different store's loaded pack price.
    productUrl: extra?.hasVendors
      ? safeHttpUrl(extra.bestUrl)
      : (safeHttpUrl(rec?.source_url) ?? safeHttpUrl(card.found?.sourceUrl)),
    imageUrl: safeHttpUrl(extra?.bestImageUrl),
    belowPar: restock?.totalBuyQty ?? 0,
    recId: card.recId,
    recVendorId: rec?.suggested_vendor_id ?? null,
    verdict: rec?.verdict ?? null,
    why: rec?.why ?? null,
    onHand: extra?.onHand ?? 0,
    stock: stock ?? { onHand: null, needsVerification: true, itemId: card.itemId },
    par: extra?.par ?? 0,
    hasVendors: extra?.hasVendors ?? false,
    storeCount: extra?.storeCount ?? 0,
    priceMin: extra?.min ?? bestPrice ?? 0,
    bestStore: extra?.bestVendor ?? bestVendor,
    packSize: extra?.bestPackSize ?? 1,
    // Falls back to the unit price, which is right for the sold-singly case
    // that most items are.
    packPrice: extra?.bestPackPrice ?? extra?.min ?? bestPrice ?? 0,
    bestVendorId: extra?.bestVendorId ?? null,
    bestNeedsVerification: extra?.bestNeedsVerification ?? false,
    bestIsLowest: extra?.bestIsLowest ?? true,
    reorderBy,
  };
}
