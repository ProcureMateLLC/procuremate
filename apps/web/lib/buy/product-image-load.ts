import { extractProductImage } from './product-page-image';
import { publicUrl as safeUrl, requestPublicUrl } from '@/lib/images/public-http';
import { rasterContentType } from '@/lib/images/raster-type';

const FETCH_TIMEOUT_MS = 5000;
const MAX_HTML_BYTES = 2_000_000;
const MAX_IMAGE_BYTES = 6_000_000;
const BROWSER_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';

const MAX_REDIRECTS = 4;

async function fetchWithTimeout(
  url: string,
  init: { headers: Record<string, string> },
): Promise<Response | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    return await requestPublicUrl(new URL(url), { ...init, signal: controller.signal });
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * fetch() that re-validates the host on EVERY redirect hop instead of trusting
 * redirect:'follow' to stay on a public host. Each hop's URL and DNS answers are
 * validated, and the socket connects to that vetted IP, including after redirects.
 */
async function safeFetch(
  initial: URL,
  init: { headers: Record<string, string> },
): Promise<Response | null> {
  let url: URL = initial;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const res = await fetchWithTimeout(url.toString(), init);
    if (!res) return null;
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => undefined);
      if (!loc) return res;
      const next = safeUrl(new URL(loc, url).toString());
      if (!next) return null;
      url = next;
      continue;
    }
    // Native HTTP has no Response.url; preserve the last redirect's base for
    // relative product metadata and direct-image catalogue URLs.
    if (!res.url) Object.defineProperty(res, 'url', { value: url.toString(), configurable: true });
    return res;
  }
  return null; // too many redirects
}

async function readBytes(response: Response, limit: number): Promise<Uint8Array | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    void reader.cancel().catch(() => undefined);
  }, FETCH_TIMEOUT_MS);
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) return null;
      chunks.push(value);
    }
    if (expired) return null;
    const bytes = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    void reader.cancel().catch(() => undefined);
  }
}

async function readBounded(response: Response, limit: number): Promise<string | null> {
  const bytes = await readBytes(response, limit);
  return bytes ? new TextDecoder().decode(bytes) : null;
}

/** Cache the retailer page so a research pass and the board use the same image source. */
async function resolveFromPage(pageUrl: URL): Promise<string | null> {
  const res = await safeFetch(pageUrl, {
    headers: { 'user-agent': BROWSER_UA, accept: 'text/html,application/xhtml+xml' },
  });
  if (!res?.ok) return null;
  const ct = res.headers.get('content-type') ?? '';
  // A catalogue listing hands us the retailer's photo URL directly; the picture
  // IS the page, so there is nothing to extract.
  if (ct.startsWith('image/')) {
    await res.body?.cancel().catch(() => undefined);
    return res.url || pageUrl.toString();
  }
  if (ct && !ct.includes('html')) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  // A mid-body read error (reset connection, bad gzip) must not throw — it would
  // escape resolveImageUrl and fan out as a 500 to every coalesced caller.
  const body = await readBounded(res, MAX_HTML_BYTES);
  if (body === null) return null;
  return extractProductImage(body, res.url || pageUrl.toString());
}

/**
 * Resolve the product page's product metadata into a single external image URL. Pure
 * I/O, wrapped by the cache below.
 *
 * The retailer page is the ONLY source (PM-466). There used to be a name-based
 * Wikipedia fallback here; it illustrated products with the lead image of
 * whatever encyclopedia article best matched the name — sometimes a brand logo,
 * sometimes a photo of a place or a people. Nothing about a general-knowledge
 * search can be made product-safe, so a card without a verified retailer page
 * shows its category icon instead. Do not re-add a name-guess lookup.
 */
async function resolveImageUrl(rawUrl: string): Promise<string | null> {
  const pageUrl = safeUrl(rawUrl);
  if (!pageUrl) return null;
  return resolveFromPage(pageUrl);
}

// Resolving an image means scraping the product page — slow, and flaky when a
// whole board of cards asks at once. Cache the resolved URL on the (warm)
// instance and coalesce concurrent identical lookups so a page-load burst
// triggers at most one scrape per item, and repeat visits skip scraping entirely.
const RESOLVE_TTL_MS = 6 * 60 * 60 * 1000; // 6h for a hit
const MISS_TTL_MS = 10 * 60 * 1000; // 10m for a miss (so new images surface soon)
const MAX_CACHE_ENTRIES = 1000;
const resolveCache = new Map<string, { url: string | null; at: number }>();
const inflight = new Map<string, Promise<string | null>>();

export async function resolveProductImage(rawUrl: string): Promise<string | null> {
  const key = rawUrl;
  const cached = resolveCache.get(key);
  if (cached && Date.now() - cached.at < (cached.url ? RESOLVE_TTL_MS : MISS_TTL_MS)) {
    return cached.url;
  }
  const pending = inflight.get(key);
  if (pending) return pending;

  const p = resolveImageUrl(rawUrl)
    // A failed resolve is a miss, not a 500 — and must be cached like one so the
    // whole burst of coalesced callers gets a clean 404 → icon, not a rejection.
    .catch(() => null)
    .then((url) => {
      if (resolveCache.size >= MAX_CACHE_ENTRIES) {
        const oldest = resolveCache.keys().next().value;
        if (oldest !== undefined) resolveCache.delete(oldest);
      }
      resolveCache.set(key, { url, at: Date.now() });
      return url;
    })
    .finally(() => inflight.delete(key));
  inflight.set(key, p);
  return p;
}

/** Stream the exact retailer photo through our authenticated same-origin route. */
export async function loadProductImage(rawUrl: string): Promise<Response | null> {
  const imageUrl = await resolveProductImage(rawUrl);
  if (!imageUrl) return null;

  const imgUrl = safeUrl(imageUrl);
  if (!imgUrl) return null;

  // Referer = the product page's origin (helps hotlink-protected vendor images).
  const pageOrigin = safeUrl(rawUrl)?.origin ?? null;

  const res = await safeFetch(imgUrl, {
    headers: { 'user-agent': BROWSER_UA, accept: 'image/*', referer: pageOrigin ?? imgUrl.origin },
  });
  const ct = res?.headers.get('content-type') ?? '';
  if (!res?.ok || !ct.startsWith('image/')) {
    await res?.body?.cancel().catch(() => undefined);
    return null;
  }
  const bytes = await readBytes(res, MAX_IMAGE_BYTES);
  if (!bytes) return null;
  const contentType = rasterContentType(bytes, ct);
  if (!contentType) return null;
  const buf = new Uint8Array(bytes).buffer;
  return new Response(buf, {
    status: 200,
    headers: {
      'content-type': contentType,
      'cache-control': 'private, max-age=86400',
      'content-security-policy': "default-src 'none'; sandbox",
      'x-content-type-options': 'nosniff',
    },
  });
}
