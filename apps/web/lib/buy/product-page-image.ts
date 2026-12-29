/** Read a retailer's own product photograph, never a name-search or related item. */
const GENERIC_IMAGE = /(?:banner|share|logo|placeholder|sprite|og[-_]?default|social)/i;

function decode(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function imageUrl(value: unknown, base: string): string | null {
  if (Array.isArray(value)) {
    for (const image of value) {
      const url = imageUrl(image, base);
      if (url) return url;
    }
    return null;
  }
  if (value && typeof value === 'object') {
    const image = value as Record<string, unknown>;
    return imageUrl(image.contentUrl ?? image.url, base);
  }
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(decode(value), base);
    return /^https?:$/.test(url.protocol) && !GENERIC_IMAGE.test(url.pathname) ? url.href : null;
  } catch {
    return null;
  }
}

function products(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.flatMap(products);
  if (!value || typeof value !== 'object') return [];
  const node = value as Record<string, unknown>;
  const types = Array.isArray(node['@type']) ? node['@type'] : [node['@type']];
  if (types.includes('Product')) return [node];
  // Do not walk offers, ItemLists or recommendations: those describe other products.
  return [...products(node['@graph']), ...products(node.mainEntity)];
}

export function extractProductImage(html: string, pageUrl: string): string | null {
  const candidates: Record<string, unknown>[] = [];
  for (const script of html.matchAll(
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi,
  )) {
    try {
      candidates.push(...products(JSON.parse(script[1] ?? '') as unknown));
    } catch {
      // A malformed block must not hide the page's remaining product metadata.
    }
  }
  const path = (url: string) => new URL(url, pageUrl).pathname.replace(/\/$/, '');
  const matching = candidates.filter((product) => {
    if (typeof product.url !== 'string') return candidates.length === 1;
    try {
      return path(product.url) === path(pageUrl);
    } catch {
      return false;
    }
  });
  for (const product of matching) {
    const image = imageUrl(product.image, pageUrl);
    if (image) return image;
  }
  // Social metadata is a fallback for retailers without structured product data.
  for (const tag of html.matchAll(/<(?:meta|link)\b[^>]*>/gi)) {
    const attrs = new Map(
      [...tag[0].matchAll(/([\w:-]+)\s*=\s*["']([^"']*)["']/g)].map((a) => [
        a[1]!.toLowerCase(),
        a[2]!,
      ]),
    );
    const kind = attrs.get('property') ?? attrs.get('name') ?? attrs.get('rel');
    if (
      !kind ||
      !/^(?:og:image(?::secure_url|:url)?|twitter:image(?::src)?|image_src)$/i.test(kind)
    )
      continue;
    const image = imageUrl(attrs.get('content') ?? attrs.get('href'), pageUrl);
    if (image) return image;
  }
  return null;
}
