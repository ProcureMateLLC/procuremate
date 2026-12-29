import { landedPackPrice, normalizePackSize } from './pack';
import { describePriceDate } from '@/lib/pricing/price-freshness';
import {
  detectRetailer,
  hasLiveOffers,
  type ResolvedProduct,
  type RetailerKey,
} from '@/lib/ordering/retailer';

/**
 * Compare stores (PM-538/P34): legacy store estimates for one product, sorted
 * by the available price/arrival evidence without certifying a delivered winner. Pure — the stored research
 * quotes, the live Zinc prices and the connected stores come in, the rows the
 * web modal and the phone both show come out, so the two can never rank or word
 * a store differently.
 *
 * A stored quote is a researched price with a date. A live price is what Zinc
 * read from the store just now, for stores it can read (`hasLiveOffers`) that
 * this workspace has connected. Only Zinc's word says whether a product is
 * available or when it would arrive; nothing here infers either from a lead
 * time.
 *
 * The words are built here too — each row's line and the notes under the list —
 * from a clock the loader passes in, so both clients render the same sentences
 * and neither creates a date while rendering.
 */

/** One stored vendor quote. `VendorOffer` (vendor-offers-load) is assignable to it. */
export interface OfferInput {
  vendorId: string;
  vendorName: string;
  /** Stored quote: pack-amortized landed cost per unit (stored shipping included). */
  landedUnit: number;
  packSize: number | null;
  quotedAt: string;
  sourceUrl: string | null;
  /** The vendor must be verified before ordering; `retailer_order_prepare` refuses it. */
  verifyBeforeOrdering: boolean;
}

/** Zinc's live answer for one product at one store (catalog.ts `getZincProductOffers`). */
export type LiveStoreOffer =
  | {
      available: true;
      /** One pack, delivery not included. */
      priceCents: number;
      /** The cheapest delivery; null when Zinc listed none. */
      deliveryCents: number | null;
      /** Days until it arrives; null unless Zinc gave the delivery days. */
      arrivalDays: number | null;
    }
  | { available: false };

/** One Zinc read to make: a product page on a connected store Zinc can price. */
export interface LiveLookup {
  key: string;
  retailer: RetailerKey;
  productId: string;
}

export interface StoreRow {
  vendorId: string;
  vendorName: string;
  /** Units in one pack (vendor_prices.pack_size, normalized); Zinc has no pack field. */
  packSize: number;
  /** Dollars for one pack delivered, before tax — what the cart multiplies. */
  packPrice: number;
  /** packPrice per unit — the ranking key. */
  perUnit: number;
  /** Days until it arrives; live prices only. */
  arrivalDays: number | null;
  /** Zinc's word only; null = not checked. */
  available: boolean | null;
  /** Where packPrice came from. */
  source: 'live' | 'stored';
  /** Arrives after the product is expected to run out. */
  tooLate: boolean;
  /**
   * The rail can order this product page: a connected store it supports, from a
   * vendor that needs no verification first.
   */
  orderable: boolean;
  /**
   * The vendor must be verified before ordering, so the rail refuses it on any
   * store, connected or not: a cart line for it stays "Buy at the store".
   */
  needsVerification: boolean;
  retailer: RetailerKey | null;
  productUrl: string | null;
  isBest: boolean;
  /**
   * The line under the store's name: what delivery costs and when it arrives, as
   * far as Zinc said, for a live price; the price's date for a stored quote.
   */
  meta: string | null;
}

export interface StoreComparison {
  rows: StoreRow[];
  /** Sentences under the list, so no reader has to guess what a label means. */
  notes: string[];
}

/** One key per product page, shared by the lookups and the live-price map. */
function lookupKey(retailer: RetailerKey, productId: string): string {
  return `${retailer}:${productId}`;
}

/**
 * The product page a quote points at, or null when its url names no product on
 * a known store. Quotes sharing a key are one store: Compare stores lists them
 * as one row, and the Buy card counts them as one ("Compare N stores").
 */
export function productPageKey(sourceUrl: string | null | undefined): string | null {
  const product = detectRetailer(sourceUrl);
  return product?.productId ? lookupKey(product.retailer, product.productId) : null;
}

export function planLiveLookups(
  offers: readonly OfferInput[],
  connectedRetailers: ReadonlySet<string>,
): LiveLookup[] {
  const lookups = new Map<string, LiveLookup>();
  for (const offer of offers) {
    const product = detectRetailer(offer.sourceUrl);
    if (!product?.productId) continue;
    if (!connectedRetailers.has(product.retailer) || !hasLiveOffers(product.retailer)) continue;
    const key = lookupKey(product.retailer, product.productId);
    if (!lookups.has(key)) {
      lookups.set(key, { key, retailer: product.retailer, productId: product.productId });
    }
  }
  return [...lookups.values()];
}

/**
 * Vendors whose quotes point at the same product page ("Amazon" and
 * "amazon.com" are separate vendor rows) are one store: keep the cheaper quote.
 */
