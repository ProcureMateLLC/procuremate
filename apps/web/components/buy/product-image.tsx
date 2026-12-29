'use client';
import { useState } from 'react';
import { CategoryIcon, categoryKeyFor } from '@/components/inventory/category-icon';
import { productImageSrc } from '@/lib/buy/product-image-src';

/**
 * A product's picture, with the category icon as a calm fallback.
 *
 * Only items with a verified retailer page get a photo (PM-466) — most items
 * have none, so the fallback is the common path, not the error path. It has to
 * look deliberate rather than broken, which is why a miss renders the same
 * icon the rest of the app uses for that category instead of a torn-image
 * glyph or an empty box. A confidently wrong photo is worse than the icon,
 * which is why there is no name-based image lookup.
 *
 * `alt=""` on purpose: the product name is rendered directly beneath this in
 * the card, so announcing it again would just make a screen reader say
 * everything twice.
 */
export function ProductImage({
  name,
  category,
  productUrl,
  imageUrl = null,
  iconSize = 30,
}: {
  name: string;
  category: string | null;
  productUrl: string | null;
  /** The retailer's own photo URL when a listing carries one (Zinc catalogue). */
  imageUrl?: string | null;
  iconSize?: number;
}) {
  const src = productImageSrc({ productUrl, imageUrl });

  // Track WHICH src failed rather than a bare boolean: when a price re-scan
  // gives an item a new product URL, the card should try again instead of
  // staying stuck on the icon for the life of the mounted component.
  const [failedSrc, setFailedSrc] = useState<string | null>(null);

  if (src === null || failedSrc === src) {
    return (
      <span className="rcard-media-fallback" aria-hidden>
        <CategoryIcon id={categoryKeyFor(category, name)} size={iconSize} />
      </span>
    );
  }

  return (
    // A plain <img>, deliberately NOT next/image (PM-431): the optimizer
    // fetches the src server-side without the viewer's cookies, and
    // /api/product-image requires a session — so every optimized request came
    // back 401 and every card rendered broken. A direct browser fetch carries
    // the sign-in, keeps the endpoint's auth + rate limit meaningful, and the
    // proxy already bounds image size; the AVIF/resize step it loses never
    // worked in the first place.
    // eslint-disable-next-line @next/next/no-img-element
    <img
      className="rcard-media-img"
      src={src}
      alt=""
      width={640}
      height={360}
      // The board can hold a hundred products; only visible cards should fetch.
      loading="lazy"
      decoding="async"
      onError={() => setFailedSrc(src)}
    />
  );
}
