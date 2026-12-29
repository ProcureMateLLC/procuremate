// PWA service-worker runtime caching allowlist — STATIC ASSETS ONLY.
//
// This intentionally replaces @ducanh2912/next-pwa's DEFAULT runtimeCaching,
// which cached `/api` responses, RSC payloads, navigation documents and
// `_next/data` JSON with NetworkFirst. Those requests carry live inventory
// counts and reorder verdicts, and the service worker was serving stale copies
// nondeterministically — the root cause of the "count is wrong until I refresh"
// / "differs across devices" reports. A service worker that only ever caches
// immutable static assets can never serve a stale count.
//
// CommonJS on purpose: `next.config.js` requires this at build-config time, and
// lib/pwa/__tests__/runtime-caching.test.ts locks the "never cache data"
// invariant so a future edit can't silently reintroduce data caching.
//
// Supplying `runtimeCaching` replaces the default list because next-pwa's
// `extendDefaultRuntimeCaching` defaults to false.

const DAY = 24 * 60 * 60;
const MONTH = 30 * DAY;

/** @type {import('workbox-build').RuntimeCaching[]} */
const staticOnlyRuntimeCaching = [
  {
    // Content-hashed build chunks — immutable, safe to cache long-lived.
    urlPattern: /\/_next\/static\/.+/i,
    handler: 'CacheFirst',
    options: {
      cacheName: 'next-static',
      expiration: { maxEntries: 128, maxAgeSeconds: MONTH },
    },
  },
  {
    // next/image optimized output (query-string URLs, not documents).
    urlPattern: /\/_next\/image\?url=.+/i,
    handler: 'StaleWhileRevalidate',
    options: {
      cacheName: 'next-image',
      expiration: { maxEntries: 64, maxAgeSeconds: DAY },
    },
  },
  {
    urlPattern: /\.(?:woff|woff2|ttf|otf|eot)$/i,
    handler: 'CacheFirst',
    options: {
      cacheName: 'static-fonts',
      expiration: { maxEntries: 32, maxAgeSeconds: MONTH },
    },
  },
  {
    urlPattern: /\.(?:png|jpg|jpeg|gif|webp|avif|svg|ico)$/i,
    handler: 'StaleWhileRevalidate',
    options: {
      cacheName: 'static-images',
      expiration: { maxEntries: 128, maxAgeSeconds: MONTH },
    },
  },
  {
    // Any other same-origin static script/style not already precached.
    urlPattern: /\.(?:js|css)$/i,
    handler: 'StaleWhileRevalidate',
    options: {
      cacheName: 'static-js-css',
      expiration: { maxEntries: 64, maxAgeSeconds: MONTH },
    },
  },
];

module.exports = { staticOnlyRuntimeCaching };
