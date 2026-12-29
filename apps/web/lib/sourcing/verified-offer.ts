import { createHash } from 'node:crypto';
import { deliveredOfferSchema, type DeliveredOffer } from '@/lib/pricing/delivered-comparison';
import type { ZincOffer, ZincShippingOption } from '@/lib/ordering/providers/zinc/catalog';
import {
  OrderProviderError,
  ProviderAuthError,
  ProviderRejectedError,
  ProviderTimeoutError,
  ProviderTransientError,
} from '@/lib/ordering/provider';
import { detectRetailer, type RetailerKey } from '@/lib/ordering/retailer';

/**
 * PM-654 / P33: Zinc's per-seller offers as C15 verified offers
 * (`deliveredOfferSchema`, Riley's delivered-price comparison input).
 *
 * Two kinds of result stay separate. A search listing (`/products/search`) is
 * DISCOVERY: a title, photo and price, with no seller, condition, delivery or
 * fees. An executable quote comes only from `/products/{id}/offers`: one exact
 * listing at one seller, in one condition, with its shipping and delivery. Only
 * the second is turned into a verified offer here.
 *
 * Unknown stays unknown, never zero or one:
 * - pack conversion is null unless the caller supplies one a person confirmed
 *   for this exact listing (PM-629's selected listing): a count read off a
 *   title is an estimate, not verified evidence;
 * - tax and fees are unknown: Zinc gives neither;
 * - shipping is known only when the seller lists a priced option;
 * - destination, membership and subscription eligibility are unknown.
 * The comparison therefore never calls one of these the verified cheapest
 * delivered total until that evidence exists (C15: unknown exposure cannot win).
 */

export const VERIFIED_OFFER_TTL_SECONDS = 60 * 60;
export const VERIFIED_OFFER_METHOD = 'zinc-product-offers';
export const VERIFIED_OFFER_VERSION = 'verified-offer-v1';

/** The listing a quote is for: the store's own product id and page. */
export interface QuoteListing {
  retailer: RetailerKey;
  /** The store's product id (ASIN, Walmart item id): the exact variant. */
  productId: string;
  url: string;
}

export interface VerifiedOfferContext {
  organizationId: string;
  /** ProcureMate's product key (canonical item id) the quote is for. */
  productId: string;
  /** The building it would be delivered to. */
  destinationId: string;
  listing: QuoteListing;
  observedAt: Date;
  ttlSeconds?: number;
  /**
   * The person-confirmed units in one purchase of this listing, in the item's
   * counting unit, with its confirmation as evidence. Absent means unknown.
   */
  conversion?: NonNullable<DeliveredOffer['conversion']>;
}

export type RejectedQuoteReason =
  'listing_url_not_at_store' | 'listing_id_mismatch' | 'no_price' | 'unknown_condition';

export interface VerifiedOfferResult {
  offers: DeliveredOffer[];
  rejected: { reason: RejectedQuoteReason; sellerId: string | null }[];
}

const CONDITIONS = new Set(['new', 'used', 'refurbished'] as const);
type Condition = DeliveredOffer['condition'];

