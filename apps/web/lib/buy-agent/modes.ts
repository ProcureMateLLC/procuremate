import type { ItemToResearch } from './compute';
import type { OptimizationMode } from '@procuremate/shared-types';

// Re-exported so existing consumers can keep importing from `@/lib/buy-agent/modes`;
// the single source of truth is the vertical config in @procuremate/shared-types.
export type { OptimizationMode };

export interface ModeContext {
  urgencyByItem: Map<string, 'low' | 'medium' | 'high' | 'critical'>;
  existingVendorItemIds: Set<string>;
}

const URGENCY_RANK: Record<string, number> = { critical: 4, high: 3, medium: 2, low: 1 };

function urgencyRank(id: string, ctx: ModeContext): number {
  return URGENCY_RANK[ctx.urgencyByItem.get(id) ?? 'low'] ?? 1;
}

function hasVendor(id: string, ctx: ModeContext): number {
  return ctx.existingVendorItemIds.has(id) ? 1 : 0;
}

export function applyMode(
  items: ItemToResearch[],
  mode: OptimizationMode,
  ctx: ModeContext,
): ItemToResearch[] {
  const copy = [...items];

  if (mode === 'smart') {
    copy.sort((a, b) => {
      const urgencyDiff = urgencyRank(b.id, ctx) - urgencyRank(a.id, ctx);
      if (urgencyDiff !== 0) return urgencyDiff;
      return hasVendor(b.id, ctx) - hasVendor(a.id, ctx);
    });
  } else if (mode === 'cheapest') {
    copy.sort((a, b) => (b.currentUnitPrice ?? 0) - (a.currentUnitPrice ?? 0));
  } else {
    // consolidated: vendor relationship first, then urgency
    copy.sort((a, b) => {
      const vendorDiff = hasVendor(b.id, ctx) - hasVendor(a.id, ctx);
      if (vendorDiff !== 0) return vendorDiff;
      return urgencyRank(b.id, ctx) - urgencyRank(a.id, ctx);
    });
  }

  return copy;
}

export interface OrgVendor {
  name: string;
  website: string | null;
  tier: number | null;
}

/**
 * Returns the tier numbers the mode is allowed to search.
 * null means "no vendor universe loaded — search freely."
 */
function allowedTiersForMode(mode: OptimizationMode): number[] {
  if (mode === 'consolidated') return [1];
  if (mode === 'smart') return [1, 2];
  return [1, 2, 3]; // cheapest: all tiers
}

/**
 * Build the system-prompt hint that constrains vendor search to the org's
 * approved vendor network, filtered by the optimization mode's tier rules.
 * Falls back to a mode-only hint if no matching vendors exist.
 */
export function buildSearchHint(mode: OptimizationMode, vendors: OrgVendor[]): string {
  const tiers = allowedTiersForMode(mode);

  const allowed = vendors.filter((v) => v.tier === null || tiers.includes(v.tier));

  if (allowed.length === 0) {
    // No org vendors for this mode — generic mode hint only.
    if (mode === 'cheapest') return 'Find the absolute lowest unit cost regardless of vendor.';
    if (mode === 'consolidated')
      return 'Prefer established national distributors the org can consolidate orders with.';
    return 'Prioritize best landed cost from established vendors.';
  }

  const list = allowed.map((v) => v.name).join(', ');
  const tierLabel =
    mode === 'consolidated'
      ? 'Tier 1 (preferred)'
      : mode === 'smart'
        ? 'Tier 1 and Tier 2'
        : 'all tiers';

  const base =
    mode === 'consolidated'
      ? `Only suggest vendors from this org's approved ${tierLabel} network.`
      : mode === 'smart'
        ? `Prefer vendors from this org's ${tierLabel} network; only use others if savings are significant.`
        : `Find the lowest cost from this org's approved vendor network (${tierLabel}).`;

  return `${base} Approved vendors: ${list}.`;
}
