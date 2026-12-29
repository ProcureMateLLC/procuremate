import { z } from 'zod';
import { zincRequest } from './client';
import { recordAiUsage, type AiMeter } from '@/lib/ai-credit/record';
import { zincProductCallCostMicros } from '@/lib/ai-credit/pricing';
import type { CatalogueListing } from '@/lib/buy/catalogue-search';
import type { LiveStoreOffer } from '@/lib/buy/compare-stores-model';
import { ProviderRejectedError } from '@/lib/ordering/provider';
import type { RetailerKey } from '@/lib/ordering/retailer';

/**
 * Zinc's Product API, the site-agnostic fetch layer for the retailers the
 * ordering rail can buy from (PM-482, tier 3). One `GET /products/search` per
 * retailer returns the retailer's own title, image, price and product page —
 * no per-site scraper and no model reading a search result. Every successful
 * call costs $0.01 from the Zinc wallet, so each one is metered against the
 * org's AI credit (`provider: 'zinc'`).
 *
 * `GET /products/{id}/offers` is the same API asked about ONE product: every
 * seller's current price, delivery charge and delivery time, which Compare
 * stores shows in place of a researched quote (PM-538). It is metered the same
 * way under its own model string.
 *
 * Only the fields the catalogue needs are read; Zinc's payload carries many
 * more, and the shape is not `.strict()` on purpose — a field Zinc adds must
 * not break search.
 */

/**
 * Every product read answers 200. One Zinc could not complete carries
 * `status: 'failed'` plus a code (`product_unavailable`, `internal_error`, …)
 * instead of the data, and is not a call the org should pay for.
 */
interface ZincStatus {
  status?: string | null;
  code?: string | null;
  message?: string | null;
}

const zincSearchResultSchema = z.object({
  product_id: z.string().min(1),
  title: z.string(),
  brand: z.string().nullish(),
  image: z.string().nullish(),
  /** Integer cents, per Zinc's product-data contract. */
  price: z.number().int().nullish(),
  ship_price: z.number().int().nullish(),
  url: z.string().nullish(),
  available: z.boolean().nullish(),
});
type ZincSearchResult = z.infer<typeof zincSearchResultSchema>;

interface ZincSearchResponse extends ZincStatus {
  results?: ZincSearchResult[] | null;
}

const zincSearchResponseSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('completed'),
    results: z.array(zincSearchResultSchema).default([]),
  }),
  z.object({
    status: z.literal('failed'),
    code: z.string().nullish(),
    message: z.string().nullish(),
  }),
]);

function parseSearchResponse(reply: unknown): ZincSearchResponse {
  const parsed = zincSearchResponseSchema.safeParse(reply);
  if (!parsed.success) {
    throw new ProviderRejectedError(
      'zinc',
      'invalid_response',
      'Zinc returned an unusable search reply',
    );
  }
  return parsed.data;
}

export interface ZincDays {
  min?: number | null;
  max?: number | null;
}

export interface ZincShippingOption {
  /** Integer cents; 0 is free delivery. */
  price?: number | null;
  delivery_days?: ZincDays | null;
}

export interface ZincOffer {
  /** Zinc's own id for this seller's offer, when it sends one. */
  offer_id?: string | null;
  /** Who sells it: the store itself (first party) or a marketplace seller. */
  seller?: { id?: string | null; name?: string | null; first_party?: boolean | null } | null;
  /** Integer cents, delivery not included. */
  price?: number | null;
  condition?: string | null;
  available?: boolean | null;
  shipping_options?: ZincShippingOption[] | null;
}

export interface ZincOffersResponse extends ZincStatus {
  offers?: ZincOffer[] | null;
  /** Unix seconds when Zinc retrieved the quote, including cached replies. */
  timestamp?: number | null;
}

/**
 * One product-API read, billed only once Zinc has actually answered: a rejected
 * call, or one Zinc answered as `failed`, is not billed by Zinc and must not be
 * billed to the org either.
 */
async function meteredGet<T extends ZincStatus>(
  path: string,
  model: string,
  retailer: RetailerKey,
  ctx: { apiKey: string },
  meter: AiMeter,
  parse?: (reply: unknown) => T,
): Promise<T> {
  const reply = await zincRequest<T>(path, { method: 'GET', apiKey: ctx.apiKey });
  const res = parse ? parse(reply) : reply;
  if (res.status === 'failed') {
    throw new ProviderRejectedError(
      'zinc',
      res.code ?? 'failed',
      res.message ?? 'Zinc could not read this product',
    );
  }
  await recordAiUsage({
    orgId: meter.orgId,
    sb: meter.sb,
    model,
    kind: 'research',
    provider: 'zinc',
    usage: undefined,
    costMicros: zincProductCallCostMicros(),
    logExtra: { retailer },
  });
  return res;
}

/**
 * Zinc's `url` is absent for some stores; for the two whose product ids the
 * ordering rail already recognises, the canonical page is a fixed template, and
 * `detectRetailer` accepts exactly these shapes.
 */
export function listingUrl(
  retailer: RetailerKey,
  result: Pick<ZincSearchResult, 'product_id' | 'url'>,
): string | null {
  if (result.url) return result.url;
  const id = result.product_id;
  if (!id) return null;
  switch (retailer) {
    case 'amazon':
      return `https://www.amazon.com/dp/${encodeURIComponent(id)}`;
    case 'walmart':
      return `https://www.walmart.com/ip/${encodeURIComponent(id)}`;
    default:
      return null;
  }
}

