/**
 * Savings-% gate for the "Recommend cheaper suppliers when savings exceed X%"
 * setting. Pure so it's unit-tested directly; the buy-board loader reads the
 * org setting and filters its rec input through this before the (untouched)
 * money engine builds cards.
 *
 * A rec is kept when:
 *   - the threshold is off (≤ 0), or
 *   - we can't compute a percentage (no/zero current price ⇒ don't suppress a
 *     potentially-useful suggestion just because the baseline is unknown), or
 *   - the per-unit savings percentage meets the threshold.
 */
export interface SavingsRecLike {
  current_unit_price: number | null;
  suggested_unit_price: number;
}

/** Per-unit savings percentage vs the current price, or null when uncomputable. */
export function recSavingsPct(rec: SavingsRecLike): number | null {
  const current = rec.current_unit_price;
  if (current == null || current <= 0) return null;
  return ((current - rec.suggested_unit_price) / current) * 100;
}

export function meetsSavingsThreshold(rec: SavingsRecLike, minPct: number): boolean {
  if (!(minPct > 0)) return true;
  const pct = recSavingsPct(rec);
  if (pct == null) return true;
  return pct >= minPct;
}