function onePerProductPage(
  offers: readonly OfferInput[],
): { offer: OfferInput; product: ResolvedProduct | null; key: string | null }[] {
  const kept: { offer: OfferInput; product: ResolvedProduct | null; key: string | null }[] = [];
  const indexByKey = new Map<string, number>();
  for (const offer of offers) {
    const product = detectRetailer(offer.sourceUrl);
    const key = productPageKey(offer.sourceUrl);
    const seen = key === null ? undefined : indexByKey.get(key);
    if (seen === undefined) {
      if (key !== null) indexByKey.set(key, kept.length);
      kept.push({ offer, product, key });
    } else if (offer.landedUnit < kept[seen]!.offer.landedUnit) {
      kept[seen] = { offer, product, key };
    }
  }
  return kept;
}

type Priced = Pick<
  StoreRow,
  'packPrice' | 'perUnit' | 'arrivalDays' | 'available' | 'source' | 'meta'
>;

function dollars(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

/** "Free delivery · arrives in about 5 days": only what Zinc said, null when it said neither. */
function deliveryAndArrival(
  deliveryPrice: number | null,
  arrivalDays: number | null,
): string | null {
  const parts: string[] = [];
  if (deliveryPrice !== null) {
    parts.push(
      deliveryPrice === 0 ? 'Free delivery' : `Includes ${dollars(deliveryPrice)} delivery`,
    );
  }
  if (arrivalDays !== null) {
    parts.push(`arrives in about ${arrivalDays} ${arrivalDays === 1 ? 'day' : 'days'}`);
  }
  const line = parts.join(' · ');
  return line === '' ? null : line.charAt(0).toUpperCase() + line.slice(1);
}

/** Zinc's price for one pack plus its cheapest delivery. */
function livePrice(offer: Extract<LiveStoreOffer, { available: true }>, packSize: number): Priced {
  const packPrice = (offer.priceCents + (offer.deliveryCents ?? 0)) / 100;
  const deliveryPrice = offer.deliveryCents === null ? null : offer.deliveryCents / 100;
  return {
    packPrice,
    perUnit: packPrice / packSize,
    arrivalDays: offer.arrivalDays,
    available: true,
    source: 'live',
    meta: deliveryAndArrival(deliveryPrice, offer.arrivalDays),
  };
}

/**
 * The researched quote; `unavailable` when Zinc just said the store has none.
 * Its line is the price's date only: nothing here knows how the store's last
 * check went, so it never says "checked".
 */
function storedPrice(offer: OfferInput, unavailable: boolean, now: string): Priced {
  return {
    packPrice: landedPackPrice(offer.landedUnit, offer.packSize),
    perUnit: offer.landedUnit,
    arrivalDays: null,
    available: unavailable ? false : null,
    source: 'stored',
    meta: describePriceDate(offer.quotedAt, now),
  };
}

/** 0 = in time, 1 = arrives too late, 2 = the store says it is not available. */
function rankGroup(row: StoreRow): number {
  if (row.available === false) return 2;
  return row.tooLate ? 1 : 0;
}

export function buildStoreComparison(input: {
  offers: readonly OfferInput[];
  /** Keyed by `LiveLookup.key`. */
  live: ReadonlyMap<string, LiveStoreOffer>;
  connectedRetailers: ReadonlySet<string>;
  /** Days until this product runs out (PM-539). Omitted → nothing is marked too late. */
  daysOfStockLeft?: number | null;
  /** The clock, as ISO: dates each stored quote. */
  now: string;
}): StoreComparison {
  const { live, connectedRetailers, daysOfStockLeft, now } = input;
  const rows = onePerProductPage(input.offers).map(({ offer, product, key }): StoreRow => {
    const packSize = normalizePackSize(offer.packSize);
    const liveOffer = key === null ? undefined : live.get(key);
    const priced =
      liveOffer?.available === true
        ? livePrice(liveOffer, packSize)
        : storedPrice(offer, liveOffer !== undefined, now);
    return {
      vendorId: offer.vendorId,
      vendorName: offer.vendorName,
      packSize,
      ...priced,
      tooLate:
        daysOfStockLeft != null && priced.arrivalDays !== null
          ? priced.arrivalDays > daysOfStockLeft
          : false,
      // A vendor that must be verified first would be refused by
      // retailer_order_prepare, so it stays a "Buy at the store" link.
      orderable:
        product !== null && connectedRetailers.has(product.retailer) && !offer.verifyBeforeOrdering,
      needsVerification: offer.verifyBeforeOrdering,
      retailer: product?.retailer ?? null,
      productUrl: offer.sourceUrl,
      isBest: false,
    };
  });

  // Stable: equal groups and prices keep the order the offers came in.
  rows.sort((a, b) => rankGroup(a) - rankGroup(b) || a.perUnit - b.perUnit);
  // This installed-client shape has no verified exact identity, quantity-specific
  // taxes/fees or complete delivery quote. Sorting estimates must not certify a
  // lowest delivered total. P34's C15 consumer handles that richer input separately.
  return { rows, notes: notesFor(rows) };
}

function notesFor(rows: readonly StoreRow[]): string[] {
  const notes: string[] = [];
  if (rows.length)
    notes.push(
      'Listed prices are estimates. Verify the pack size, tax, fees and delivery for your quantity before choosing a store; the lowest delivered total is not verified.',
    );
  if (rows.some((r) => r.source === 'live')) {
    notes.push(
      'Store prices and arrival times are estimates. The store may send it from a different seller.',
    );
  }
  if (rows.some((r) => r.tooLate)) {
    notes.push('“Too late” means it would arrive after you are expected to run out.');
  }
  return notes;
}
