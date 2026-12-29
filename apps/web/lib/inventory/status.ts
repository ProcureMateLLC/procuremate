/**
 * Derived status + usage rate for an inventory item.
 *
 * Status tiers match the design mockups:
 *   - "help_me"     unidentified item (no canonical link, came from camera)
 *   - "no_target"   no reorder point set (null or 0) — unmeasured at ANY quantity
 *   - "running_low" quantity <= reorder_point * 0.5
 *   - "getting_low" quantity < reorder_point
 *   - "overstocked" quantity >= reorder_point * 10
 *   - "plenty"      everything else
 *
 * "Critical"/"Low" are reserved for measurement against a target the user
 * actually set (PM-432): an item with no reorder point is `no_target` — calm,
 * neutral, and nudging toward setting one — never `running_low`/`getting_low`.
 * This supersedes the PM-160 heuristic that read par-less items as low at small
 * quantities (the old `NO_PAR_LOW_THRESHOLD = 5`); that constant and the
 * `effectivePar` fallback to it are gone on purpose — do not reintroduce them.
 *
 * Days remaining uses the shared eligible-consumption rate. Unknown coverage
 * produces no rate and no days estimate (UI shows "—").
 */

export type ItemStatus =
  'running_low' | 'getting_low' | 'plenty' | 'overstocked' | 'help_me' | 'no_target';

export interface ItemStatusInput {
  quantity_on_hand: number;
  reorder_point: number | null;
  canonical_item_id?: string | null;
  /** Shared C08 rate over verified time; null/absent means unknown. */
  unitsPerDay?: number | null;
  /** Marker for camera-detected but uncanonicalized items. */
  is_help_me?: boolean;
}

export interface ItemStatusResult {
  status: ItemStatus;
  /** Approximate days of supply remaining, or null if we don't know. */
  daysRemaining: number | null;
  /** Human-friendly "~2 days" / "~3 weeks" / "unknown". */
  daysLabel: string;
}

export function deriveItemStatus(input: ItemStatusInput): ItemStatusResult {
  const qty = input.quantity_on_hand;
  const reorder = input.reorder_point;

  let status: ItemStatus;
  if (input.is_help_me) {
    status = 'help_me';
  } else if (reorder != null && reorder > 0) {
    if (qty <= reorder * 0.5) status = 'running_low';
    else if (qty < reorder) status = 'getting_low';
    else if (qty >= reorder * 10) status = 'overstocked';
    else status = 'plenty';
  } else {
    // No reorder point set — unmeasured at every quantity, even zero: an empty
    // par-less room is "no target", not critical (PM-432, superseding PM-160).
    status = 'no_target';
  }

  const dailyRate = input.unitsPerDay;
  let daysRemaining: number | null = null;
  let daysLabel = 'unknown';
  if (dailyRate != null && Number.isFinite(dailyRate) && dailyRate > 0 && qty > 0) {
    // Floor at 1: a positive on-hand count should never read "out" just because
    // the burn rate rounds days-of-supply down to zero.
    daysRemaining = Math.max(1, Math.round(qty / dailyRate));
    daysLabel = formatDaysLabel(daysRemaining);
  } else if (qty <= 0) {
    daysLabel = 'out';
  }

  return { status, daysRemaining, daysLabel };
}

function formatDaysLabel(days: number): string {
  if (days <= 0) return 'out';
  if (days === 1) return '~1 day';
  if (days < 14) return `~${days} days`;
  const weeks = Math.round(days / 7);
  // Hand off to months at ~5 weeks so "~1 month" is actually reachable and we
  // don't jump straight from "~8 weeks" to "~2 months".
  if (weeks < 5) return weeks === 1 ? '~1 week' : `~${weeks} weeks`;
  const months = Math.round(days / 30);
  return months <= 1 ? '~1 month' : `~${months} months`;
}

export function statusLabel(status: ItemStatus): string {
  switch (status) {
    case 'running_low':
      return 'Running low';
    case 'getting_low':
      return 'Getting low';
    case 'overstocked':
      return 'Overstocked';
    case 'help_me':
      return 'Help me';
    case 'no_target':
      return 'No target';
    case 'plenty':
      return 'Plenty';
  }
}

// Status → presentation (pill/accent/text colors) is handled inline by the
// inventory list component; no shared color helpers are needed here.
