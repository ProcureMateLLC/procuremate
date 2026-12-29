import { describe, expect, it } from 'vitest';

import { staticOnlyRuntimeCaching } from '../runtime-caching';

/**
 * Invariant: the PWA service worker must cache STATIC ASSETS ONLY.
 *
 * It must never cache anything that can carry live inventory counts or verdicts
 * — `/api` responses, RSC/navigation documents, or `_next/data` JSON — because a
 * cached copy served on a later load is the root cause of the intermittent
 * "count is stale until I refresh" / "differs across devices" reports. next-pwa's
 * DEFAULT runtimeCaching cached all of those with NetworkFirst; this allowlist
 * replaces it. This test locks the boundary so a future edit can't silently
 * reintroduce data caching.
 */

// Workbox tests a RegExp urlPattern against the request URL. Reproduce that.
const matchesAnyRule = (url: string): boolean =>
  staticOnlyRuntimeCaching.some((rule) =>
    rule.urlPattern instanceof RegExp ? rule.urlPattern.test(url) : false,
  );

const origin = 'https://www.procuremateai.com';

describe('pwa static-only runtime caching allowlist', () => {
  // Carry (or can carry) live counts/verdicts — must NEVER be cached.
  const dataUrls = [
    `${origin}/`,
    `${origin}/dashboard`,
    `${origin}/inventory`,
    `${origin}/buy`,
    `${origin}/locations`,
    `${origin}/api/inventory`,
    `${origin}/api/inventory/3f2a9c7e`,
    `${origin}/api/recommendations`,
    `${origin}/api/billing/status`,
    `${origin}/inventory?_rsc=8k2n1`,
    `${origin}/_next/data/BUILD_ID/inventory.json`,
    `${origin}/manifest.json`,
  ];

  it.each(dataUrls)('does NOT cache data / navigation URL: %s', (url) => {
    expect(matchesAnyRule(url)).toBe(false);
  });

  // Immutable / static assets — safe to cache.
  const staticUrls = [
    `${origin}/_next/static/chunks/main-abc123.js`,
    `${origin}/_next/static/css/app-abc123.css`,
    `${origin}/_next/image?url=%2Ficons%2Ficon.png&w=640&q=75`,
    `${origin}/icons/icon-192x192.png`,
    `${origin}/favicon.ico`,
    `${origin}/fonts/manrope-latin.woff2`,
  ];

  it.each(staticUrls)('caches static asset URL: %s', (url) => {
    expect(matchesAnyRule(url)).toBe(true);
  });

  it('never uses NetworkFirst or a data-oriented cache name', () => {
    const cacheNames = staticOnlyRuntimeCaching.map((r) => r.options?.cacheName);
    const forbidden = [
      'apis',
      'pages',
      'pages-rsc',
      'pages-rsc-prefetch',
      'start-url',
      'next-data',
      'static-data-assets',
    ];
    for (const name of forbidden) expect(cacheNames).not.toContain(name);
    for (const rule of staticOnlyRuntimeCaching) {
      expect(rule.handler).not.toBe('NetworkFirst');
    }
  });
});
