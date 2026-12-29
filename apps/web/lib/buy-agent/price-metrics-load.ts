/**
 * IO shell for the price-history metrics engine. Reuses the existing
 * price_history_for_item RPC (org-guarded, RLS-scoped) as the price time-series;
 * shapes rows into PricePoint[] and runs the pure computePriceMetrics.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import type { PricePoint } from './price-context';
import { computePriceMetrics, type PriceMetrics } from './price-metrics';

/** Summary stats (min/max/avg/median/volatility) span this trailing window. */
const PRICE_METRICS_LOOKBACK_DAYS = 365;

export async function loadPriceMetrics(
  sb: SupabaseClient<Database>,
  orgId: string,
  itemId: string,
  now: Date,
): Promise<PriceMetrics> {
  const since = new Date(now.getTime() - PRICE_METRICS_LOOKBACK_DAYS * 86_400_000).toISOString();
  const { data, error } = await sb.rpc('price_history_for_item', {
    p_org: orgId,
    p_item: itemId,
    p_since: since,
  });
  if (error) throw new Error(error.message);
  const points: PricePoint[] = (data ?? []).map((r) => ({
    unitLandedCost: r.unit_landed_cost,
    packSize: r.pack_size,
    source: r.source,
    observedAt: r.observed_at,
  }));
  return computePriceMetrics(points, now);
}
