import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, UserRole } from '@procuremate/shared-types';
import type { AiMeter } from '@/lib/ai-credit/record';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import { mayCheckLivePrices } from '@/lib/buy/compare-stores-load';
import { zincApiKey } from '@/lib/ordering/config';
import { logger } from '@/lib/logger';
import { loadVerifiedOffers, type VerifiedOfferLoad } from './verified-offer-load';
import {
  compareListing,
  confirmedConversion,
  confirmedListingFrom,
  deliveredRequestFor,
  planListingQuotes,
  type ListingSkip,
  type VerifiedListingComparison,
  type VerifiedOffersEvidence,
} from './verified-comparison';

/**
 * How long one store may take. `zincRequest` retries for up to about 94 s; a
 * page cannot wait that long, so a late answer is reported as temporarily
 * unavailable. A late call may still finish and be metered: Zinc charged for it.
 */
const LIVE_BUDGET_MS = 15_000;

/**
 * PM-654 part 2: one product's confirmed listings, quoted live and compared
 * the C15 way for one building. Call with the caller's RLS client and session
 * org. One metered Zinc call per confirmed Amazon or Walmart listing, and only
 * for a viewer who may spend AI credit on live prices (`mayCheckLivePrices`);
 * anyone else gets every listing marked `live_check_not_allowed` and no call.
 */
export async function loadVerifiedComparison(
  sb: SupabaseClient<Database>,
  organizationId: string,
  input: {
    productId: string;
    buildingId: string;
    asOf: string;
    plan: ReorderByPlan | null;
    viewer: { userId: string; role: UserRole };
  },
  deps: {
    loadOffers?: typeof loadVerifiedOffers;
    mayCheckLive?: typeof mayCheckLivePrices;
    apiKey?: () => string;
    now?: () => number;
  } = {},
): Promise<VerifiedOffersEvidence> {
  const { data, error } = await sb
    .from('item_identifiers')
    .select('id, selected_listing')
    .eq('organization_id', organizationId)
    .eq('canonical_item_id', input.productId)
    .not('selected_listing', 'is', null);
  if (error) throw new Error(error.message);
  const confirmed = (data ?? []).flatMap((row) => confirmedListingFrom(row) ?? []);
  if (confirmed.length === 0) return { status: 'no_confirmed_listing' };

  const { quote, skipped } = planListingQuotes(confirmed);
  const skip = (reason: ListingSkip): VerifiedListingComparison[] =>
    quote.map(({ listing, quote: q }) => ({
      retailer: q.retailer,
      productUrl: listing.productUrl,
      unitsInOnePurchase: listing.packSize,
      unit: listing.unit,
      outcome: { state: 'skipped', reason },
      comparison: null,
      rejected: [],
    }));

  // Nothing to buy means nothing to compare: no paid call is made.
  const needed = (input.plan?.suggested?.units ?? 0) > 0;
  if (!needed)
    return { status: 'no_purchase_needed', listings: [...skip('no_purchase_needed'), ...skipped] };

  let quoted: VerifiedListingComparison[] = [];
  let apiKey: string | null = null;
  try {
    apiKey = quote.length > 0 ? (deps.apiKey ?? zincApiKey)() : null;
  } catch {
    quoted = skip('not_configured');
  }
  if (apiKey !== null) {
    if (!(await (deps.mayCheckLive ?? mayCheckLivePrices)(organizationId, input.viewer))) {
      quoted = skip('live_check_not_allowed');
    } else {
      const ctx = { apiKey };
      const meter: AiMeter = { orgId: organizationId };
      quoted = await Promise.all(
        quote.map(async ({ listing, quote: q }) => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const late = new Promise<'late'>((resolve) => {
            timer = setTimeout(() => resolve('late'), LIVE_BUDGET_MS);
          });
          let answer: VerifiedOfferLoad | 'late';
          try {
            answer = await Promise.race([
              (deps.loadOffers ?? loadVerifiedOffers)(
                {
                  organizationId,
                  productId: input.productId,
                  destinationId: input.buildingId,
                  listing: q,
                  conversion: confirmedConversion(listing),
                },
                ctx,
                meter,
              ),
              late,
            ]);
          } finally {
            clearTimeout(timer);
          }
          const base = {
            retailer: q.retailer,
            productUrl: listing.productUrl,
            unitsInOnePurchase: listing.packSize,
            unit: listing.unit,
          };
          if (answer === 'late') {
            logger.warn('verified offers: store check timed out', {
              organizationId,
              retailer: q.retailer,
            });
            return {
              ...base,
              outcome: { state: 'temporarily_unavailable', detail: 'The store took too long.' },
              comparison: null,
              rejected: [],
            } satisfies VerifiedListingComparison;
          }
          // Compared as of now, after the quotes were taken: the item's own clock
          // started earlier and would make every fresh quote look future-dated.
          const request = deliveredRequestFor({
            organizationId,
            productId: input.productId,
            buildingId: input.buildingId,
            asOf: new Date(
              Math.max(Date.parse(input.asOf), (deps.now ?? Date.now)()),
            ).toISOString(),
            plan: input.plan,
            listing,
            quote: q,
          });
          return {
            ...base,
            outcome: answer.outcome,
            comparison: compareListing(request, answer.offers),
            rejected: answer.rejected,
          } satisfies VerifiedListingComparison;
        }),
      );
    }
  }

  return { status: 'available', listings: [...quoted, ...skipped] };
}
