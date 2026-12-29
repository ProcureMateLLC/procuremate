import type { OptimizationMode } from '@/lib/buy-agent/modes';
import type { ActiveRecRow } from './reads';

type UrgencyLevel = 'low' | 'medium' | 'high' | 'critical';

const URGENCY_RANK: Record<UrgencyLevel, number> = {
  critical: 4,
  high: 3,
  medium: 2,
  low: 1,
};

/**
 * Choose the best rec in a group, honoring the mode's priority. Generic over the
 * minimal shape so it serves BOTH the buy board (BoardRec) and Mate (ActiveRecRow)
 * — relocated here from lib/buy/board.ts so the ranking can never drift between
 * the two surfaces. cheapest = pure landed cost; smart/consolidated = urgency then landed.
 */
export function pickBestRec<
  T extends { urgency_level: UrgencyLevel; suggested_landed_cost: number },
>(recs: T[], mode: OptimizationMode): T {
  const byLanded = (a: T, b: T) => a.suggested_landed_cost - b.suggested_landed_cost;
  const byUrgencyThenLanded = (a: T, b: T) => {
    const u = URGENCY_RANK[b.urgency_level] - URGENCY_RANK[a.urgency_level];
    return u !== 0 ? u : byLanded(a, b);
  };
  const cmp = mode === 'cheapest' ? byLanded : byUrgencyThenLanded;
  return [...recs].sort(cmp)[0]!;
}

/**
 * Collapse active recs to one best rec per canonical product (mode-aware), the
 * same dedup the buy board applies. Pure dedup — callers apply their own
 * savings/stockout filters on top. Recs with no canonical_item_id group by their
 * own inventory_item_id, so distinct uncatalogued items are never merged.
 */
export function canonicalActiveRecs(recs: ActiveRecRow[], mode: OptimizationMode): ActiveRecRow[] {
  const groups = new Map<string, ActiveRecRow[]>();
  for (const r of recs) {
    const key = r.canonical_item_id ?? `item:${r.inventory_item_id}`;
    const g = groups.get(key);
    if (g) g.push(r);
    else groups.set(key, [r]);
  }
  return [...groups.values()].map((g) => pickBestRec(g, mode));
}
