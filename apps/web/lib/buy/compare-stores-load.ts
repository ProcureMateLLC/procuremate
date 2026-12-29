import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { UserRole } from '@procuremate/shared-types';
import { canRunResearch } from '@/lib/auth/research-access';
import { hasAiCredit } from '@/lib/ai-credit/gate';
import type { AiMeter } from '@/lib/ai-credit/record';
import { loadVendorOffers } from '@/lib/pricing/vendor-offers-load';
import { loadConnections } from '@/lib/ordering/connections-load';
import { orderingEnabled, zincApiKey } from '@/lib/ordering/config';
import { getZincProductOffers } from '@/lib/ordering/providers/zinc/catalog';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { logger } from '@/lib/logger';
import {
  buildStoreComparison,
  planLiveLookups,
  type LiveLookup,
  type LiveStoreOffer,
  type StoreComparison,
} from './compare-stores-model';

/**
 * The read behind Compare stores (PM-538), shared by the web modal's route and
 * the phone's offers route: the stored research quotes, plus Zinc's live price
 * for each product page on a connected store Zinc can read.
 *
 * A live price spends AI credit, so it is only fetched for someone who can run
 * research (owners and managers), inside the AI rate limit, with credit left.
 * Every refusal and every Zinc failure falls back to the stored quotes — Compare
 * stores never errors because a store could not be checked. With no store
 * connected, which is production's state today, no Zinc call is ever made.
 *
 * Deliberately NOT the grounding for Argus's `place-order`: that reads
 * `loadVendorOffers` directly and must never spend credit to answer.
 */
export interface StoreComparisonRequest {
  organizationId: string;
  itemId: string;
  /** Live store prices spend AI credit: only owners and managers get them. */
  viewer: { userId: string; role: UserRole };
  /** The clock, as ISO: dates each stored quote. */
  now: string;
  /** Explicit read-only presentation; opening price analysis must not spend credit. */
  storedOnly?: boolean;
  /**
   * Days of stock left (PM-539): the product's, as its Buy card dates it, on
   * the web (`loadProductDaysOfStockLeft`); the item's own on the phone's item
   * screen (`loadItemDaysOfStockLeft`).
   * Asked only when a live price says when it would arrive — the one case
   * "Too late" can apply — because answering reads the whole workspace's stock.
   * Omitted → nothing is too late.
   */
  daysOfStockLeft?: () => Promise<number | null>;
}

/**
 * How long Compare stores waits for Zinc. `zincRequest` retries for up to about
 * 94 s; a modal cannot, so a late answer is treated as no answer and the stored
 * quote shows. A late call may still finish and be metered — Zinc charged for it.
 */
const LIVE_BUDGET_MS = 15_000;

async function fetchLive(
  lookups: readonly LiveLookup[],
  organizationId: string,
): Promise<Map<string, LiveStoreOffer>> {
  const ctx = { apiKey: zincApiKey() };
  const meter: AiMeter = { orgId: organizationId };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), LIVE_BUDGET_MS);
  });

  const live = new Map<string, LiveStoreOffer>();
  let missed = 0;
  try {
    await Promise.all(
      lookups.map(async (lookup) => {
        try {
          const answer = await Promise.race([
            getZincProductOffers(lookup.productId, lookup.retailer, ctx, meter),
            deadline,
          ]);
          if (answer === 'late') missed += 1;
          else if (answer) live.set(lookup.key, answer);
        } catch {
          missed += 1;
        }
      }),
    );
  } finally {
    clearTimeout(timer);
  }

  if (missed > 0) {
    logger.warn('compare stores: live store check missed', {
      organizationId,
      missed,
      of: lookups.length,
    });
  }
  return live;
}

/**
 * Whether this viewer may spend credit on live store prices right now: owners
 * and managers, inside the AI rate limit, with credit left. Shared by Compare
 * stores and the verified-offer comparison (PM-654), so both spend alike.
 */
export async function mayCheckLivePrices(
  organizationId: string,
  viewer: { userId: string; role: UserRole },
): Promise<boolean> {
  if (!canRunResearch(viewer.role)) return false;
  // A refusal — 429, or 503 while the limiter's store is down (it fails
  // closed) — means stored quotes, not an error.
  if ((await checkRateLimit(rateLimiters.ai, viewer.userId)) !== null) return false;
  return hasAiCredit(organizationId);
}

export async function loadStoreComparison(
  sb: SupabaseClient<Database>,
  req: StoreComparisonRequest,
): Promise<StoreComparison> {
  const offers = await loadVendorOffers(sb, req.organizationId, req.itemId);

  // The same inputs the Buy board uses for "can the cart order this": active
  // connections, and only while ordering is configured at all.
  const connected = new Set<string>(
    orderingEnabled()
      ? (await loadConnections(sb, req.organizationId))
          .filter((c) => c.status === 'active')
          .map((c) => c.retailer)
      : [],
  );

  const lookups = planLiveLookups(offers, connected);
  const live =
    !req.storedOnly &&
    lookups.length > 0 &&
    (await mayCheckLivePrices(req.organizationId, req.viewer))
      ? await fetchLive(lookups, req.organizationId)
      : new Map<string, LiveStoreOffer>();

  const arrivalKnown = [...live.values()].some((o) => o.available && o.arrivalDays !== null);
  const daysOfStockLeft = arrivalKnown && req.daysOfStockLeft ? await req.daysOfStockLeft() : null;

  return buildStoreComparison({
    offers,
    live,
    connectedRetailers: connected,
    daysOfStockLeft,
    now: req.now,
  });
}
