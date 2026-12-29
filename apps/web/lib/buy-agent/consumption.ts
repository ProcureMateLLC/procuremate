/**
 * What counts as USING stock (PM-539). This is the one definition every usage
 * reader shares (PM-551: buy timing, purchase signals, reorder-by dates, the item
 * page, Locations, Inventory, Reports and par tuning), so two surfaces can never
 * disagree about how fast a product is being used.
 *
 * A change is consumption only when it is a decrease that someone did not take
 * back and that did not just move the stock to another room:
 *  - a restock or a zero change is not usage;
 *  - a `correction` is the undo of an earlier change, never usage itself;
 *  - an original that was later undone never happened;
 *  - a room-to-room move takes stock out of one room and puts it in another.
 */
import { z } from 'zod';
import type { QuantityChange } from './burn-rate';
import type { ConsumptionSubtype } from './consumption-coverage';

/** The `inventory_changes` columns the definition reads. */
export interface InventoryChangeRow {
  id: string;
  inventory_item_id: string;
  quantity_delta: number;
  source: string | null;
  transfer_id: string | null;
  created_at: string;
  source_effective_at?: string | null;
  source_business_date?: string | null;
  is_historical?: boolean;
  consumption_subtype?: string | null;
  consumption_eligible?: boolean | null;
  consumption_context?: unknown;
}

/**
 * Transfer sources. Every move stamps a `transfer_id` on both of its rows, but
 * the id is `on delete set null`, so a row whose transfer event was deleted is
 * still a move by its source.
 */
export const TRANSFER_SOURCES: ReadonlySet<string> = new Set(['internal_transfer', 'transfer']);

export function isEligibleConsumption(
  row: InventoryChangeRow,
  reversedIds: ReadonlySet<string>,
): boolean {
  const context = row.consumption_context;
  if (
    context !== null &&
    typeof context === 'object' &&
    'ownAnalytics' in context &&
    context.ownAnalytics === false
  )
    return false;
  return (
    Number.isFinite(row.quantity_delta) &&
    row.quantity_delta < 0 &&
    row.consumption_eligible !== false &&
    (!row.is_historical || row.consumption_eligible === true) &&
    row.source !== 'correction' &&
    !reversedIds.has(row.id) &&
    row.transfer_id === null &&
    !TRANSFER_SOURCES.has(row.source ?? '')
  );
}

/** Eligible rows grouped by inventory item, as burn-rate changes. */
export function selectConsumption(
  rows: readonly InventoryChangeRow[],
  reversedIds: ReadonlySet<string>,
  window: { start: string; end: string } | null = null,
): Map<string, QuantityChange[]> {
  const byItem = new Map<string, QuantityChange[]>();
  for (const row of rows) {
    if (!isEligibleConsumption(row, reversedIds)) continue;
    const time = consumptionTime(row);
    if (!time) continue;
    if (
      window &&
      (time.date.getTime() >= Date.parse(window.end) ||
        (time.precision === 'date'
          ? time.date.getTime() + 86_400_000 <= Date.parse(window.start)
          : time.date.getTime() < Date.parse(window.start)))
    )
      continue;
    const changes = byItem.get(row.inventory_item_id) ?? [];
    changes.push({
      quantityDelta: row.quantity_delta,
      createdAt: time.date,
      usage: {
        seriesKey: row.inventory_item_id,
        precision: time.precision,
        subtype: consumptionSubtype(row),
        coverage: row.consumption_context ?? null,
        window,
      },
    });
    byItem.set(row.inventory_item_id, changes);
  }
  return byItem;
}

export function consumptionTime(row: InventoryChangeRow) {
  if (
    row.source_effective_at !== null &&
    row.source_effective_at !== undefined &&
    !z.iso.datetime({ offset: true }).safeParse(row.source_effective_at).success
  )
    return null;
  if (
    row.source_business_date !== null &&
    row.source_business_date !== undefined &&
    !z.iso.date().safeParse(row.source_business_date).success
  )
    return null;
  const precision = row.source_effective_at
    ? ('instant' as const)
    : row.source_business_date
      ? ('date' as const)
      : ('recorded_local' as const);
  if (row.is_historical && precision === 'recorded_local') return null;
  const value =
    row.source_effective_at ??
    (row.source_business_date ? row.source_business_date + 'T00:00:00Z' : row.created_at);
  const date = new Date(value);
  return Number.isFinite(date.getTime()) ? { date, precision } : null;
}

function consumptionSubtype(row: InventoryChangeRow): ConsumptionSubtype {
  if (
    row.consumption_subtype === 'sale' ||
    row.consumption_subtype === 'waste' ||
    row.consumption_subtype === 'internal_consumption'
  )
    return row.consumption_subtype;
  if (row.source === 'waste') return 'waste';
  if (row.source === 'sale') return 'sale';
  if (row.source === 'kitchen_use') return 'internal_consumption';
  return 'unknown';
}
