/**
 * The Home subtitle. "All rooms stocked" is a reward for a genuinely healthy
 * org — an org tracking nothing has nothing to attend to, which is not the
 * same fact and must not read as one.
 */
export interface DashboardSubtitleInput {
  trackedItems: number;
  /**
   * Whether `trackedItems` is a real read rather than a failed count
   * coerced to 0. Defaults to `true` so existing callers/tests that only
   * exercise the counted-zero case don't need to pass it. When `false`, the
   * "nothing tracked" branch is skipped — an unknown count must never be
   * read as an empty org.
   */
  trackedItemsKnown?: boolean;
  attention: number;
  rooms: number;
  /**
   * Live items with no target. Nothing without a target can ever read as low, so
   * with nothing flagged this is the next step rather than an all-clear.
   */
  untargetedItems?: number;
  /**
   * Whether this person can set targets in bulk (owners and managers). Everyone else
   * sets an item's target on its own page.
   */
  canSetTargets?: boolean;
}

export function dashboardSubtitle({
  trackedItems,
  trackedItemsKnown = true,
  attention,
  rooms,
  untargetedItems = 0,
  canSetTargets = false,
}: DashboardSubtitleInput): string {
  if (trackedItemsKnown && trackedItems === 0) {
    return 'Nothing tracked yet — add your first items and ProcureMate takes it from there.';
  }
  if (attention === 0 && untargetedItems > 0) {
    const items = untargetedItems === 1 ? '1 item has' : `${untargetedItems} items have`;
    // Owners and managers get the Set targets button beside this line; everyone else
    // gets a link to the first item's page, where anyone may set its target.
    return canSetTargets
      ? `${items} no target —`
      : `${items} no target — set one on the item’s page, so ProcureMate can tell you when stock runs low.`;
  }
  if (attention === 0) {
    return 'No inventory actions flagged — review counts and targets in Inventory.';
  }
  return `${attention} ${attention === 1 ? 'item needs' : 'items need'} attention across ${rooms} ${
    rooms === 1 ? 'room' : 'rooms'
  } — ask Argus, or pick up where it's flagged below.`;
}
