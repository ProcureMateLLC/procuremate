/**
 * Which inventory view to show — "By room" (buildings and rooms, each showing
 * what is in it) or "By item" (one row per product, with where it lives).
 *
 * Pure so it's unit-tested directly; the page reads the `?view=` param, the
 * `pm-inv-view` cookie, and whether any list-only filter is active, then calls
 * this. Precedence keeps deep links working (a low-stock/category link lands on
 * the item list where the filter applies) while remembering the user's choice.
 */

export type InventoryView = 'list' | 'room';

/** Cookie that persists the user's inventory view choice across visits. */
export const INVENTORY_VIEW_COOKIE = 'pm-inv-view';

/**
 * `?view=all` is the legacy spelling of the item list, still emitted by the
 * `/locations` redirect and live in user bookmarks. Accept it as an alias so
 * those links keep landing where they always did.
 */
function asView(value: string | undefined): InventoryView | null {
  if (value === 'list' || value === 'all') return 'list';
  if (value === 'room') return 'room';
  return null;
}

export function resolveInventoryView(input: {
  /** The `?view=` search param, if any. */
  viewParam?: string;
  /** The persisted preference cookie, if any. */
  cookieView?: string;
  /** True when a list-only filter (tab≠all, category, location, zone, search) is set. */
  hasListFilters: boolean;
}): InventoryView {
  // 1. An explicit choice in the URL always wins.
  const explicit = asView(input.viewParam);
  if (explicit) return explicit;

  // 2. A list-only filter only makes sense in the item list — land there so the
  //    filter actually applies (fixes low-stock / category deep links).
  if (input.hasListFilters) return 'list';

  // 3. Otherwise honor the remembered preference, then the room default.
  return asView(input.cookieView) ?? 'room';
}
