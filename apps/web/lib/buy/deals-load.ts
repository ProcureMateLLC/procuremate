import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { computePriceMetrics, type PriceMetrics } from '@/lib/buy-agent/price-metrics';
import { buildDealsBoard, type DealsBoard } from '@/lib/buy/deals';
import type { UnifiedCard } from '@/lib/buy/unified-board';
import { logger } from '@/lib/logger';

type Sb = SupabaseClient<Database>;

/**
 * Price history for the Deals board, read in ONE query for the whole org.
 *
 * The per-item `price_history_for_item` RPC is the right seam for one product,
 * but Deals asks about every product on the board at once and N round trips
 * would be the N+1 the board can least afford. `vendor_prices` retains history
 * rather than upserting (the `vendor_prices_demote_old` trigger only flips
 * `is_current`), so the same numbers are available in one read.
 */
interface DealsPriceHistory {
  /** Metrics keyed by the buy board's canonical product key. */
  metrics: Map<string, PriceMetrics>;
  /** When the PREVIOUS record low was observed, for "lowest since March". */
  previousLowAt: Map<string, string | null>;
}

/** A year, matching `loadPriceMetrics`' window so the two cannot disagree. */
const WINDOW_DAYS = 365;

export async function loadDealsPriceHistory(
  sb: Sb,
  organizationId: string,
  /** Maps `inventory_items.id` → the board's canonical product key. */
  keyByItemId: Map<string, string>,
): Promise<DealsPriceHistory> {
  const empty: DealsPriceHistory = { metrics: new Map(), previousLowAt: new Map() };
  if (keyByItemId.size === 0) return empty;

  const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000).toISOString();
  const { data, error } = await sb
    .from('vendor_prices')
    .select('inventory_item_id, unit_price, shipping, pack_size, quoted_at, source')
    .eq('organization_id', organizationId)
    .in('inventory_item_id', [...keyByItemId.keys()])
    .gte('quoted_at', since)
    .order('quoted_at', { ascending: false });

  if (error) {
    // Deals is a browsing surface: no history means no deals, not a broken page.
    logger.warn('deals: could not load price history', {
      organizationId,
      error: error.message,
    });
    return empty;
  }

  const pointsByKey = new Map<
    string,
    { landed: number; observedAt: string; packSize: number; source: string | null }[]
  >();
  for (const row of data ?? []) {
    const key = keyByItemId.get(row.inventory_item_id!);
    if (!key) continue;
    const pack = Number(row.pack_size ?? 1) || 1;
    const landed = Number(row.unit_price ?? 0) + Number(row.shipping ?? 0) / pack;
    if (!(landed > 0)) continue;
    const points = pointsByKey.get(key) ?? [];
    points.push({
      landed,
      observedAt: row.quoted_at,
      packSize: pack,
      source: row.source ?? null,
    });
    pointsByKey.set(key, points);
  }

  const metrics = new Map<string, PriceMetrics>();
  const previousLowAt = new Map<string, string | null>();
  const now = new Date();
  for (const [key, points] of pointsByKey) {
    metrics.set(
      key,
      computePriceMetrics(
        points.map((p) => ({
          unitLandedCost: p.landed,
          observedAt: p.observedAt,
          packSize: p.packSize,
          source: p.source,
        })),
        now,
      ),
    );
    // The date of the cheapest observation that is NOT the current one — that is
    // what "lowest since February" is actually claiming.
    const sorted = [...points].sort(
      (a, b) => new Date(b.observedAt).getTime() - new Date(a.observedAt).getTime(),
    );
    const [current, ...earlier] = sorted;
    if (current && earlier.length > 0) {
      const best = earlier.reduce((lowest, p) => (p.landed < lowest.landed ? p : lowest));
      previousLowAt.set(key, best.observedAt);
    } else {
      previousLowAt.set(key, null);
    }
  }

  return { metrics, previousLowAt };
}

/**
 * The Deals board for the cards on the Buy board. One loader, so the web Buy
 * page and the phone's shopping read cannot build it two different ways.
 */
export async function loadDealsBoard(
  sb: Sb,
  organizationId: string,
  cards: readonly UnifiedCard[],
  /** The clock, as ISO — dates each deal's price. */
  now: string,
): Promise<DealsBoard> {
  // Deals needs price history per product. One read for the whole board — the
  // per-item RPC would be an N+1 on the busiest page in the app.
  const dealKeyByItemId = new Map<string, string>();
  for (const u of cards) {
    dealKeyByItemId.set(u.card.itemId, u.card.canonicalKey);
  }
  const { metrics: dealMetrics, previousLowAt: dealPreviousLowAt } = await loadDealsPriceHistory(
    sb,
    organizationId,
    dealKeyByItemId,
  );

  return buildDealsBoard({
    candidates: cards.map((u) => ({
      card: u,
      productKey: u.card.canonicalKey,
      metrics: dealMetrics.get(u.card.canonicalKey) ?? null,
    })),
    // "Worth considering" needs a not-stocked catalogue, which only the explicit
    // store search reaches today; the group simply stays empty until then rather
    // than being filled with guesses.
    consider: [],
    previousLowAt: dealPreviousLowAt,
    now,
  });
}
