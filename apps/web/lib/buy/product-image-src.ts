/**
 * `<img src>` for a product's picture, served through our own
 * `/api/product-image` proxy rather than hot-linking the retailer (which breaks
 * on hotlink protection, mixed content, and CORS).
 *
 * Only a verified retailer product page can yield a picture (PM-466). The old
 * name-based fallback searched Wikipedia and used the lead image of whatever
 * article matched — which illustrated products with brand logos, places, and
 * people. A confidently wrong photo is worse than no photo, so an item without
 * a product URL renders the category icon instead. Do not re-add a name-guess
 * fallback to fill the empty cards.
 *
 * Returns null when there is no product URL, so the caller renders the
 * category icon instead of firing a request that can only 404.
 */
export function productImageSrc(input: {
  /** Verified retailer product URL, when the item has a priced offer. */
  productUrl: string | null;
  /**
   * The retailer's own photo URL, when a catalogue listing carries one. Served
   * through the same proxy (which streams an image URL as-is), so it needs no
   * page scrape and no second lookup.
   */
  imageUrl?: string | null;
}): string | null {
  const photo = input.imageUrl?.trim();
  const url = photo !== undefined && photo !== '' ? photo : input.productUrl?.trim();
  if (!url) return null;

  const params = new URLSearchParams();
  params.set('url', url);
  return `/api/product-image?${params.toString()}`;
}
