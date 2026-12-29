import Stripe from 'stripe';
import { logger } from '@/lib/logger';
import { isValidStripePriceId, normalizeStripePriceId } from '@/lib/stripe/price-id';

/**
 * The Stripe API version this code is written against.
 *
 * Pinned deliberately. Left unset, the SDK silently adopts whatever version its
 * own build pins, so a routine `stripe` dependency bump can change API behaviour
 * with no code change and no review — which is exactly how PM-423 reached
 * production: 2026-07-29.dahlia renamed the Checkout `ui_mode` values
 * (`embedded` → `embedded_page`) and every "Add a card" attempt started 400ing.
 *
 * `Stripe.LatestApiVersion` is a SINGLE string literal — the exact version the
 * installed SDK pins — not a union of supported versions. So ANY `stripe` bump
 * that moves it fails `npm run typecheck`, including a patch release. That is
 * the intent: the version this code was written against becomes a deliberate,
 * reviewed decision rather than a side effect of `npm update`. Treat the type
 * error as the signal to read Stripe's upgrade guide and migrate the call sites
 * in the same change — starting with `ui_mode` in subscription-checkout.ts.
 *
 * 2026-07-29 → 2026-08-26 (PM-464, with the stripe unpin from PM-462's
 * overrides block): a within-Dahlia monthly, additive-only by Stripe's
 * versioning contract. Reviewed the changelog against every type in
 * HANDLED_STRIPE_EVENT_TYPES — no payload shape changes; the additions are
 * opt-in params (Checkout card funding filters), standardized payment-method
 * error CODES (new possible values, which nothing here switches on
 * exhaustively), and the flexible-billing item limit (20 → 100).
 */
export const STRIPE_API_VERSION = '2026-08-26.dahlia' satisfies Stripe.LatestApiVersion;

let _stripe: Stripe | null = null;

export function getStripe(): Stripe {
  if (_stripe) return _stripe;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) throw new Error('STRIPE_SECRET_KEY is not set');
  _stripe = new Stripe(key, { apiVersion: STRIPE_API_VERSION });
  return _stripe;
}

/**
 * Stripe encodes livemode in the key prefix. Mirrors `isZincTestMode()` in
 * lib/ordering/config.ts — the established way this repo tells a sandbox
 * credential from a live one.
 *
 * Takes the key rather than reading `process.env`, so the E2E gate — which is a
 * pure function over an injected env — can share this one rule instead of
 * re-spelling the prefix. There was a `isStripeTestMode()` here that read the
 * environment itself; it had no callers at all, and the safety it claimed to
 * provide was really being done by a second copy of this check in the gate.
 */
export function isStripeTestKey(key: string | undefined): boolean {
  return (key ?? '').startsWith('sk_test_');
}

export const STRIPE_PRICES = {
  starter: () => requirePriceEnv('STRIPE_PRICE_STARTER'),
  pro: () => requirePriceEnv('STRIPE_PRICE_PRO'),
  camera: () => requirePriceEnv('STRIPE_PRICE_CAMERA'),
};

function requirePriceEnv(name: string): string {
  const raw = process.env[name];
  if (!raw) throw new Error(`${name} is not set`);
  const value = normalizeStripePriceId(name, raw);
  if (!isValidStripePriceId(value)) {
    // Never interpolate the raw value into a user-facing path — respond.ts
    // deliberately withholds upstream messages. This throw is caught by the
    // route layer and mapped to a config-shaped error.
    throw new Error(`${name} is not a valid Stripe Price id`);
  }
  if (value !== raw) {
    // Self-healed, but the dashboard is still wrong: surface it so it gets
    // fixed rather than silently depending on this shim forever.
    logger.error('stripe: Price env needed normalising — fix the value in Vercel', {
      name,
      normalized: value,
    });
  }
  return value;
}
