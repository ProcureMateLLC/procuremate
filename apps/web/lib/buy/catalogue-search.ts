import { z } from 'zod';
import {
  detectRetailer,
  isOrderableRetailer,
  retailerHost,
  retailerLabel,
  SUPPORTED_RETAILERS,
  type RetailerKey,
} from '@/lib/ordering/retailer';
import { safeHttpUrl } from '@/lib/buy/safe-url';

/**
 * Searching for something you do NOT already stock.
 *
 * Restock could only sell you things already in `inventory_items`, so a room
 * that started needing something new was a dead end: you had to go add it to
 * inventory first, which is backwards — you don't own it yet.
 *
 * This is the pure half. It decides which retailers are worth asking, reads a
 * pack size off a listing title, and keeps only the listings that are actually
 * buyable. The route asks Zinc's Product API (`lib/ordering/providers/zinc/
 * catalog.ts`) — the retailer's own title, image, price and product page for
 * every store the ordering rail can place an order through.
 *
 * Deliberately bounded: each retailer asked is one metered Zinc call, so the
 * retailer set is capped and the caller is an explicit button, never a
 * keystroke.
 */

/** A listing reduced to what a card and the cart need. */
export interface CatalogueOffer {
  retailer: RetailerKey;
  retailerLabel: string;
  /** The retailer's own title for the listing. */
  title: string;
  brand: string | null;
  /** The retailer's own product photo, or null when the listing has none. */
  imageUrl: string | null;
  /**
   * The listing price in dollars — what one purchase of it costs. Shown as is:
   * `unitPrice` is rounded to the cent, so multiplying it back up can be
   * dollars off on a big pack.
   */
  packPrice: number;
  /** Per single unit: the listing price spread over the pack it sells. */
  unitPrice: number;
  /** Units in the listing when the title says so unambiguously; null otherwise. */
  packSize: number | null;
  shipping: number | null;
  productUrl: string;
}

/** What the Zinc seam hands back for one listing, before selection. */
export interface CatalogueListing {
  retailer: RetailerKey;
  title: string;
  brand: string | null;
  imageUrl: string | null;
  /** The listing price in integer cents — what one purchase of it costs. */
  priceCents: number;
  shipPriceCents: number | null;
  url: string | null;
}

/**
 * How many retailers one search may ask. Each is a metered call, and the
 * marginal value of a fourth quote on a $12 box of gloves is close to zero.
 */
export const MAX_RETAILERS_PER_SEARCH = 3;

/**
 * The retailers to ask, in order: the stores this workspace has linked first —
 * those are the ones a result can actually be bought from in ProcureMate —
 * then the rail's own order, up to the cap. Every one is a store the ordering
 * layer can place an order through (Zinc, on the customer's own account);
 * offering a price we cannot buy would be a dead end with extra steps.
 */
export function retailersToSearch(
  connected: readonly RetailerKey[] = [],
  limit = MAX_RETAILERS_PER_SEARCH,
): RetailerKey[] {
  const ordered = [
    ...SUPPORTED_RETAILERS.filter((key) => connected.includes(key)),
    ...SUPPORTED_RETAILERS.filter((key) => !connected.includes(key)),
  ];
  return ordered.slice(0, Math.max(0, limit));
}

/** A query worth spending a metered call on. */
export function isSearchableQuery(query: string): boolean {
  const trimmed = query.trim();
  return trimmed.length >= 3 && trimmed.length <= 120;
}

const MAX_PACK = 10_000;

/**
 * The units in a listing, read off its title — "Pack of 12", "100 Count",
 * "24 Rolls", "12 x 16 oz". Only the forms that name a count of sellable units
 * are read; a weight or a ply ("3 lb", "2-ply") is not a pack. Null when the
 * title does not say, so the caller shows the listing price per listing rather
 * than inventing a per-unit figure.
 */
export function packSizeFromTitle(title: string): number | null {
  const patterns = [
    /\b(?:pack|case|box|bag|set|carton|sleeve)\s+of\s+(\d{1,5})\b/gi,
    // Up to two describing words between the count and its unit: "6 Mega Rolls".
    /\b(\d{1,5})\s*[-–]?\s*((?:[a-z+]+\s+){0,2})(pack|pk|count|ct|pcs?|pieces|rolls?|bottles|cans|boxes|bars|bags|sheets|units|tablets|capsules)\b/gi,
    /\b(\d{1,5})\s*[x×]\s*\d+(?:\.\d+)?\s*(?:fl\s*oz|oz|ml|l|lb|lbs|g|kg|gal)\b/gi,
  ];
  // A sheet count is usually what one roll or ream holds, so it is the answer
  // only when the title names no other count ("Printer Paper, 500 Sheets").
  let sheets: number | null = null;
  for (const pattern of patterns) {
    for (const match of title.matchAll(pattern)) {
      if (!match[1]) continue;
      // "2 ply rolls", "16 oz bottles": a ply or a size, not a count of units.
      if (
        /\b(?:ply|sheets?|layers?|fl|oz|ml|l|lbs?|g|kg|gal|ft|in|inch|mm|cm)\b/i.test(
          match[2] ?? '',
        )
      )
        continue;
      // "255 Sheets Per Roll": the contents of one unit, not how many are bought.
      const after = title.slice((match.index ?? 0) + match[0].length);
      if (/^\s*(?:per|\/|in\s+each|each)\b/i.test(after)) continue;
      const count = Number(match[1]);
      if (!Number.isInteger(count) || count < 2 || count > MAX_PACK) continue;
      if (/^sheets$/i.test(match[3] ?? '')) {
        sheets ??= count;
        continue;
      }
      return count;
    }
  }
  return sheets;
}