function wholeCents(value: number | null | undefined): number | null {
  // Zinc reports integer cents. Rounding malformed evidence would fabricate
  // the exact amount that C03/C15 consumers are entitled to rely on.
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function conditionOf(raw: string | null | undefined): Condition | null {
  const value = raw?.trim().toLowerCase();
  if (value === undefined) return null;
  if (value.startsWith('used')) return 'used';
  return CONDITIONS.has(value as Condition) ? (value as Condition) : null;
}

/** The seller's cheapest priced delivery option, with its delivery days when given. */
function cheapestShipping(
  options: ZincShippingOption[] | null | undefined,
): { cents: number; minDays: number | null; maxDays: number | null } | null {
  let best: { cents: number; minDays: number | null; maxDays: number | null } | null = null;
  for (const option of options ?? []) {
    const cents = wholeCents(option.price);
    if (cents === null) continue;
    if (best === null || cents < best.cents) {
      best = {
        cents,
        minDays: wholeCents(option.delivery_days?.min),
        maxDays: wholeCents(option.delivery_days?.max),
      };
    }
  }
  return best;
}

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();
const shortHash = (parts: readonly string[]) =>
  createHash('sha256').update(parts.join('\u0000')).digest('hex').slice(0, 32);

/**
 * Every offer Zinc listed for one exact listing, as C15 verified offers.
 * Offers that cannot be one (no price, unreadable condition) are returned as
 * rejections with their reason rather than dropped silently. A listing whose
 * page is not on the store's own domain yields nothing: Zinc orders by URL, and
 * an off-store or private-network address must never become an order target.
 */
export function buildVerifiedOffers(
  context: VerifiedOfferContext,
  rawOffers: readonly ZincOffer[],
): VerifiedOfferResult {
  const { listing } = context;
  const resolved = detectRetailer(listing.url);
  if (resolved?.retailer !== listing.retailer) {
    return {
      offers: [],
      rejected: rawOffers.map(() => ({ reason: 'listing_url_not_at_store', sellerId: null })),
    };
  }
  if (resolved.productId !== null && resolved.productId !== listing.productId) {
    return {
      offers: [],
      rejected: rawOffers.map(() => ({ reason: 'listing_id_mismatch', sellerId: null })),
    };
  }

  const observed = context.observedAt.getTime();
  const ttl = (context.ttlSeconds ?? VERIFIED_OFFER_TTL_SECONDS) * 1000;
  const variant = `${listing.retailer}:${listing.productId}`;
  const evidenceId = `zinc:${variant}:${iso(observed)}`;
  const offers: DeliveredOffer[] = [];
  const rejected: VerifiedOfferResult['rejected'] = [];

  for (const raw of rawOffers) {
    const rawSeller = raw.seller?.id?.trim();
    const sellerId = rawSeller
      ? `${listing.retailer}:seller:${rawSeller}`
      : raw.seller?.first_party === true
        ? `${listing.retailer}:first-party`
        : `${listing.retailer}:seller-unspecified`;
    const priceCents = wholeCents(raw.price);
    if (priceCents === null || priceCents <= 0) {
      rejected.push({ reason: 'no_price', sellerId });
      continue;
    }
    const condition = conditionOf(raw.condition);
    if (condition === null) {
      rejected.push({ reason: 'unknown_condition', sellerId });
      continue;
    }
    const shipping = cheapestShipping(raw.shipping_options);
    const arrival =
      shipping?.maxDays != null
        ? {
            earliest: iso(observed + (shipping.minDays ?? shipping.maxDays) * DAY_MS),
            latest: iso(observed + shipping.maxDays * DAY_MS),
          }
        : null;

    offers.push(
      deliveredOfferSchema.parse({
        version: 'c15-comparison-v1',
        // Zinc may list several offers with no seller or offer id: the price,
        // shipping and availability keep distinct offers distinct, so only a true
        // repeat is a duplicate (which the comparison then refuses).
        offerId: `zinc-offer:${shortHash([
          variant,
          sellerId,
          condition,
          raw.offer_id ?? '',
          String(priceCents),
          String(shipping?.cents ?? ''),
          String(raw.available ?? ''),
          iso(observed),
        ])}`,
        organizationId: context.organizationId,
        productId: context.productId,
        variant,
        condition,
        sellerId,
        listingId: variant,
        destinationId: context.destinationId,
        source: {
          evidenceId,
          url: resolved.url,
          method: VERIFIED_OFFER_METHOD,
          observedAt: iso(observed),
          version: VERIFIED_OFFER_VERSION,
        },
        purchaseUnit: 'listing',
        conversion: context.conversion ?? null,
        currency: 'USD',
        exponent: 2,
        quotedPacks: '1',
        costs: {
          price: { state: 'known', amountMinor: String(priceCents), basis: 'per_pack' },
          shipping: shipping
            ? { state: 'known', amountMinor: String(shipping.cents), basis: 'order' }
            : { state: 'unknown', amountMinor: null, basis: 'order' },
          tax: { state: 'unknown', amountMinor: null, basis: 'order' },
          fees: { state: 'unknown', amountMinor: null, basis: 'order' },
          // The listed price is what the seller charges; Zinc reports no
          // separate discount line on top of it.
          discount: { state: 'known', amountMinor: '0', basis: 'order' },
        },
        eligibility: {
          destination: 'unknown',
          membership: 'unknown',
          subscription: 'unknown',
          discount: 'unknown',
        },
        requiresMembership: false,
        requiresSubscription: false,
        availability:
          raw.available === true
            ? 'available'
            : raw.available === false
              ? 'unavailable'
              : 'unknown',
        arrival,
        expiresAt: iso(observed + ttl),
      }),
    );
  }
  return { offers, rejected };
}

/**
 * What happened at one store, said plainly (P33-A3). A refusal or outage is
 * never folded into "no products": the caller shows which store failed and why.
 */
export type SourcingOutcome =
  | { state: 'ok' }
  | { state: 'no_offers' }
  | { state: 'not_offered'; reason: 'store_has_no_seller_offers' }
  | { state: 'temporarily_unavailable'; detail: string }
  | { state: 'credentials_refused'; detail: string }
  | { state: 'wallet_empty'; detail: string }
  | { state: 'store_not_served'; detail: string }
  | { state: 'rejected'; code: string; detail: string };

/** Classifies a Zinc failure. Never throws; unknown errors are `rejected`. */
export function sourcingOutcomeFor(error: unknown): SourcingOutcome {
  if (error instanceof ProviderTransientError || error instanceof ProviderTimeoutError) {
    return { state: 'temporarily_unavailable', detail: error.message };
  }
  if (error instanceof ProviderAuthError) {
    return { state: 'credentials_refused', detail: error.message };
  }
  if (error instanceof ProviderRejectedError) {
    if (error.code === 'http_402' || /wallet balance/i.test(error.message)) {
      return { state: 'wallet_empty', detail: error.message };
    }
    // Zinc's "does not serve product data for '<store>'" (Target, 2026-10-26),
    // which may be temporary on Zinc's side: reported, never treated as permanent.
    if (/does not serve product data/i.test(error.message)) {
      return { state: 'store_not_served', detail: error.message };
    }
    return { state: 'rejected', code: error.code, detail: error.message };
  }
  if (error instanceof OrderProviderError) {
    return { state: 'rejected', code: 'provider_error', detail: error.message };
  }
  return { state: 'rejected', code: 'unexpected', detail: 'Unexpected sourcing failure' };
}
