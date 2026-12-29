/**
 * Location-aware rollups shared by the Home and Inventory screens (Location
 * Spec v1 §4, §6). Pure functions over already-derived item status so they are
 * trivially unit-testable and free of any Supabase / React coupling.
 *
 * Severity model (matches the existing dashboard + status tiers):
 *   - "critical"  item is at/below par           (ItemStatus 'running_low')
 *   - "low"       item is within 1.5× of par     (ItemStatus 'getting_low')
 *   - "none"      everything else — including 'no_target' (no reorder point set):
 *                 an unmeasured item contributes to NO critical/low rollup, and a
 *                 room of unmeasured items is calm, not red (PM-432)
 *
 * A "product" is a logical supply (canonical_item_id, or normalized name when
 * uncanonicalized). The same product can have separate item records in multiple
 * locations with independent counts — that is what powers the multi-room views.
 */
import type { ItemStatus } from '@/lib/inventory/status';
import type { ItemVerdict } from '@/lib/inventory/reorder-engine';
import { boardSeverity, type DisplaySeverity } from '@/lib/design/severity';

export type Severity = 'critical' | 'low' | 'none';

export function severityOf(status: ItemStatus): Severity {
  if (status === 'running_low') return 'critical';
  if (status === 'getting_low') return 'low';
  return 'none';
}

/** Sort key: critical (0) before low (1) before none (2). */
function severityRank(s: Severity): number {
  return s === 'critical' ? 0 : s === 'low' ? 1 : 2;
}

/** One location-scoped inventory record, the atom every rollup is built from. */
export interface LocationItem {
  id: string;
  name: string;
  catKey: string;
  /** Raw category label (null when unset) — for the category pill / "Set category". */
  category: string | null;
  /** Unit label (e.g. "pack", "can"); '' when unset. */
  unit: string;
  /** canonical_item_id, or a normalized name fallback for uncanonicalized items. */
  productKey: string;
  /** Raw canonical_item_id (null for uncanonicalized "help me" items). */
  canonicalItemId: string | null;
  locationId: string | null;
  locationName: string;
  cameraLive: boolean;
  status: ItemStatus;
  quantity: number;
  par: number;
  /** Raw reorder_point (null/0 = no par set); `par` carries the display fallback. */
  reorderPoint: number | null;
  daysLeft: number | null;
  /** Human "re-order in ~N" label from status derivation. */
  daysLabel: string;
  /** Rounded units consumed per week over the last 30d, null when no usage. */
  usagePerWeek: number | null;
}

export interface LocationRollup {
  locationId: string;
  name: string;
  cameraLive: boolean;
  itemCount: number;
  belowParCount: number;
  criticalCount: number;
  /** Below par here but coverable by a sibling room's surplus — a move, not a buy. */
  moveCount: number;
  lowCount: number;
  /** Items in this room with a real par (reorder_point > 0) set. */
  parSet: number;
  /** Total items — par coverage reads as parSet / parTotal (== itemCount). */
  parTotal: number;
  worst: Severity;
}

/**
 * Per-location rollups for the "Your locations" cards (§4.3), the hero alert
 * rows (§4.2), and the filter-chip badges (§5.2). One entry per location that
 * has at least one item; sorted worst-severity first, then name.
 */
export function buildLocationRollups(
  items: LocationItem[],
  locations: { id: string; name: string; cameraLive: boolean }[],
  /**
   * Per-item verdicts keyed by inventory_items.id. When given, a room shortfall
   * the facility can cover by a transfer counts as `moveCount` (not critical) —
   * keeping the room badges in step with the facility-wide Critical stat. Omit
   * for the legacy status-only rollup (every below-par item is critical/low).
   */
  verdicts?: Map<string, ItemVerdict>,
): LocationRollup[] {
  const byLoc = new Map<string, LocationRollup>();
  for (const loc of locations) {
    byLoc.set(loc.id, {
      locationId: loc.id,
      name: loc.name,
      cameraLive: loc.cameraLive,
      itemCount: 0,
      belowParCount: 0,
      criticalCount: 0,
      moveCount: 0,
      lowCount: 0,
      parSet: 0,
      parTotal: 0,
      worst: 'none',
    });
  }
  for (const it of items) {
    if (!it.locationId) continue;
    const roll = byLoc.get(it.locationId);
    if (!roll) continue;
    roll.itemCount += 1;
    roll.parTotal += 1;
    if (it.reorderPoint != null && it.reorderPoint > 0) roll.parSet += 1;
    let sev: DisplaySeverity;
    if (verdicts) {
      sev = boardSeverity(it.status, verdicts.get(it.id));
    } else {
      const s = severityOf(it.status);
      sev = s === 'critical' ? 'crit' : s === 'low' ? 'low' : 'ok';
    }
    if (sev === 'crit') {
      roll.criticalCount += 1;
      roll.belowParCount += 1;
    } else if (sev === 'move') {
      roll.moveCount += 1;
      roll.belowParCount += 1;
    } else if (sev === 'low') {
      roll.lowCount += 1;
      roll.belowParCount += 1;
    }
    roll.worst =
      roll.criticalCount > 0
        ? 'critical'
        : roll.moveCount > 0 || roll.lowCount > 0
          ? 'low'
          : 'none';
  }
  return Array.from(byLoc.values()).sort((a, b) => {
    const r = severityRank(a.worst) - severityRank(b.worst);
    if (r !== 0) return r;
    return a.name.localeCompare(b.name);
  });
}
