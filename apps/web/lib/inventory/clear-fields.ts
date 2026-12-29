import type { InventoryClearField } from './writes';

/**
 * Which columns a PATCH body is asking to blank out.
 *
 * The item edit sheet sends `null` for a field the user emptied and omits
 * fields it isn't touching. `update_inventory_metadata` coalesces nulls, so
 * before this both cases meant "leave unchanged" — blanking Primary vendor,
 * Brand or the reorder point, or picking "— No zone —", silently did nothing
 * while still reporting Updated.
 *
 * Pure so the absent-vs-explicit-null distinction is tested directly; getting it
 * backwards would either wipe fields nobody touched or resurrect the old bug.
 */
const CLEARABLE = {
  category: 'category',
  zone_id: 'zone_id',
  reorder_point: 'reorder_point',
  unit: 'unit',
  primary_vendor: 'primary_vendor',
  brand: 'brand',
} as const satisfies Record<string, InventoryClearField>;

export function clearFieldsFromPatch(body: Record<string, unknown>): InventoryClearField[] {
  return (Object.keys(CLEARABLE) as (keyof typeof CLEARABLE)[])
    .filter((key) => key in body && body[key] === null)
    .map((key) => CLEARABLE[key]);
}
