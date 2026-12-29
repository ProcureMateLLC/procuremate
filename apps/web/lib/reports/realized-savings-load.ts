/**
 * IO shell for real-price realized savings. Reads the two CONFIRMED streams —
 * vendor_delivery receipts (real received qty) and invoice-sourced vendor_prices
 * (real paid price) — plus inventory_items.unit_cost (manual baseline), and runs
 * the pure summarizer. Org-scoped by explicit filters + RLS.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import {
  summarizeRealizedSavings,
  type DeliveryReceipt,
  type ItemPriceHistory,
  type PriceObservation,
  type RealizedSavings,
} from './realized-savings';

interface Sb {
  from: SupabaseClient['from'];
}

const LOOKBACK_MS = 365 * 86_400_000;
const RECEIPT_LIMIT = 5000;

function firstName(
  items: { display_name: string | null } | { display_name: string | null }[] | null,
): string {
  const it = (Array.isArray(items) ? items[0] : items) ?? null;
  return (it?.display_name ?? 'item').trim() || 'item';
}

export async function loadRealizedSavings(
  sb: Sb,
  organizationId: string,
  now: Date,
): Promise<RealizedSavings> {
  const since = new Date(now.getTime() - LOOKBACK_MS).toISOString();

  const { data: changeRows, error: changeErr } = await sb
    .from('inventory_changes')
    .select('inventory_item_id, quantity_delta, created_at, inventory_items(display_name)')
    .eq('organization_id', organizationId)
    .eq('source', 'vendor_delivery')
    .gt('quantity_delta', 0)
    .gte('created_at', since)
    .order('created_at', { ascending: false })
    .limit(RECEIPT_LIMIT + 1);
  if (changeErr) throw new Error(changeErr.message);

  const receiptRows = changeRows ?? [];
  const truncated = receiptRows.length > RECEIPT_LIMIT;
  const receipts: DeliveryReceipt[] = receiptRows.slice(0, RECEIPT_LIMIT).map((r) => ({
    itemId: r.inventory_item_id,
    itemName: firstName(r.inventory_items),
    at: r.created_at,
    qty: Math.abs(r.quantity_delta),
  }));
  if (receipts.length === 0) return { total: 0, monthly: [], byItem: [], truncated };

  const itemIds = [...new Set(receipts.map((r) => r.itemId))];

  const [{ data: priceRows, error: priceErr }, { data: itemRows, error: itemErr }] =
    await Promise.all([
      sb
        .from('vendor_prices')
        .select('inventory_item_id, unit_price, quoted_at')
        .eq('organization_id', organizationId)
        .eq('source', 'invoice')
        .gt('unit_price', 0)
        .in('inventory_item_id', itemIds),
      sb
        .from('inventory_items')
        .select('id, unit_cost')
        .eq('organization_id', organizationId)
        .in('id', itemIds),
    ]);
  if (priceErr) throw new Error(priceErr.message);
  if (itemErr) throw new Error(itemErr.message);

  const unitCostById = new Map<string, number | null>(
    (itemRows ?? []).map((r) => [r.id, r.unit_cost]),
  );

  const timelineById = new Map<string, PriceObservation[]>();
  for (const r of priceRows ?? []) {
    if (!r.inventory_item_id) continue;
    const list = timelineById.get(r.inventory_item_id) ?? [];
    list.push({ at: r.quoted_at, unitPrice: Number(r.unit_price) });
    timelineById.set(r.inventory_item_id, list);
  }

  const priceByItem = new Map<string, ItemPriceHistory>();
  for (const itemId of itemIds) {
    const timeline = (timelineById.get(itemId) ?? []).sort(
      (a, b) => new Date(a.at).getTime() - new Date(b.at).getTime(),
    );
    priceByItem.set(itemId, { timeline, unitCost: unitCostById.get(itemId) ?? null });
  }

  return { ...summarizeRealizedSavings(receipts, priceByItem, now), truncated };
}
