import type { ResearchedOffer } from './compute';
import { landedUnitCost } from './compute';

/**
 * A web-sourced vendor offer for an inventory item, ready to persist into
 * `vendor_prices`. Every PriceOffer carries a verified product-page URL — these
 * come from the Tavily research pipeline, never from training-data estimates
 * (PM-172).
 */
export interface PriceOffer {
  vendor: string;
  url: string | null;
  unit_price: number;
  pack_size: number;
  shipping: number;
  currency: string;
  source: string | null;
  notes: string | null;
}

const isVerifiedUrl = (u: string | null | undefined): u is string =>
  typeof u === 'string' && /^https?:\/\//i.test(u);

/**
 * Flatten one Tavily research result — the chosen offer plus its runner-up
 * alternates — into persistable PriceOffers. Keeps ONLY offers with a verified
 * http(s) product-page URL and a real (vendor, positive unit price); dedups by
 * vendor+url; orders cheapest landed-per-unit first (matching the buy board's
 * comparator). Returns [] when research found nothing.
 */
export function verifiedOffersToPersist(top: ResearchedOffer | null): PriceOffer[] {
  if (!top) return [];
  const all: ResearchedOffer[] = [top, ...(top.alternates ?? [])];
  const seen = new Set<string>();
  const out: PriceOffer[] = [];
  for (const o of all) {
    if (!isVerifiedUrl(o.sourceUrl)) continue;
    if (!o.vendorName?.trim() || !Number.isFinite(o.unitPrice) || o.unitPrice <= 0) continue;
    const key = `${o.vendorName.trim().toLowerCase()}|${o.sourceUrl}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      vendor: o.vendorName.trim(),
      url: o.sourceUrl,
      unit_price: Math.round(o.unitPrice * 100) / 100,
      pack_size: Math.max(1, Math.round(o.packSize ?? 1)),
      shipping: Math.max(0, o.shipping ?? 0),
      currency: 'USD',
      source: o.sourceUrl,
      notes: o.notes ?? null,
    });
  }
  return out.sort(
    (a, b) =>
      landedUnitCost({ unitPrice: a.unit_price, packSize: a.pack_size, shipping: a.shipping }) -
      landedUnitCost({ unitPrice: b.unit_price, packSize: b.pack_size, shipping: b.shipping }),
  );
}
