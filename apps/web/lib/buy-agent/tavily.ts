import { tavily } from '@tavily/core';
import { asUpstreamQuotaError, isUpstreamQuotaError } from '@/lib/api/upstream-quota';
import { getEnv } from '@/lib/env';

export interface TavilyResult {
  url: string;
  title: string;
  content: string;
  /** True when `content` is the full extracted page text, not a search snippet.
   * Full-extracted pages are stronger price evidence (snippets can be stale). */
  fullyExtracted?: boolean;
}

// --- Tavily cost controls --------------------------------------------------
// 'basic' search/extract costs roughly half the credits of 'advanced'. Combined
// with fewer results and a single fallback query, this keeps per-item credit use
// bounded while still reliably surfacing a product page with a readable price.
const SEARCH_DEPTH = 'basic';
const EXTRACT_DEPTH = 'basic';
const MAX_RESULTS = 3;
/** Max URLs full-extracted per search — batched into ONE extract() round trip. */
const MAX_EXTRACT_URLS = 2;

// --- 429 backoff-retry -------------------------------------------------------
// Concurrent sweeps can trip Tavily's per-second limit; a short bounded retry
// keeps a 429 from silently dropping an item's research (the old behavior).
const RATE_LIMIT_RETRIES = 2;
const RATE_LIMIT_BASE_MS = 400;

function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /429|rate.?limit/i.test(msg);
}

async function withRateLimitRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (isUpstreamQuotaError(error)) throw asUpstreamQuotaError(error);
      if (!isRateLimitError(error) || attempt >= RATE_LIMIT_RETRIES) throw error;
      const delay = RATE_LIMIT_BASE_MS * 2 ** attempt + Math.random() * 200;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

// URL patterns that strongly suggest a specific product page
const PRODUCT_URL_RE = /\/(?:ip|dp|product|item|p|buy|pd|sku|products)\/[a-z0-9\-_]+/i;
// URL patterns that suggest a category/search page
const CATEGORY_URL_RE =
  /[?&](q|query|search|s|k)=|\/(?:search|browse|category|c\/|department|shop)(\/|$)/i;

export function isProductPage(url: string): boolean {
  return PRODUCT_URL_RE.test(url) && !CATEGORY_URL_RE.test(url);
}

// Content signals of a single-product listing: a visible price plus a
// cart/availability control. Used to qualify vendor URL formats the regex
// misses (e.g. WebstaurantStore /30776/product.html, Amazon /gp/product/).
const PRICE_CONTENT_RE = /\$\s?\d/;
const CART_CONTENT_RE = /add to cart|add to bag|buy now|in stock|out of stock|availability/i;

function isProductPageContent(content: string): boolean {
  return PRICE_CONTENT_RE.test(content) && CART_CONTENT_RE.test(content);
}

/**
 * Product-page check with a content fallback: the URL regex is the fast path;
 * when it doesn't match, full-extracted page content showing a price plus an
 * add-to-cart/availability signal also qualifies. A category/search URL never
 * qualifies regardless of content. Pass content ONLY when it is the page's own
 * extracted text (not a search snippet).
 */
export function isLikelyProductPage(url: string, content?: string): boolean {
  if (CATEGORY_URL_RE.test(url)) return false;
  if (PRODUCT_URL_RE.test(url)) return true;
  return content != null && isProductPageContent(content);
}

function productScore(url: string): number {
  if (PRODUCT_URL_RE.test(url) && !CATEGORY_URL_RE.test(url)) return 2;
  if (CATEGORY_URL_RE.test(url)) return 0;
  return 1;
}

