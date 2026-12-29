import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { logger } from '@/lib/logger';

type Sb = SupabaseClient<Database>;

/**
 * Event types the webhook handler acts on. MUST stay in sync with the switch in
 * `app/api/stripe/webhook/route.ts` — the health check only compares these, so an
 * unsubscribed/no-op type can never be a false "missing" signal.
 *
 * `checkout.session.async_payment_succeeded` was missing from this list while the
 * route handled it, so a delivery outage affecting delayed-notification payments
 * (ACH, Bacs) — money taken, access never granted — was invisible to the very
 * check built to catch that. A parity test now derives the route's `case` labels
 * from its source and fails if the two ever diverge again.
 *
 * It is also the list the live Stripe endpoint must be configured to SEND —
 * `config-health.ts` compares the endpoint's enabled events against it.
 */
export const HANDLED_STRIPE_EVENT_TYPES: string[] = [
  'customer.subscription.created',
  'customer.subscription.updated',
  'customer.subscription.deleted',
  'customer.subscription.trial_will_end',
  'setup_intent.succeeded',
  'payment_method.detached',
  'invoice.payment_failed',
  'invoice.payment_action_required',
  'invoice.paid',
  'charge.dispute.created',
  'checkout.session.completed',
  'checkout.session.async_payment_succeeded',
];

export interface WebhookHealthResult {
  total: number;
  recorded: number;
  missing: number;
  sampleMissing: string[];
}

/**
 * Detect a silently-failing Stripe webhook by comparing what Stripe GENERATED against
 * what our handler RECORDED in `stripe_events`. Every received event is inserted there
 * before processing, so a handled-type event that Stripe generated but we never recorded
 * means delivery/verification failed (e.g. a wrong `STRIPE_WEBHOOK_SECRET` — the class of
 * outage that sat undetected for weeks). Precise: zero false positives, because it only
 * looks at handled types and skips events too recent to have been delivered yet.
 *
 * Logs `error` (→ Sentry) when the miss count reaches `alertThreshold`, so this is the
 * proactive detector that complements the per-delivery signature-failure log.
 */
export async function checkStripeWebhookHealth(
  stripe: Stripe,
  sb: Sb,
  opts?: { windowSeconds?: number; deliveryLagSeconds?: number; alertThreshold?: number },
): Promise<WebhookHealthResult> {
  const windowSeconds = opts?.windowSeconds ?? 86_400; // look back 24h
  const deliveryLagSeconds = opts?.deliveryLagSeconds ?? 300; // ignore events < 5m old (in-flight)
  const alertThreshold = opts?.alertThreshold ?? 1;

  const nowSec = Math.floor(Date.now() / 1000);
  // Filter to handled types server-side so 100 events of headroom covers the window
  // even when total account event volume is high (avoids a pagination blind spot).
  const list = await stripe.events.list({
    limit: 100,
    types: HANDLED_STRIPE_EVENT_TYPES,
    created: { gte: nowSec - windowSeconds, lte: nowSec - deliveryLagSeconds },
  });

  // Defensive: keep the client-side filter in case an event of another type slips through.
  const handled = list.data.filter((e) => HANDLED_STRIPE_EVENT_TYPES.includes(e.type));
  if (handled.length === 0) {
    return { total: 0, recorded: 0, missing: 0, sampleMissing: [] };
  }

  const ids = handled.map((e) => e.id);
  const { data: rows, error } = await sb.from('stripe_events').select('id').in('id', ids);
  if (error) {
    // A DB read failure must NOT masquerade as a webhook outage (rows=null would make
    // every event look "missing" and fire a false alert). Log it distinctly and bail.
    logger.error('stripe webhook health: could not read stripe_events (skipping this run)', {
      error: error.message,
    });
    return { total: handled.length, recorded: 0, missing: 0, sampleMissing: [] };
  }
  const recorded = new Set((rows ?? []).map((r) => r.id));
  const missingIds = ids.filter((id) => !recorded.has(id));

  if (missingIds.length >= alertThreshold) {
    logger.error(
      'stripe webhook health: Stripe events missing from stripe_events — webhook may be failing delivery/verification',
      {
        windowSeconds,
        total: handled.length,
        missing: missingIds.length,
        sampleMissing: missingIds.slice(0, 5),
      },
    );
  }

  return {
    total: handled.length,
    recorded: recorded.size,
    missing: missingIds.length,
    sampleMissing: missingIds.slice(0, 5),
  };
}
