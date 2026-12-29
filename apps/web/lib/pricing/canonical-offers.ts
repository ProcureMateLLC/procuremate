import type { SupabaseClient } from '@supabase/supabase-js';
import { landedUnitCost } from '@/lib/buy-agent/compute';

interface Sb {
  from: SupabaseClient['from'];
}

/**
 * Every inventory_items row for the same product as `itemId`.
 *
 * `inventory_items` is per-room stock: the same product in three rooms is three
 * rows sharing a `canonical_item_id`. Vendor prices hang off whichever row they
 * were researched against, so a read scoped to one row can miss offers the Buy
 * card is already counting. Falls back to just the item when it has no canonical
 * id (a "help me" row that hasn't been matched to a product yet).
 */
export async function canonicalSiblingIds(
  sb: Sb,
  organizationId: string,
  itemId: string,
): Promise<string[]> {
  const { data: row, error } = await sb
    .from('inventory_items')
    .select('canonical_item_id')
    .eq('id', itemId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (error) throw new Error(error.message);

  const canonical = (row as { canonical_item_id?: string | null } | null)?.canonical_item_id;
  if (!canonical) return [itemId];

  const { data: siblings, error: sibErr } = await sb
    .from('inventory_items')
    .select('id')
    .eq('organization_id', organizationId)
    .eq('canonical_item_id', canonical)
    .is('removed_at', null);
  if (sibErr) throw new Error(sibErr.message);

  const ids = (siblings ?? []).map((r) => r.id);
  // Always include the requested row, even if it is soft-removed — the caller
  // asked about it explicitly.
  return ids.includes(itemId) ? ids : [itemId, ...ids];
}

export interface VendorOfferRow {
  vendor_id: string;
  unit_price: number;
  shipping: number | null;
  pack_size: number | null;
  [key: string]: unknown;
}

/**
 * Collapse offers from several room-rows to one per vendor, keeping the cheapest
 * landed unit cost — the same number the Buy card quotes as "best of N stores".
 * Without this a product stocked in three rooms would list the same vendor
 * three times.
 */
export function bestOfferPerVendor<T extends VendorOfferRow>(offers: T[]): T[] {
  const best = new Map<string, { offer: T; landed: number }>();
  for (const o of offers) {
    const landed = landedUnitCost({
      unitPrice: o.unit_price,
      packSize: o.pack_size,
      shipping: o.shipping,
    });
    const current = best.get(o.vendor_id);
    if (!current || landed < current.landed) best.set(o.vendor_id, { offer: o, landed });
  }
  return [...best.values()].sort((a, b) => a.landed - b.landed).map((v) => v.offer);
}
