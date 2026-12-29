/**
 * Inventory list ordering.
 *
 * The list header showed a static pill reading "Sort: Recent scan". It was a
 * plain <div> with no handler, and the claim was false — `listInventory` orders
 * by display_name. So the one thing it told the user about the list was wrong.
 * These are the orders it can actually apply.
 */
export const INVENTORY_SORTS = [
  { value: 'name', label: 'Name (A–Z)' },
  { value: 'recent', label: 'Recently updated' },
  { value: 'low', label: 'Lowest stock first' },
] as const;

export type InventorySort = (typeof INVENTORY_SORTS)[number]['value'];

export const DEFAULT_INVENTORY_SORT: InventorySort = 'name';

export function isInventorySort(v: string | undefined): v is InventorySort {
  return INVENTORY_SORTS.some((s) => s.value === v);
}

export function resolveInventorySort(v: string | undefined): InventorySort {
  return isInventorySort(v) ? v : DEFAULT_INVENTORY_SORT;
}

export interface SortableRow {
  name: string;
  quantity: number;
  reorderPoint: number | null;
  /** ISO timestamp of the last change, if the row has ever been touched. */
  lastUpdatedAt: string | null;
}

/**
 * How short a row is relative to its par, as a fraction. Rows with no par have
 * nothing to be short of, so they sort after every row that does — a par-less
 * item is not "healthy", it is simply not being tracked against a target.
 */
function shortfall(r: SortableRow): number {
  if (r.reorderPoint === null || r.reorderPoint <= 0) return Number.POSITIVE_INFINITY;
  return r.quantity / r.reorderPoint;
}

function compareInventory(sort: InventorySort, a: SortableRow, b: SortableRow): number {
  switch (sort) {
    case 'name':
      return a.name.localeCompare(b.name);
    case 'recent': {
      // Never-updated rows sort last rather than pretending to be the oldest.
      const at = a.lastUpdatedAt ? Date.parse(a.lastUpdatedAt) : Number.NEGATIVE_INFINITY;
      const bt = b.lastUpdatedAt ? Date.parse(b.lastUpdatedAt) : Number.NEGATIVE_INFINITY;
      if (at !== bt) return bt - at;
      return a.name.localeCompare(b.name);
    }
    case 'low': {
      const as = shortfall(a);
      const bs = shortfall(b);
      if (as !== bs) return as - bs;
      return a.name.localeCompare(b.name);
    }
  }
}

/** Stable sort — ties fall back to name inside `compareInventory`. */
export function sortInventory<T extends SortableRow>(sort: InventorySort, rows: T[]): T[] {
  return [...rows].sort((a, b) => compareInventory(sort, a, b));
}
