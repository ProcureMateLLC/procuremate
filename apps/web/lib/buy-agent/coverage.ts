export interface VendorUnitPrice {
  vendorName: string;
  unitPrice: number;
}

/**
 * Resolve the baseline unit price for an item:
 *   1. the current/primary vendor's price (case-insensitive name match), else
 *   2. the cheapest current price, else
 *   3. null.
 * Per Build Spec §3.5 the baseline is the CURRENT vendor's price, so a cheaper
 * found vendor reads as real savings instead of being swallowed into the baseline.
 */
export function pickBaselineUnitPrice(
  primaryVendorName: string | null,
  prices: VendorUnitPrice[],
): number | null {
  if (prices.length === 0) return null;
  if (primaryVendorName) {
    const target = primaryVendorName.trim().toLowerCase();
    const match = prices.find((p) => p.vendorName.trim().toLowerCase() === target);
    if (match) return match.unitPrice;
  }
  return prices.reduce((min, p) => (p.unitPrice < min ? p.unitPrice : min), prices[0]!.unitPrice);
}

export interface CoverageOpts {
  /** ISO quoted_at of the latest current vendor_price per item id. Absent ⇒ never researched. */
  coveredQuotedAtByItem: Map<string, string>;
  /** Item ids that already have a fresh (non-stale) active rec — skip refresh. */
  freshRecItemIds: Set<string>;
  now: number;
  refreshWindowDays: number;
  /** Max never-researched items to research this sweep (cost/latency guard, not a skip). */
  uncoveredBudget: number;
  /** Max stale covered items to refresh this sweep. */
  refreshCap: number;
}

/**
 * Order items for research: never-researched items first (uncapped by refreshCap,
 * only bounded by uncoveredBudget so one sweep can't fire unbounded calls), then
 * stale covered items (stalest first, capped). Fresh-rec items are excluded from
 * the refresh bucket. Guarantees every item is eventually covered and that a new
 * item is researched promptly.
 */
export function selectCoverage<T extends { id: string }>(items: T[], opts: CoverageOpts): T[] {
  const windowMs = opts.refreshWindowDays * 86_400_000;

  const uncovered = items.filter((it) => !opts.coveredQuotedAtByItem.has(it.id));

  const stale = items
    .filter((it) => {
      const quotedAt = opts.coveredQuotedAtByItem.get(it.id);
      if (!quotedAt) return false; // uncovered handled above
      if (opts.freshRecItemIds.has(it.id)) return false; // fresh rec — leave alone
      return opts.now - new Date(quotedAt).getTime() >= windowMs;
    })
    .sort((a, b) => {
      const ta = new Date(opts.coveredQuotedAtByItem.get(a.id)!).getTime();
      const tb = new Date(opts.coveredQuotedAtByItem.get(b.id)!).getTime();
      return ta - tb; // oldest (stalest) first
    });

  return [
    ...uncovered.slice(0, Math.max(opts.uncoveredBudget, 0)),
    ...stale.slice(0, Math.max(opts.refreshCap, 0)),
  ];
}
