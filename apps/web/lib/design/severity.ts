/**
 * Display-severity vocabulary for the airbnb-aqua redesign (spec §3).
 *
 * Collapses the five-tier ItemStatus and the location-rollup severity into the
 * three tiers the UI renders. Severity always uses semantic colors (err/warn/
 * pos) — never aqua.
 *
 * ── CANONICAL "LOW" / "CRITICAL" DEFINITION (source of truth for the site) ──
 * Every visible severity — the Inventory pill, room cards, Locations bubbles,
 * and the dashboard "Critical" count — resolves to one of these tiers. It is a
 * pure quantity-vs-par judgement (see `deriveItemStatus` in lib/inventory/status
 * for the thresholds); do NOT re-derive it per surface.
 *
 *   Critical  "At or below par. Act now."
 *             par set → quantity <= reorder_point
 *             no par  → quantity <= 0 (out)
 *             ...BUT a below-par room the facility can cover from a sibling
 *             room's surplus is `move` (violet), not `crit` — see boardSeverity.
 *             So facility-red Critical == below par AND net short (verdict
 *             `restock`), which is why a room card never outranks the org count.
 *
 *   Low       "Approaching par. Plan to act."
 *             par set → reorder_point < quantity <= reorder_point * 1.5
 *
 *   No target no reorder point set (ItemStatus 'no_target') — neutral, not a
 *             judgement. PM-432: an unmeasured item is never Critical or Low at
 *             ANY quantity (this superseded the PM-160 no-par heuristic), and it
 *             is not "Good" either — nothing was measured.
 *
 *   Good      everything above (`plenty` + `overstocked`).
 *
 * NOT this axis: lib/buy-agent/urgency.ts `UrgencyLevel` ('low'|'medium'|'high'|
 * 'critical') is a *purchasing-timing* signal (days-until-stockout vs lead time,
 * backed by the `urgency_level_t` DB enum). It shares the words but means "how
 * soon to buy", not "how low is stock" — never map one onto the other.
 */
import type { ItemStatus } from '@/lib/inventory/status';
import type { ItemVerdict } from '@/lib/inventory/reorder-engine';

/**
 * Display severity for the airbnb-aqua redesign. Semantic, never aqua (spec §3).
 * Named DisplaySeverity (not Severity) to avoid colliding with the rollup
 * Severity union from lib/locations/aggregate at consumer call sites.
 *
 * `move` (violet) is the rebalance-before-buy tier: a room is below par but the
 * facility holds enough elsewhere, so the fix is a transfer, not a purchase.
 *
 * `no_target` (neutral grey) is the unmeasured tier: no reorder point is set, so
 * there is no judgement to render — calm, and distinct from the earned green 'ok'.
 */
export type DisplaySeverity = 'crit' | 'move' | 'low' | 'ok' | 'no_target';

/**
 * Verdict-aware room severity — the shared classifier behind every per-room badge
 * (Locations bubbles + the Inventory "By room" board), so a room card never calls
 * something "critical" that the facility-wide Critical stat doesn't. Red 'crit' is
 * reserved for a genuine facility shortage (verdict `restock`); a room shortfall a
 * sibling room's surplus covers is 'move' (violet); any other below-par item is
 * 'low'; healthy stock is 'ok'.
 */
export function boardSeverity(
  status: ItemStatus,
  verdict: ItemVerdict | undefined,
): DisplaySeverity {
  if (verdict === 'restock') return 'crit';
  if (verdict === 'move') return 'move';
  if (status === 'running_low' || status === 'getting_low') return 'low';
  // Unmeasured (no reorder point) stays neutral: never red, never earned-green.
  return status === 'no_target' ? 'no_target' : 'ok';
}

export const SEVERITY_LABEL: Record<DisplaySeverity, string> = {
  crit: 'Critical',
  move: 'Move',
  low: 'Low',
  ok: 'Good',
  no_target: 'No target',
};
