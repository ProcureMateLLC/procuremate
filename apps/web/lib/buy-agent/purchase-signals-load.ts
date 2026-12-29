/**
 * IO shell for the purchase-timing signals engine (PM-261). Reads the item's
 * long price series (two years, so the seasonality rule has a chance to see a
 * repeated cycle), its recent consumption events, and quantity on hand, then
 * runs the pure detectPurchaseSignals. Reads only — recommendations are
 * rendered, never written to the board from here.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { computeBurnRate } from './burn-rate';
import { analyzeConsumption } from './consumption-coverage';
import { loadEligibleConsumption } from './consumption-load';
import type { PricePoint } from './price-context';
import { computePriceMetrics } from './price-metrics';
import { detectPurchaseSignals, type PurchaseSignal } from './purchase-signals';

/** Two years back, so a same-month pattern can repeat across cycles. */
const SIGNALS_PRICE_LOOKBACK_DAYS = 730;
/** Matches the usage-spike rule's recent + baseline windows (14 + 45). */
const SIGNALS_USAGE_LOOKBACK_DAYS = 60;

export async function loadPurchaseSignals(
  sb: SupabaseClient<Database>,
  orgId: string,
  itemId: string,
  now: Date,
): Promise<PurchaseSignal[]> {
  const priceSince = new Date(
    now.getTime() - SIGNALS_PRICE_LOOKBACK_DAYS * 86_400_000,
  ).toISOString();
  const usageSince = new Date(
    now.getTime() - SIGNALS_USAGE_LOOKBACK_DAYS * 86_400_000,
  ).toISOString();

  const [priceRes, itemRes, consumption] = await Promise.all([
    sb.rpc('price_history_for_item', { p_org: orgId, p_item: itemId, p_since: priceSince }),
    sb
      .from('inventory_items')
      .select('quantity_on_hand')
      .eq('id', itemId)
      .eq('organization_id', orgId)
      .maybeSingle(),
    loadEligibleConsumption(sb, orgId, {
      since: usageSince,
      until: now.toISOString(),
      itemIds: [itemId],
    }),
  ]);
  if (priceRes.error) throw new Error(priceRes.error.message);
  if (itemRes.error) throw new Error(itemRes.error.message);

  const points: PricePoint[] = (priceRes.data ?? []).map((r) => ({
    unitLandedCost: r.unit_landed_cost,
    packSize: r.pack_size,
    source: r.source,
    observedAt: r.observed_at,
  }));
  // The burn rate and the usage-spike rule read the SAME eligible events, so a
  // move between rooms or an undone take can never look like a usage spike.
  const usage = consumption.get(itemId) ?? [];

  const burn = computeBurnRate(usage, SIGNALS_USAGE_LOOKBACK_DAYS);
  const quantityOnHand = Number(itemRes.data?.quantity_on_hand ?? 0);
  const coverageDays =
    burn.unitsPerDay != null && burn.unitsPerDay > 0
      ? Math.round(quantityOnHand / burn.unitsPerDay)
      : null;

  return detectPurchaseSignals({
    metrics: computePriceMetrics(points, now),
    points,
    usage: analyzeConsumption(usage).status === 'complete' ? usage : [],
    unitsPerDay: burn.unitsPerDay,
    coverageDays,
    now,
  });
}
