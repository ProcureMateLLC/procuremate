// @ducanh2912/next-pwa is a maintained fork of next-pwa with current workbox
// (drops the vulnerable serialize-javascript / rollup-plugin-terser chain).
// skipWaiting moved into workboxOptions in this fork's API.
const { staticOnlyRuntimeCaching } = require('./lib/pwa/runtime-caching');
const withPWA = require('@ducanh2912/next-pwa').default({
  dest: 'public',
  disable: process.env.NODE_ENV === 'development',
  // Registration is owned by ServiceWorkerRegistration so redirected hosts
  // cannot attempt a cross-origin worker and failures are always handled (PM-490).
  register: false,
  // The start URL ("/") is an authenticated redirect into the app. We don't want
  // the SW touching authenticated navigation at all:
  //  - cacheStartUrl:false   → don't precache "/".
  //  - dynamicStartUrl:false → drop next-pwa's runtime NetworkFirst "start-url"
  //    route (which cached the redirect as a synthetic 200) AND unset
  //    __PWA_START_URL__, which is what makes sw-entry monkeypatch
  //    history.pushState to fetch("/") on every navigation — the source of the
  //    prod `TypeError: Load failed` unhandled-rejection stream.
  cacheStartUrl: false,
  dynamicStartUrl: false,
  workboxOptions: {
    skipWaiting: true,
    // STATIC ASSETS ONLY. Replaces next-pwa's default runtimeCaching, which
    // cached /api, RSC payloads, navigation documents and _next/data JSON with
    // NetworkFirst — all of which carry live inventory counts/verdicts, so the
    // SW was serving stale copies (counts wrong until a refresh, differing
    // per-device). See lib/pwa/runtime-caching.js and its test.
    runtimeCaching: staticOnlyRuntimeCaching,
  },
});

const withBundleAnalyzer = require('@next/bundle-analyzer')({
  enabled: process.env.ANALYZE === 'true',
});

const { withSentryConfig } = require('@sentry/nextjs');

