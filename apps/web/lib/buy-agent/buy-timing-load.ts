/**
 * IO shell for the buy-timing assessment (moved from lib/chat/tools/reads.ts so
 * the item page and the Argus "should I buy" tool share ONE loader). Reads the
 * item, its 90-day price series, and its 60-day consumption burn, then runs the
 * pure assessBuyTiming. Reads only — never places an order.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { PriceContext } from '@procuremate/shared-types';
import { computePriceContext, type PricePoint } from './price-context';
import { computeBurnRate } from './burn-rate';
import { loadEligibleConsumption } from './consumption-load';
import { assessBuyTiming, type BuyTimingSignal, type BuyTimingConfidence } from './buy-timing';

interface Sb {
  from: SupabaseClient['from'];
}

const BUY_TIMING_PRICE_WINDOW_DAYS = 90;
const BUY_TIMING_BURN_WINDOW_DAYS = 60;

export interface BuyTimingReport {
  itemName: string;
  priceContext: PriceContext | null;
  coverageDays: number | null;
  quantityOnHand: number;
  unitsPerDay: number | null;
  signal: BuyTimingSignal;
  confidence: BuyTimingConfidence;
  missingData: string[];
}

interface VendorPriceRow {
  unit_price: number | null;
  pack_size: number | null;
  shipping: number | null;
  source: string | null;
  quoted_at: string;
  is_current: boolean;
}

/**
 * Per-item buy-timing: is now a good time to buy this item? Fuses the
 * price-vs-90-day-baseline context with days-of-coverage into a buy/wait signal
 * with confidence. itemId-scoped (matches item-prices + the engine's per-item
 * burn).
 */
export async function loadBuyTiming(
  sb: Sb,
  organizationId: string,
  itemId: string,
): Promise<BuyTimingReport> {
  const { data: item, error: itemErr } = await sb
    .from('inventory_items')
    .select('display_name, quantity_on_hand')
    .eq('id', itemId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (itemErr) throw new Error(itemErr.message);
  const itemRow = item as { display_name?: string | null; quantity_on_hand?: number | null } | null;
  const itemName = (itemRow?.display_name ?? 'item').trim() || 'item';
  const quantityOnHand = Number(itemRow?.quantity_on_hand ?? 0);

  const priceSince = new Date(Date.now() - BUY_TIMING_PRICE_WINDOW_DAYS * 86_400_000).toISOString();
  const { data: priceData, error: priceErr } = await sb
    .from('vendor_prices')
    .select('unit_price, pack_size, shipping, source, quoted_at, is_current')
    .eq('inventory_item_id', itemId)
    .eq('organization_id', organizationId)
    .is('comparison_evidence', null)
    .gte('quoted_at', priceSince);
  if (priceErr) throw new Error(priceErr.message);
  const priceRows = (priceData ?? []) as VendorPriceRow[];

  const unitLanded = (r: VendorPriceRow): number =>
    (r.unit_price ?? 0) + (r.shipping ?? 0) / Math.max(r.pack_size ?? 1, 1);
  const usable = priceRows.filter((r) => r.unit_price != null && r.unit_price > 0);
  const history: PricePoint[] = usable.map((r) => ({
    unitLandedCost: unitLanded(r),
    packSize: r.pack_size ?? 1,
    source: r.source,
    observedAt: r.quoted_at,
  }));
  const liveLanded = usable
    .filter((r) => r.is_current)
    .map(unitLanded)
    .sort((a, b) => a - b);
  const currentLanded = liveLanded[0] ?? null;
  const otherLiveOffers = liveLanded.slice(1);
  const priceContext = computePriceContext({ history, currentLanded, otherLiveOffers });

  const burnSince = new Date(Date.now() - BUY_TIMING_BURN_WINDOW_DAYS * 86_400_000).toISOString();
  // Undo pairs are not consumption (PM-451): a 'correction' row reverses an
  // earlier change, so both the correction and the row it reversed are
  // excluded — counting a corrected phantom "take" as burn would inflate the
  // urgency the correction existed to fix. Nor is a move between rooms. The
  // rule lives in consumption.ts, shared by every usage reader.
  const changes =
    (
      await loadEligibleConsumption(sb, organizationId, { since: burnSince, itemIds: [itemId] })
    ).get(itemId) ?? [];
  const burn = computeBurnRate(changes, BUY_TIMING_BURN_WINDOW_DAYS);

  const assessment = assessBuyTiming({
    priceContext,
    quantityOnHand,
    unitsPerDay: burn.unitsPerDay,
    burnDataPoints: burn.dataPoints,
  });

  return {
    itemName,
    priceContext,
    coverageDays: assessment.coverageDays,
    quantityOnHand,
    unitsPerDay: burn.unitsPerDay,
    signal: assessment.signal,
    confidence: assessment.confidence,
    missingData: assessment.missingData,
  };
}
