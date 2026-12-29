import 'server-only';
import type { AiMeter } from '@/lib/ai-credit/record';
import { getZincRawOffers, type ZincOffersResponse } from '@/lib/ordering/providers/zinc/catalog';
import { hasLiveOffers } from '@/lib/ordering/retailer';
import type { DeliveredOffer } from '@/lib/pricing/delivered-comparison';
import {
  buildVerifiedOffers,
  sourcingOutcomeFor,
  type SourcingOutcome,
  type VerifiedOfferContext,
  type VerifiedOfferResult,
} from './verified-offer';

export interface VerifiedOfferLoad {
  outcome: SourcingOutcome;
  offers: DeliveredOffer[];
  rejected: VerifiedOfferResult['rejected'];
}

/**
 * One exact listing's executable quotes from Zinc (PM-654), one metered call.
 * Stores whose sellers Zinc cannot list (`hasLiveOffers` false) are reported
 * as not offered without a call; every failure is an explicit outcome, never
 * an empty "no offers" and never an invented one.
 */
export async function loadVerifiedOffers(
  context: Omit<VerifiedOfferContext, 'observedAt'>,
  ctx: { apiKey: string },
  meter: AiMeter,
  deps: {
    fetchOffers?: typeof getZincRawOffers;
    now?: () => Date;
  } = {},
): Promise<VerifiedOfferLoad> {
  const empty = { offers: [], rejected: [] };
  if (!hasLiveOffers(context.listing.retailer)) {
    return { outcome: { state: 'not_offered', reason: 'store_has_no_seller_offers' }, ...empty };
  }
  let raw: ZincOffersResponse;
  try {
    raw = await (deps.fetchOffers ?? getZincRawOffers)(
      context.listing.productId,
      context.listing.retailer,
      ctx,
      meter,
    );
  } catch (error) {
    return { outcome: sourcingOutcomeFor(error), ...empty };
  }
  if (raw?.status === 'processing') {
    return {
      outcome: {
        state: 'temporarily_unavailable',
        detail: 'The store has not finished the quote.',
      },
      ...empty,
    };
  }
  if (raw?.status !== 'completed' || !Array.isArray(raw.offers)) {
    return {
      outcome: {
        state: 'rejected',
        code: 'invalid_response',
        detail: 'No completed offer list was supplied.',
      },
      ...empty,
    };
  }
  if (raw.offers.length === 0) return { outcome: { state: 'no_offers' }, ...empty };
  const receivedAt = (deps.now ?? (() => new Date()))().getTime();
  // A successful HTTP read may return cached data. Reading it now does not
  // refresh its source evidence or extend the C15 expiration/deadline window.
  if (
    typeof raw.timestamp !== 'number' ||
    !Number.isSafeInteger(raw.timestamp) ||
    raw.timestamp <= 0 ||
    raw.timestamp * 1000 > receivedAt
  ) {
    return {
      outcome: {
        state: 'rejected',
        code: 'invalid_observation_time',
        detail: 'The quote retrieval time is missing or invalid.',
      },
      ...empty,
    };
  }
  const built = buildVerifiedOffers(
    { ...context, observedAt: new Date(raw.timestamp * 1000) },
    raw.offers,
  );
  return {
    outcome:
      built.offers.length > 0
        ? { state: 'ok' }
        : {
            state: 'rejected',
            code: 'invalid_offers',
            detail: 'The supplied offers did not contain comparable verified evidence.',
          },
    ...built,
  };
}