/** Trimmed text, or null when there is none — an empty string is not a brand. */
function text(value: string | null | undefined): string | null {
  const trimmed = value?.trim();
  return trimmed !== undefined && trimmed !== '' ? trimmed : null;
}

/** Zinc's per-result shape reduced to the catalogue's listing. */
export function toListing(
  retailer: RetailerKey,
  result: ZincSearchResult,
): CatalogueListing | null {
  const title = result.title?.trim();
  const price = result.price;
  if (!title || typeof price !== 'number' || !Number.isFinite(price) || price <= 0) return null;
  if (result.available === false) return null;
  return {
    retailer,
    title,
    brand: text(result.brand),
    imageUrl: text(result.image),
    priceCents: Math.round(price),
    shipPriceCents:
      typeof result.ship_price === 'number' && Number.isFinite(result.ship_price)
        ? Math.max(0, Math.round(result.ship_price))
        : null,
    url: listingUrl(retailer, result),
  };
}

export async function searchZincProducts(
  query: string,
  retailer: RetailerKey,
  ctx: { apiKey: string },
  meter: AiMeter,
): Promise<CatalogueListing[]> {
  const params = new URLSearchParams({ query, retailer });
  const res = await meteredGet<ZincSearchResponse>(
    `/products/search?${params.toString()}`,
    'zinc:products/search',
    retailer,
    ctx,
    meter,
    parseSearchResponse,
  );
  return (res.results ?? []).flatMap((result) => {
    const listing = toListing(retailer, result);
    return listing ? [listing] : [];
  });
}

/** A whole, non-negative figure Zinc supplied, or null when it did not. */
function wholeOrNull(value: number | null | undefined): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  return rounded >= 0 ? rounded : null;
}

/** The cheapest delivery the seller offers, with how long it takes (max days). */
function cheapestDelivery(
  options: ZincShippingOption[] | null | undefined,
): { cents: number; days: number | null } | null {
  let best: { cents: number; days: number | null } | null = null;
  for (const option of options ?? []) {
    const cents = wholeOrNull(option.price);
    if (cents === null) continue;
    if (best === null || cents < best.cents) {
      best = { cents, days: wholeOrNull(option.delivery_days?.max) };
    }
  }
  return best;
}

/**
 * The offer a purchase would most likely land on: the cheapest delivered total
 * among offers that are available and new. Arrival is the slowest delivery of
 * that option, and only when Zinc gave one — an estimate either way.
 *
 * Arrival is `delivery_days.max` ALONE; `handling_days` is never added. Zinc's
 * docs call handling "time before the seller ships" and delivery "earliest /
 * latest delivery, in days" without saying from when, but its sandbox settles
 * it: Amazon offers with handling 5 and delivery 5 carried Zinc's own text
 * "FREE delivery Monday, September 28" — 5 days out, not 10. Adding the two
 * doubled arrivals and would have marked stores "Too late" that were not.
 */
function bestOffer(offers: ZincOffer[]): LiveStoreOffer {
  let best: { total: number; offer: LiveStoreOffer } | null = null;
  for (const offer of offers) {
    if (offer.available !== true) continue;
    if (offer.condition?.trim().toLowerCase() !== 'new') continue;
    const priceCents = wholeOrNull(offer.price);
    if (priceCents === null || priceCents <= 0) continue;
    const delivery = cheapestDelivery(offer.shipping_options);
    const total = priceCents + (delivery?.cents ?? 0);
    if (best !== null && total >= best.total) continue;
    best = {
      total,
      offer: {
        available: true,
        priceCents,
        deliveryCents: delivery?.cents ?? null,
        arrivalDays: delivery?.days ?? null,
      },
    };
  }
  return best?.offer ?? { available: false };
}

/**
 * Every seller's current offer for one product at one store, as Zinc sent it
 * (PM-654), retaining response status and the provider's retrieval time. The verified-offer
 * normalizer (`lib/sourcing/verified-offer.ts`) reads each one; Compare stores
 * keeps reducing them to the single best offer below.
 */
export async function getZincRawOffers(
  productId: string,
  retailer: RetailerKey,
  ctx: { apiKey: string },
  meter: AiMeter,
): Promise<ZincOffersResponse> {
  const params = new URLSearchParams({ retailer });
  const res = await meteredGet<ZincOffersResponse>(
    `/products/${encodeURIComponent(productId)}/offers?${params.toString()}`,
    'zinc:products/offers',
    retailer,
    ctx,
    meter,
  );
  return res;
}

/**
 * The live price of one product at one store (PM-538). `null` when Zinc
 * answered without an offer list — it said nothing, so nothing is claimed;
 * `{ available: false }` when it listed offers and none can be bought new.
 */
export async function getZincProductOffers(
  productId: string,
  retailer: RetailerKey,
  ctx: { apiKey: string },
  meter: AiMeter,
): Promise<LiveStoreOffer | null> {
  const response = await getZincRawOffers(productId, retailer, ctx, meter);
  return Array.isArray(response.offers) ? bestOffer(response.offers) : null;
}
