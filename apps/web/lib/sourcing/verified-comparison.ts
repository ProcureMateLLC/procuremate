import { z } from 'zod';
import {
  compareDeliveredOffers,
  type DeliveredComparison,
  type DeliveredComparisonRequest,
  type DeliveredOffer,
} from '@/lib/pricing/delivered-comparison';
import type { ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import { detectRetailer, hasLiveOffers, type RetailerKey } from '@/lib/ordering/retailer';
import {
  VERIFIED_OFFER_TTL_SECONDS,
  type QuoteListing,
  type SourcingOutcome,
  type VerifiedOfferResult,
} from './verified-offer';

/**
 * PM-654 part 2: a tracked item's verified offers, compared the C15 way.
 *
 * The listings come from PM-629's operator-confirmed selections
 * (`item_identifiers.selected_listing`): an exact product page, the units in
 * one purchase and the item's counting unit, each confirmed by a person. That
 * confirmation is the conversion evidence the comparison requires; a pack
 * count read off a title never is. Each listing is its own variant, so each is
 * compared on its own: a different listing is a different product.
 *
 * Nothing here orders, reserves or calls a store. Zinc reports no tax, fees or
 * delivery eligibility, so the comparison normally names what is missing
 * rather than a verified cheapest offer (C15: unknown exposure cannot win).
 */

/** One listing a person confirmed for this product, as PM-629 stored it. */
export interface ConfirmedListing {
  identifierId: string;
  productUrl: string;
  packSize: number;
  unit: string;
  confirmedAt: string | null;
}

const selectedListingSchema = z.object({
  identity: z.object({
    version: z.literal('selected-listing-v1'),
    productUrl: z.string().url().max(2048),
    packSize: z.number().int().min(1).max(10_000),
    unit: z.string().trim().min(1).max(32),
  }),
  confirmedAt: z.string().nullable().optional(),
});

/** The confirmed listing on an identifier row, or null when it is not one. */
export function confirmedListingFrom(row: {
  id: string;
  selected_listing: unknown;
}): ConfirmedListing | null {
  const parsed = selectedListingSchema.safeParse(row.selected_listing);
  if (!parsed.success) return null;
  const { identity, confirmedAt } = parsed.data;
  return {
    identifierId: row.id,
    productUrl: identity.productUrl,
    packSize: identity.packSize,
    unit: identity.unit.trim(),
    confirmedAt: confirmedAt ?? null,
  };
}

/**
 * The exact listing Zinc can quote: a page on the store's own domain with its
 * product id. Null for a page the rail cannot resolve to one listing.
 */
export function quoteListingFor(listing: ConfirmedListing): QuoteListing | null {
  const resolved = detectRetailer(listing.productUrl);
  if (!resolved?.productId) return null;
  return { retailer: resolved.retailer, productId: resolved.productId, url: resolved.url };
}

/** "1 purchase = 12 roll", citing the person's confirmation. */
export function confirmedConversion(
  listing: ConfirmedListing,
): NonNullable<DeliveredOffer['conversion']> {
  return {
    fromUnit: 'listing',
    toUnit: listing.unit,
    numerator: String(listing.packSize),
    denominator: '1',
    evidenceId: `selected-listing:${listing.identifierId}`,
  };
}

/**
 * The C15 request for one listing: the units the reorder plan (P11) says to
 * buy, for this building, in the item's counting unit. Null when the plan
 * names no purchase, because there is nothing to compare totals for.
 */
export function deliveredRequestFor(input: {
  organizationId: string;
  productId: string;
  buildingId: string;
  asOf: string;
  plan: ReorderByPlan | null;
  listing: ConfirmedListing;
  quote: QuoteListing;
}): DeliveredComparisonRequest | null {
  const units = input.plan?.suggested?.units;
  if (!units || !Number.isInteger(units) || units <= 0) return null;
  return {
    organizationId: input.organizationId,
    productId: input.productId,
    variant: `${input.quote.retailer}:${input.quote.productId}`,
    destinationId: input.buildingId,
    condition: 'new',
    baseUnit: input.listing.unit,
    requiredUnits: String(units),
    currency: 'USD',
    exponent: 2,
    asOf: input.asOf,
    maxAgeSeconds: VERIFIED_OFFER_TTL_SECONDS,
    plan: input.plan,
  };
}

/** Why a confirmed listing produced no quote request at all. */
export type ListingSkip =
  | 'not_a_store_listing'
  | 'store_has_no_seller_offers'
  /** Not an owner or manager, over the AI rate limit, or out of AI credit. */
  | 'live_check_not_allowed'
  /** No Zinc key in this environment. */
  | 'not_configured'
  /** The reorder plan names no purchase, so no paid quote is asked for. */
  | 'no_purchase_needed';

export interface VerifiedListingComparison {
  retailer: RetailerKey | null;
  productUrl: string;
  unitsInOnePurchase: number;
  unit: string;
  outcome: SourcingOutcome | { state: 'skipped'; reason: ListingSkip };
  /** Null when the store was not asked or the plan names no purchase. */
  comparison: DeliveredComparison | null;
  rejected: VerifiedOfferResult['rejected'];
}

export type VerifiedOffersEvidence =
  | { status: 'not_requested' }
  | { status: 'no_confirmed_listing' }
  | { status: 'no_purchase_needed'; listings: VerifiedListingComparison[] }
  | { status: 'available'; listings: VerifiedListingComparison[] };

/** The listings to quote, in a stable order, and the ones that cannot be quoted. */
export function planListingQuotes(listings: readonly ConfirmedListing[]): {
  quote: { listing: ConfirmedListing; quote: QuoteListing }[];
  skipped: VerifiedListingComparison[];
} {
  const quote: { listing: ConfirmedListing; quote: QuoteListing }[] = [];
  const skipped: VerifiedListingComparison[] = [];
  for (const listing of [...listings].sort((a, b) => a.productUrl.localeCompare(b.productUrl))) {
    const resolved = quoteListingFor(listing);
    const base = {
      productUrl: listing.productUrl,
      unitsInOnePurchase: listing.packSize,
      unit: listing.unit,
      comparison: null,
      rejected: [],
    };
    if (!resolved) {
      skipped.push({
        ...base,
        retailer: detectRetailer(listing.productUrl)?.retailer ?? null,
        outcome: { state: 'skipped', reason: 'not_a_store_listing' },
      });
    } else if (!hasLiveOffers(resolved.retailer)) {
      skipped.push({
        ...base,
        retailer: resolved.retailer,
        outcome: { state: 'skipped', reason: 'store_has_no_seller_offers' },
      });
    } else {
      quote.push({ listing, quote: resolved });
    }
  }
  return { quote, skipped };
}

/** One listing's comparison from its quotes; the request is null when nothing is needed. */
export function compareListing(
  request: DeliveredComparisonRequest | null,
  offers: readonly DeliveredOffer[],
): DeliveredComparison | null {
  return request ? compareDeliveredOffers(request, offers) : null;
}
