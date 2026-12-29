import { safeHttpUrl } from '@/lib/buy/safe-url';

/**
 * The retailers Zinc will order from using the CUSTOMER'S OWN account —
 * `use_your_account: true` and shipping to US, per the public catalog at
 * `GET https://api.zinc.com/retailers`.
 *
 * Deliberately not the same as "retailers Zinc supports". Best Buy and Lowe's
 * are in the catalog but `use_your_account: false`, meaning Zinc can only buy
 * from them on its own accounts — which would put ProcureMate back in the
 * payment path for goods. Costco is not in the catalog at all. Listing any of
 * them would promise a connection that can never work.
 *
 * `tests/unit/ordering/catalog-drift.live.test.ts` holds this set to the live
 * catalog, so it fails in CI rather than in front of a customer if Zinc changes.
 *
 * ONE object, not four parallel lists. Every per-retailer fact the ordering rail
 * needs lives here, so adding a store cannot compile until its host and label
 * are supplied. That matters more than it looks: a retailer that is orderable
 * but has no host is a store the user can connect while nothing ever becomes
 * buyable — a silent dead end, and exactly the class of bug that retiring
 * Costco/Best Buy/Lowe's was meant to end.
 *
 * Declaration order is display order (rough relevance for care/facility buyers).
 */
interface RetailerSpec {
  readonly label: string;
  /**
   * Registered domain. Matched as an exact host or a subdomain suffix — never a
   * substring, so `amazon.com.evil.example` and `notamazon.com` both fail.
   */
  readonly host: string;
  /**
   * Matched against the PATHNAME only (never the query). `null` where the URL
   * encodes no stable id — Zinc orders by URL, so this is never required to
   * place an order; it is persisted for the record and for the future Amazon
   * Business adapter, which keys line items by ASIN.
   */
  readonly productIdPattern: RegExp | null;
  /**
   * Whether Zinc's per-seller offers read (`GET /products/{id}/offers`) answers
   * for this store, giving a live price, delivery charge and arrival (PM-538).
   * Required, so adding a store forces the decision. (Target, removed
   * 2026-10-31 when it left Zinc's catalog, was false here too: Zinc refused
   * `retailer=target` on both product reads with a 422, sandbox 2026-09-23.)
   */
  readonly sellerOffers: boolean;
  /**
   * The vendor tier the store's own vendor row carries (1 national, 2
   * regional/specialist, 3 marketplace), as the vendor classifier would put it.
   * The savings sweep classifies only vendors with no tier, and flags every
   * marketplace for verification; a row the ordering rail records orders
   * against (`ensureRetailerVendor`) carries this so it is never reclassified.
   */
  readonly vendorTier: 1 | 2 | 3;
  /**
   * Subdomains of `host` that are a different store and must not resolve to
   * this one. Walmart Business (business.walmart.com) has its own accounts and
   * catalogue; no order through it has been proven in Zinc's sandbox, so a
   * Business page is treated as an outside link, bought at the store.
   */
  readonly excludedHosts?: readonly string[];
}

const RETAILERS = {
  amazon: {
    label: 'Amazon',
    host: 'amazon.com',
    productIdPattern: /\/(?:dp|gp\/product)\/([A-Z0-9]{10})(?:\/|$)/i,
    sellerOffers: true,
    vendorTier: 3,
  },
  walmart: {
    label: 'Walmart',
    host: 'walmart.com',
    productIdPattern: /\/ip\/(?:[^/]+\/)?(\d{4,})(?:\/|$)/,
    sellerOffers: true,
    vendorTier: 1,
    excludedHosts: ['business.walmart.com'],
  },
  homedepot: {
    label: 'The Home Depot',
    host: 'homedepot.com',
    productIdPattern: null,
    sellerOffers: false,
    vendorTier: 1,
  },
  partstown: {
    label: 'Partstown',
    host: 'partstown.com',
    productIdPattern: null,
    sellerOffers: false,
    vendorTier: 2,
  },
  wayfair: {
    label: 'Wayfair',
    host: 'wayfair.com',
    productIdPattern: null,
    sellerOffers: false,
    vendorTier: 1,
  },
  ebay: {
    label: 'eBay',
    host: 'ebay.com',
    productIdPattern: null,
    sellerOffers: false,
    vendorTier: 3,
  },
} as const satisfies Record<string, RetailerSpec>;

export type RetailerKey = keyof typeof RETAILERS;

/** Derived, so it can never disagree with the specs above. */
export const SUPPORTED_RETAILERS: readonly RetailerKey[] = Object.keys(RETAILERS) as RetailerKey[];

export function retailerLabel(retailer: RetailerKey): string {
  return RETAILERS[retailer].label;
}

/** The registered domain, for callers that need to name or link the store. */
export function retailerHost(retailer: RetailerKey): string {
  return RETAILERS[retailer].host;
}

/** The tier of the store's own vendor row (see `RetailerSpec.vendorTier`). */
export function retailerVendorTier(retailer: RetailerKey): 1 | 2 | 3 {
  return RETAILERS[retailer].vendorTier;
}

/** Whether Zinc can give a live price for this store's products (PM-538). */
export function hasLiveOffers(retailer: RetailerKey): boolean {
  return RETAILERS[retailer].sellerOffers;
}

export interface ResolvedProduct {
  retailer: RetailerKey;
  /** The retailer's own id (ASIN / item id / TCIN) when the URL encodes one. */
  productId: string | null;
  url: string;
}

function hostMatches(host: string, domain: string): boolean {
  return host === domain || host.endsWith(`.${domain}`);
}

export function isOrderableRetailer(key: string): key is RetailerKey {
  return Object.prototype.hasOwnProperty.call(RETAILERS, key);
}

/**
 * Resolves a product-page URL to a stable retailer key and, where the URL
 * pattern is unambiguous, the retailer's own product id.
 *
 * Why URL-derived and not vendor-derived: `vendors` is unique only on
 * (organization_id, name) — free text an LLM read off a page — so "Amazon",
 * "Amazon Business" and "amazon.com" are three different rows, and different
 * orgs get different UUIDs for the same retailer. A money decision must not
 * hang off that. The URL host is the only stable signal we have, and it is
 * also exactly what Zinc keys off.
 */
export function detectRetailer(url: string | null | undefined): ResolvedProduct | null {
  // safeHttpUrl enforces the http(s) allowlist we already use everywhere an
  // LLM-sourced URL is rendered.
  const safe = safeHttpUrl(url);
  if (!safe) return null;

  let parsed: URL;
  try {
    parsed = new URL(safe);
  } catch {
    return null;
  }

  const host = parsed.hostname.toLowerCase();
  const found = (Object.entries(RETAILERS) as [RetailerKey, RetailerSpec][]).find(([, spec]) =>
    hostMatches(host, spec.host),
  );
  if (!found) return null;
  const [retailer, spec] = found;
  if (spec.excludedHosts?.some((other) => hostMatches(host, other))) return null;

  const matched = spec.productIdPattern?.exec(parsed.pathname) ?? null;
  const productId = matched?.[1] ? matched[1].toUpperCase() : null;

  return { retailer, productId, url: safe };
}
