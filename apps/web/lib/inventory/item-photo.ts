import { selectedListingPhoto } from '@/lib/buy/catalogue-search';
import { safeHttpUrl } from '@/lib/buy/safe-url';

/**
 * PM-520: the retailer photo an item shows, from its own store listings and
 * never a guess (PM-466). The newest photo saved with one of the item's prices
 * wins; otherwise the photo kept with a listing a person picked for its
 * product (a pick with unknown shipping writes no price row, PM-629). No photo
 * keeps the category icon. One rule, so the item page and the Inventory list
 * can never show different pictures for the same item.
 */
export function pickItemPhoto(input: {
  /** The item's price rows, any order. */
  prices: readonly { image_url: string | null; quoted_at: string | null }[];
  /** `selected_listing` values of its product's picked listings. */
  listings: readonly unknown[];
}): string | null {
  const newest = [...input.prices]
    .filter((p) => safeHttpUrl(p.image_url))
    .sort((a, b) => Date.parse(b.quoted_at ?? '') - Date.parse(a.quoted_at ?? ''))[0];
  if (newest?.image_url) return newest.image_url;
  for (const listing of input.listings) {
    const photo = selectedListingPhoto(listing);
    if (photo) return photo;
  }
  return null;
}

/** Every item's photo at once, keyed by item id; items without one are absent. */
export function pickItemPhotos(input: {
  items: readonly { id: string; canonical_item_id: string | null }[];
  prices: readonly {
    inventory_item_id: string | null;
    image_url: string | null;
    quoted_at: string | null;
  }[];
  listings: readonly { canonical_item_id: string | null; selected_listing: unknown }[];
}): Map<string, string> {
  const pricesByItem = new Map<string, { image_url: string | null; quoted_at: string | null }[]>();
  for (const p of input.prices) {
    if (!p.inventory_item_id) continue;
    const list = pricesByItem.get(p.inventory_item_id) ?? [];
    list.push(p);
    pricesByItem.set(p.inventory_item_id, list);
  }
  const listingsByProduct = new Map<string, unknown[]>();
  for (const l of input.listings) {
    if (!l.canonical_item_id) continue;
    const list = listingsByProduct.get(l.canonical_item_id) ?? [];
    list.push(l.selected_listing);
    listingsByProduct.set(l.canonical_item_id, list);
  }
  const out = new Map<string, string>();
  for (const item of input.items) {
    const photo = pickItemPhoto({
      prices: pricesByItem.get(item.id) ?? [],
      listings: item.canonical_item_id ? (listingsByProduct.get(item.canonical_item_id) ?? []) : [],
    });
    if (photo) out.set(item.id, photo);
  }
  return out;
}