// Extract product page URLs embedded in page content (category pages often link to listings).
function findProductUrlsInContent(content: string): string[] {
  const matches = content.match(/https?:\/\/[^\s"'<>\)\]]+/g) ?? [];
  return matches.filter((u) => isProductPage(u));
}

type TavilyClient = ReturnType<typeof tavily>;

/**
 * Full-extract one or more URLs in a single batched extract() round trip and
 * fold the page text back onto the matching results (paired with their OWN
 * urls — never an embedded link's). Best-effort: on failure the snippet stays.
 */
async function enrichWithExtracts(
  client: TavilyClient,
  results: TavilyResult[],
  urls: string[],
): Promise<void> {
  if (urls.length === 0) return;
  try {
    const extracted = await withRateLimitRetry(() =>
      client.extract(urls, { extractDepth: EXTRACT_DEPTH, format: 'markdown' }),
    );
    const byUrl = new Map<string, TavilyResult>(results.map((r) => [r.url, r]));
    (extracted.results ?? []).forEach((res, i) => {
      // Tavily echoes the url per extract result; fall back to request order.
      const url = (res as { url?: string }).url ?? urls[i];
      const target = url ? byUrl.get(url) : undefined;
      const raw = res.rawContent ?? '';
      if (target && raw.length > 200) {
        target.content = raw.slice(0, 8000);
        target.fullyExtracted = true;
      }
    });
  } catch (error) {
    if (isUpstreamQuotaError(error)) throw asUpstreamQuotaError(error);
    // Extract failed — results keep their snippets
  }
}

export async function tavilySearch(query: string): Promise<TavilyResult[]> {
  // Validated env, not raw process.env — a placeholder key is unset here (PM-338).
  const key = getEnv().TAVILY_API_KEY;
  if (!key) throw new Error('TAVILY_API_KEY not configured — web search unavailable');
  const client = tavily({ apiKey: key });

  const res = await withRateLimitRetry(() =>
    client.search(query, { searchDepth: SEARCH_DEPTH, maxResults: MAX_RESULTS }),
  );
  const results = res.results ?? [];
  if (results.length === 0) return [];

  // Prefer the result most likely to be a specific product page.
  const scored = [...results].sort((a, b) => productScore(b.url) - productScore(a.url));
  const mapped: TavilyResult[] = scored.map((r) => ({
    url: r.url,
    title: r.title ?? '',
    content: r.content ?? '',
  }));

  // Full-extract the pages whose prices we intend to cite — never price from a
  // snippet alone (snippets are cached and stale-price-prone). Product-page-likely
  // URLs first (cap 2, ONE batched round trip); when none, pull the top result's
  // fuller text so the extractor has more than a snippet for a category page.
  // Each result's content stays paired with its OWN url — promoting an embedded
  // product link here would cite that URL against this page's content (a price /
  // product mismatch). Finding a real product page is the step-4 fallback's job.
  const productUrls = mapped
    .filter((r) => isProductPage(r.url))
    .slice(0, MAX_EXTRACT_URLS)
    .map((r) => r.url);
  const urlsToExtract = productUrls.length > 0 ? productUrls : [mapped[0]!.url];
  await enrichWithExtracts(client, mapped, urlsToExtract);

  return mapped;
}

/**
 * Given a product name + vendor, search for a direct product page and return its URL + content.
 * Used as a fallback when the initial search returned a category/search URL.
 * Tries an exact-phrase query first, then unquoted (exact phrases over-constrain
 * when page titles differ slightly); returns null if no product page is found.
 */
export async function tavilyFindProductPage(
  productName: string,
  vendorName: string,
): Promise<TavilyResult | null> {
  const key = getEnv().TAVILY_API_KEY;
  if (!key) return null;
  const client = tavily({ apiKey: key });

  // Strip prose/price suffixes down to the clean product name. Split on em-dash
  // and pipe ONLY — never on '.', which truncates decimal sizes ("16.9 oz" → "16").
  const coreName = productName.split(/[|—]/)[0]?.trim() ?? productName;

  const queries = [`"${coreName}" ${vendorName} buy price`, `${coreName} ${vendorName} buy price`];

  for (const query of queries) {
    try {
      const res = await withRateLimitRetry(() =>
        client.search(query, {
          searchDepth: SEARCH_DEPTH,
          maxResults: MAX_RESULTS,
        }),
      );
      const scored = (res.results ?? []).sort((a, b) => productScore(b.url) - productScore(a.url));

      // First pass: confirmed product page URLs (strict match).
      for (const r of scored) {
        if (!isProductPage(r.url)) continue;
        return await extractPage(client, r.url, r.title ?? '', r.content ?? '');
      }

      // Second pass: scan snippets for embedded product URLs.
      for (const r of scored) {
        const embedded = findProductUrlsInContent(r.content ?? '')[0];
        if (!embedded) continue;
        return await extractPage(client, embedded, r.title ?? '', r.content ?? '');
      }

      // Third pass: accept any URL that isn't a known search/category page.
      // Catches vendor-specific URL formats (e.g. WebstaurantStore /30776/product.html)
      // that don't match our product URL regex but are clearly product listings.
      for (const r of scored) {
        if (CATEGORY_URL_RE.test(r.url)) continue;
        return await extractPage(client, r.url, r.title ?? '', r.content ?? '');
      }
    } catch (error) {
      if (isUpstreamQuotaError(error)) throw asUpstreamQuotaError(error);
      // best-effort — try next query
    }
  }
  return null;
}

/** Fetch a page's full text (fallback to the snippet) and wrap it as a result. */
async function extractPage(
  client: TavilyClient,
  url: string,
  title: string,
  snippet: string,
): Promise<TavilyResult> {
  let content = snippet;
  let fullyExtracted = false;
  try {
    const extracted = await withRateLimitRetry(() =>
      client.extract([url], { extractDepth: EXTRACT_DEPTH, format: 'markdown' }),
    );
    const raw = extracted.results[0]?.rawContent ?? '';
    if (raw.length > 200) {
      content = raw.slice(0, 8000);
      fullyExtracted = true;
    }
  } catch (error) {
    if (isUpstreamQuotaError(error)) throw asUpstreamQuotaError(error);
    // fall back to snippet
  }
  return { url, title, content, fullyExtracted };
}
