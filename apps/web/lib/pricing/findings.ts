import type { SupabaseClient } from '@supabase/supabase-js';

interface Sb {
  from: SupabaseClient['from'];
}

/**
 * Pull the first http(s) URL out of a vendor_prices.source string. Engine-written
 * rows store "engine v1: <url>"; find-prices/cache rows store a bare URL; manual /
 * estimate rows have no URL. Returns the URL (a real, linkable source) or null.
 * The single verified-source filter shared by the item page and Mate.
 */
export function httpUrlFrom(source: string | null | undefined): string | null {
  if (!source) return null;
  const m = /https?:\/\/\S+/i.exec(source);
  return m ? m[0] : null;
}

/** Landed (delivered) pack cost: per-each unit_price × pack count + shipping. */
export function landedCost(p: {
  unit_price: number | null;
  pack_size: number | null;
  shipping: number | null;
}): number {
  return (p.unit_price ?? 0) * (p.pack_size ?? 1) + (p.shipping ?? 0);
}

export interface ItemOffer {
  vendor: string;
  perEach: number; // unit_price
  packPrice: number; // unit_price * pack_size
  landed: number; // unit_price * pack_size + shipping
  packSize: number;
  sourceUrl: string; // always present (verified-only)
  quotedAt: string;
}

export interface ItemFindings {
  currentBest: ItemOffer | null;
  offers: ItemOffer[]; // is_current, verified, cheapest unit_price first (mirrors the page)
  history: { quotedAt: string; landed: number; vendor: string; sourceUrl: string }[]; // verified, oldest-first
}

interface PriceRow {
  unit_price: number | null;
  pack_size: number | null;
  shipping: number | null;
  source: string | null;
  quoted_at: string;
  vendors: { name: string } | { name: string }[] | null;
}

const vendorName = (v: PriceRow['vendors']): string =>
  (Array.isArray(v) ? v[0]?.name : v?.name) ?? 'Unknown';

/**
 * Per-item price findings from vendor_prices — verified (source-linked) only.
 * Mirrors the inventory item page: current offers ordered by unit_price asc, full
 * history ordered by quoted_at asc. Reads only.
 */
export async function loadItemFindings(
  sb: Sb,
  organizationId: string,
  itemId: string,
): Promise<ItemFindings> {
  const select = 'unit_price, pack_size, shipping, source, quoted_at, vendors(name)';
  const [currentRes, historyRes] = await Promise.all([
    sb
      .from('vendor_prices')
      .select(select)
      .eq('inventory_item_id', itemId)
      .eq('organization_id', organizationId)
      .eq('is_current', true)
      .order('unit_price', { ascending: true }),
    sb
      .from('vendor_prices')
      .select(select)
      .eq('inventory_item_id', itemId)
      .eq('organization_id', organizationId)
      .is('comparison_evidence', null)
      .order('quoted_at', { ascending: true }),
  ]);
  if (currentRes.error) throw new Error(currentRes.error.message);
  if (historyRes.error) throw new Error(historyRes.error.message);

  const offers: ItemOffer[] = ((currentRes.data ?? []) as PriceRow[])
    .map((r) => ({ r, url: httpUrlFrom(r.source) }))
    .filter((x): x is { r: PriceRow; url: string } => x.url != null)
    .map(({ r, url }) => ({
      vendor: vendorName(r.vendors),
      perEach: r.unit_price ?? 0,
      packPrice: (r.unit_price ?? 0) * (r.pack_size ?? 1),
      landed: landedCost(r),
      packSize: r.pack_size ?? 1,
      sourceUrl: url,
      quotedAt: r.quoted_at,
    }));

  const history = ((historyRes.data ?? []) as PriceRow[])
    .map((r) => ({ r, url: httpUrlFrom(r.source) }))
    .filter((x): x is { r: PriceRow; url: string } => x.url != null)
    .map(({ r, url }) => ({
      quotedAt: r.quoted_at,
      landed: landedCost(r),
      vendor: vendorName(r.vendors),
      sourceUrl: url,
    }));

  return { currentBest: offers[0] ?? null, offers, history };
}