// Build the CSP as a single line per directive, joined by `; `. Keeping this
// in a const (rather than inline) makes it diffable and lets us tighten it
// later (e.g. switch from `'unsafe-inline'` styles to nonces).
//
// Next dev mode requires `'unsafe-eval'` for the React refresh runtime. We
// drop it in production.
const isDev = process.env.NODE_ENV === 'development';
const cspDirectives = {
  'default-src': ["'self'"],
  'script-src': [
    "'self'",
    "'unsafe-inline'",
    ...(isDev ? ["'unsafe-eval'"] : []),
    'https://*.posthog.com',
    // Cloudflare Web Analytics injects this exact beacon host at the edge.
    // Keep it host-specific rather than widening script-src to *.cloudflare.com.
    'https://static.cloudflareinsights.com',
    // Stripe.js + Embedded Checkout (components/billing/embedded-checkout-panel.tsx).
    // Without js.stripe.com loadStripe() is blocked ("Failed to load Stripe.js");
    // the Embedded Checkout form itself is served from checkout.stripe.com, and
    // Stripe.js may load additional scripts from *.js.stripe.com. Per Stripe's CSP
    // guide (docs.stripe.com/security/guide) — all three are required or the modal
    // is blank. (Its *frame* origins are whitelisted in frame-src below.)
    'https://js.stripe.com',
    'https://*.js.stripe.com',
    'https://checkout.stripe.com',
  ],
  // Fonts (Manrope, DM Sans) are self-hosted by next/font at build time and
  // served from 'self' — no Google Fonts origins needed.
  'style-src': ["'self'", "'unsafe-inline'"],
  'font-src': ["'self'", 'data:'],
  'img-src': ["'self'", 'data:', 'blob:', 'https:'],
  'connect-src': [
    "'self'",
    'https://*.supabase.co',
    'wss://*.supabase.co',
    'https://api.anthropic.com',
    'https://*.posthog.com',
    // Sentry ingest — required so the browser SDK can POST events under CSP.
    'https://*.sentry.io',
    // Stripe API — embedded checkout XHRs to api.stripe.com; the Embedded
    // Checkout iframe itself talks to checkout.stripe.com.
    'https://api.stripe.com',
    'https://checkout.stripe.com',
  ],
  // Sentry Session Replay compresses payloads in a Web Worker created from a
  // blob: URL. Without this, default-src 'self' blocks the worker and replay
  // falls back to slower uncompressed uploads (or fails).
  'worker-src': ["'self'", 'blob:'],
  // frame-src allows exactly:
  //  - 'self'/'blob:': the invoice PDF preview frames a same-origin `blob:` URL
  //    (components/invoices/file-preview.tsx) — the API route can't be framed
  //    directly because it inherits the global X-Frame-Options: DENY below, and
  //    a `blob:` document carries no such header.
  //  - Stripe: Embedded Checkout renders inside a checkout.stripe.com iframe,
  //    with Stripe.js frames on js.stripe.com / *.js.stripe.com / hooks.stripe.com
  //    (components/billing/embedded-checkout-panel.tsx). Missing checkout.stripe.com
  //    is what blanks the "Add payment method" modal.
  // No other remote frames.
  'frame-src': [
    "'self'",
    'blob:',
    'https://js.stripe.com',
    'https://*.js.stripe.com',
    'https://hooks.stripe.com',
    'https://checkout.stripe.com',
  ],
  'frame-ancestors': ["'none'"],
  'object-src': ["'none'"],
  'base-uri': ["'self'"],
  'form-action': ["'self'"],
  // Report violations to our own collector (app/api/csp-report) so CSP breakage
  // is visible instead of silent. report-uri is the widely-supported form;
  // report-to (backed by the Reporting-Endpoints header below) is the modern one.
  'report-uri': ['/api/csp-report'],
  'report-to': ['csp-endpoint'],
  // Prod only — on http://localhost this would tell the browser to upgrade
  // every request to HTTPS, causing net::ERR_SSL_PROTOCOL_ERROR in dev.
  ...(isDev ? {} : { 'upgrade-insecure-requests': [] }),
};
const cspHeader = Object.entries(cspDirectives)
  .map(([directive, sources]) =>
    sources.length > 0 ? `${directive} ${sources.join(' ')}` : directive,
  )
  .join('; ');

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // Lint is already a required CI check (`npm run lint` → `eslint .`, which
  // covers the test files too — see .github/workflows/test.yml). Running it a
  // second time inside `next build` gated production deploys on a *differently
  // resolved* dependency tree: on Vercel the @testing-library types failed to
  // resolve, so `screen.queryByRole()` degraded to `any`, and a non-null
  // assertion that is genuinely necessary under real types was reported as
  // "unnecessary" — and no-unnecessary-type-assertion is an error, not a
  // warning. That froze every production deploy for a day while CI stayed
  // green, because the two environments disagreed about a type.
  // CI lints; the build compiles. Type errors still fail the build (we
  // deliberately do NOT set typescript.ignoreBuildErrors).
  eslint: { ignoreDuringBuilds: true },
  transpilePackages: ['@procuremate/shared-types'],
  // heic-convert pulls in libheif-js (wasm); keep it out of the server bundle so
  // it's loaded from node_modules at runtime instead of webpack-bundled.
  // @sentry/profiling-node ships a native .node binary — keeping it external
  // makes Next trace the binary into the serverless function so continuous
  // profiling loads at runtime on Vercel instead of failing to resolve.
  serverExternalPackages: [
    'heic-convert',
    '@sentry/profiling-node',
    // sharp measures clip quality on the server (lib/vision/clip-quality-measure.ts).
    // It ships native binaries that must be traced into the Vercel function
    // rather than bundled by webpack.
    'sharp',
  ],
  experimental: {
    optimizePackageImports: [
      '@radix-ui/react-dialog',
      '@radix-ui/react-dropdown-menu',
      '@radix-ui/react-label',
      '@radix-ui/react-slot',
    ],
  },
  images: {
    // Prefer AVIF when the browser supports it, with WebP as the broad fallback.
    formats: ['image/avif', 'image/webp'],
    localPatterns: [
      { pathname: '/api/product-image' },
      { pathname: '/brand/**' },
      { pathname: '/design/**' },
      { pathname: '/icons/**' },
    ],
    remotePatterns: [
      { protocol: 'https', hostname: '*.supabase.co' },
      { protocol: 'https', hostname: '*.supabase.in' },
    ],
  },
  // Browser capture was retired and its pages deleted. A bookmarked or reloaded
  // capture page lands where the next step is instead of on a 404: adding a camera,
  // or the Cameras page, which shows the camera as retired and offers removal.
  async redirects() {
    return [
      { source: '/camera/add', destination: '/camera/connect', permanent: false },
      { source: '/camera/:id/webcam', destination: '/camera', permanent: false },
      { source: '/camera/:id/snapshots', destination: '/camera', permanent: false },
      { source: '/camera/zones', destination: '/camera', permanent: false },
    ];
  },
  async headers() {
    return [
      {
        source: '/:path*',
        headers: [
          { key: 'Content-Security-Policy', value: cspHeader },
          // Backs the CSP `report-to csp-endpoint` directive above.
          { key: 'Reporting-Endpoints', value: 'csp-endpoint="/api/csp-report"' },
          { key: 'X-Frame-Options', value: 'DENY' },
          { key: 'X-Content-Type-Options', value: 'nosniff' },
          { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
          // Isolate our top-level browsing context. Kept at `-allow-popups`
          // (not the stricter `same-origin`) defensively so any popup-based flow
          // that relies on window.opener keeps working — Google sign-in itself
          // uses a full-page redirect, so it is unaffected either way. Tighten to
          // `same-origin` only after confirming no popup needs the opener.
          { key: 'Cross-Origin-Opener-Policy', value: 'same-origin-allow-popups' },
          // Camera and mic stay same-origin only: getUserMedia (snap-shelf) and
          // SpeechRecognition (voice dictation) are both gated on these — an
          // empty allowlist silently breaks them (PM-231).
          { key: 'Permissions-Policy', value: 'camera=(self), microphone=(self), geolocation=()' },
          {
            key: 'Strict-Transport-Security',
            value: 'max-age=63072000; includeSubDomains; preload',
          },
          // Opt into the JS Self-Profiling API so Sentry browser profiling can
          // collect client CPU profiles (Chromium-only; ignored elsewhere).
          { key: 'Document-Policy', value: 'js-profiling' },
        ],
      },
      {
        // Auth URLs carry single-use codes. Keep this after the global rule:
        // configured headers can override a route's Referrer-Policy response.
        source: '/auth/:path*',
        headers: [{ key: 'Referrer-Policy', value: 'no-referrer' }],
      },
    ];
  },
};

// withSentryConfig is the outermost wrapper. Source-map upload only runs when
// SENTRY_AUTH_TOKEN is present, so local/CI builds are unaffected.
module.exports = withSentryConfig(withBundleAnalyzer(withPWA(nextConfig)), {
  org: process.env.SENTRY_ORG,
  project: process.env.SENTRY_PROJECT,
  authToken: process.env.SENTRY_AUTH_TOKEN,
  silent: !process.env.CI,
  widenClientFileUpload: true,
  // Proxy browser events through a same-origin route so ad blockers that block
  // *.sentry.io don't silently drop client errors/replays/profiles. The route
  // is excluded from middleware (see middleware.ts matcher).
  tunnelRoute: '/monitoring',
  webpack: {
    // Strip the SDK's own debug logging from the bundle (does not affect Sentry Logs).
    treeshake: { removeDebugLogging: true },
    // Annotate React components at build time so client stack traces, replays,
    // and breadcrumbs name the component that threw — not minified frames.
    reactComponentAnnotation: { enabled: true },
  },
});
