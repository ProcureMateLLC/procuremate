/**
 * Whether the Stripe billing E2E suite is allowed to run (PM-355).
 *
 * These specs create customers, subscriptions, and test clocks, and advance time
 * to force real charges. Pointed at a live key that is not a drill — it would
 * bill actual customers and mangle real subscriptions. So the gate is defence in
 * depth and every layer must pass:
 *
 *   1. Never in production, whatever else is set.
 *   2. The secret key must be a TEST key. This is the layer that actually
 *      protects customers; the others protect against reaching it by accident.
 *   3. An explicit opt-in, so merely having a test key exported in a shell does
 *      not silently start creating billing objects on every `npm run test:e2e`.
 *
 * Pure and env-injected rather than reading process.env, so every branch is
 * unit-tested — the guard is the one piece here that must not be wrong, and it
 * would otherwise be the piece nothing covers. Mirrors `isZincTestMode()` in
 * lib/ordering/config.ts, the repo's existing key-prefix convention.
 */

import { isStripeTestKey } from '@/lib/stripe/client';

export interface StripeE2eEnv {
  stripeSecretKey?: string | undefined;
  /** STRIPE_E2E — the deliberate opt-in. */
  optIn?: string | undefined;
  /** VERCEL_ENV, which is 'production' on a prod deployment. */
  vercelEnv?: string | undefined;
  nodeEnv?: string | undefined;
}

export type StripeE2eGate = { allowed: true } | { allowed: false; reason: string };

export function stripeE2eGate(env: StripeE2eEnv): StripeE2eGate {
  // Checked FIRST and independently of the key: a production deployment holding
  // a test key by mistake still must not run a suite that manipulates billing.
  if (env.vercelEnv === 'production' || (!env.vercelEnv && env.nodeEnv === 'production')) {
    return { allowed: false, reason: 'Stripe billing E2E never runs against production.' };
  }
  if (!env.stripeSecretKey) {
    return {
      allowed: false,
      reason: 'STRIPE_SECRET_KEY is not set — skipping Stripe billing E2E.',
    };
  }
  if (!isStripeTestKey(env.stripeSecretKey)) {
    return {
      allowed: false,
      reason:
        'STRIPE_SECRET_KEY is not a test key (sk_test_…). Refusing to run billing E2E against live Stripe.',
    };
  }
  if (env.optIn !== '1') {
    return {
      allowed: false,
      reason:
        'Set STRIPE_E2E=1 to opt in to the Stripe billing E2E suite (it creates test clocks).',
    };
  }
  return { allowed: true };
}

/** The gate for the current process. */
export function currentStripeE2eGate(): StripeE2eGate {
  return stripeE2eGate({
    stripeSecretKey: process.env.STRIPE_SECRET_KEY,
    optIn: process.env.STRIPE_E2E,
    vercelEnv: process.env.VERCEL_ENV,
    nodeEnv: process.env.NODE_ENV,
  });
}