/**
 * Keep only listings that are genuinely orderable: a real price, and a product
 * URL on the retailer's own domain.
 *
 * The host check matters — Zinc orders BY URL, so an off-domain link (or a
 * listing with no page at all) would produce an order that cannot be placed.
 */
export function selectCatalogueOffers(raw: readonly CatalogueListing[]): CatalogueOffer[] {
  const offers: CatalogueOffer[] = [];
  for (const listing of raw) {
    if (!(listing.priceCents > 0)) continue;
    const productUrl = safeHttpUrl(listing.url);
    if (!productUrl) continue;
    if (!isOrderableRetailer(listing.retailer)) continue;
    let host: string;
    try {
      host = new URL(productUrl).hostname.toLowerCase();
    } catch {
      continue;
    }
    const domain = retailerHost(listing.retailer).toLowerCase();
    if (host !== domain && !host.endsWith(`.${domain}`)) continue;
    const title = listing.title.trim();
    if (!title) continue;
    const packSize = packSizeFromTitle(title);
    const brand = listing.brand?.trim();
    offers.push({
      retailer: listing.retailer,
      retailerLabel: retailerLabel(listing.retailer),
      title,
      brand: brand !== undefined && brand !== '' ? brand : null,
      imageUrl: safeHttpUrl(listing.imageUrl),
      packPrice: listing.priceCents / 100,
      unitPrice: Math.round(listing.priceCents / (packSize ?? 1)) / 100,
      packSize,
      shipping: listing.shipPriceCents === null ? null : listing.shipPriceCents / 100,
      productUrl,
    });
  }
  // Cheapest landed unit cost first — the same ordering the rest of the board uses.
  offers.sort((a, b) => landed(a) - landed(b));
  // One row per product page: a store answers with every variant of a product as
  // its own result and they all resolve to the same page, which is also the row's
  // key — so the first (cheapest) listing for a page is the one that stays.
  const seen = new Set<string>();
  return offers.filter((offer) => {
    if (seen.has(offer.productUrl)) return false;
    seen.add(offer.productUrl);
    return true;
  });
}

function landed(offer: CatalogueOffer): number {
  const pack = offer.packSize && offer.packSize > 0 ? offer.packSize : 1;
  return offer.unitPrice + (offer.shipping ?? 0) / pack;
}

/** A listing someone picked from Search other stores, as the browser sends it back. */
export const storeListingSchema = z.object({
  productUrl: z.string().url().max(2048),
  /** What one purchase of the listing costs, in dollars. */
  packPrice: z.number().positive().max(100_000),
  packSize: z.number().int().min(1).max(MAX_PACK).nullable(),
  shipping: z.number().min(0).max(10_000).nullable(),
  /**
   * The listing's own photo from the same catalogue answer (PM-520). Optional,
   * and an unusable one is dropped rather than refusing the price.
   */
  imageUrl: z.string().max(2048).nullable().optional(),
});

export type StoreListing = z.infer<typeof storeListingSchema>;

/** The listing as a `vendor_prices` row: per unit, to the cent, as the table stores it. */
export interface StoreListingPrice {
  retailer: RetailerKey;
  /** The product page, normalised: what the card links to and the cart orders. */
  source: string;
  unitPrice: number;
  packSize: number;
  shipping: number;
  /** The retailer's https photo of this listing, or null (the card shows its icon). */
  imageUrl: string | null;
}

/** Only an https photo is kept: the row's check and the image proxy both expect one. */
export function listingImage(url: string | null | undefined): string | null {
  const safe = safeHttpUrl(url?.trim());
  return safe !== null && /^https:\/\//i.test(safe) ? safe : null;
}

/**
 * The photo kept with a picked listing (`item_identifiers.selected_listing`,
 * beside its identity). The fallback for a card whose listing has no price row:
 * a pick with unknown shipping saves none (PM-629), so its photo lives here.
 */
export function selectedListingPhoto(selectedListing: unknown): string | null {
  if (typeof selectedListing !== 'object' || selectedListing === null) return null;
  const { imageUrl } = selectedListing as { imageUrl?: unknown };
  return typeof imageUrl === 'string' ? listingImage(imageUrl) : null;
}

/**
 * Refused when the page is not at a store the ordering rail can buy from (the
 * same host rule as `selectCatalogueOffers`), or when one unit of a big pack
 * rounds to less than a cent, which would put a $0.00 price on the board.
 */
export function storeListingPrice(
  listing: StoreListing,
):
  | { ok: true; price: StoreListingPrice }
  | { ok: false; reason: 'not_orderable' | 'unit_price_too_small' | 'pack_size_required' } {
  const resolved = detectRetailer(listing.productUrl);
  if (!resolved) return { ok: false, reason: 'not_orderable' };
  if (listing.packSize === null) return { ok: false, reason: 'pack_size_required' };
  const packSize = listing.packSize;
  const unitPrice = Math.round((listing.packPrice / packSize) * 100) / 100;
  if (unitPrice <= 0) return { ok: false, reason: 'unit_price_too_small' };
  return {
    ok: true,
    price: {
      retailer: resolved.retailer,
      source: resolved.url,
      unitPrice,
      packSize,
      shipping: Math.round((listing.shipping ?? 0) * 100) / 100,
      imageUrl: listingImage(listing.imageUrl),
    },
  };
}
