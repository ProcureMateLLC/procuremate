import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { getStripe } from './client';
import { validatePlanPrices } from './plan-subscription';
import { subscriptionRowFromStripe } from './subscription-sync';
import { logger } from '@/lib/logger';

/** First month free. Matches the organizations.trial_ends_at default cadence. */
export const TRIAL_DAYS = 30;

/**
 * The signup free-trial subscription, as Stripe params. Pure so the CI Stripe
 * contract test can send exactly what production sends.
 *
 * - Single base line item ($250/mo, qty 1).
 * - Stripe owns the 30-day trial clock and emits `trial_will_end` ahead of expiry.
 * - `missing_payment_method: 'pause'` → if no card is on file when the trial ends,
 *   Stripe pauses the subscription (our webhook maps that to billing_status
 *   'locked'), rather than charging or cancelling.
 */
export function buildTrialSubscriptionParams(args: {
  customerId: string;
  organizationId: string;
  basePriceId: string;
}): Stripe.SubscriptionCreateParams {
  return {
    customer: args.customerId,
    items: [{ price: args.basePriceId, quantity: 1 }],
    trial_period_days: TRIAL_DAYS,
    collection_method: 'charge_automatically',
    trial_settings: { end_behavior: { missing_payment_method: 'pause' } },
    payment_settings: { save_default_payment_method: 'on_subscription' },
    metadata: {
      organization_id: args.organizationId,
      billing_plan: 'starter',
      paid_camera_count: '0',
    },
  };
}

/**
 * Create the org's free-trial subscription with NO payment method attached
 * (params: `buildTrialSubscriptionParams`).
 *
 * Idempotent: if the org already has a subscription row, this is a no-op so a
 * repeated onboarding/confirm can't create a second subscription.
 */
export async function createTrialSubscription(
  sb: SupabaseClient<Database>,
  opts: { organizationId: string; customerId: string },
): Promise<{ created: boolean; trialEnd: number | null }> {
  const { data: existing, error: lookupError } = await sb
    .from('subscriptions')
    .select('stripe_subscription_id')
    .eq('organization_id', opts.organizationId)
    .limit(1)
    .maybeSingle();
  if (lookupError) throw new Error('Could not verify existing billing');
  if (existing?.stripe_subscription_id) return { created: false, trialEnd: null };

  const stripe = getStripe();
  const prices = await validatePlanPrices(stripe, { plan: 'starter', extraCameras: 0 });
  // The DB mirror may be missing after a failed write. Stripe remains the
  // source of truth even after its 24-hour idempotency retention has elapsed.
  const subscriptions = await stripe.subscriptions.list({
    customer: opts.customerId,
    status: 'all',
    limit: 100,
  });
  if (subscriptions.has_more) throw new Error('Could not verify existing billing');
  if (subscriptions.data.some((sub) => !['canceled', 'incomplete_expired'].includes(sub.status))) {
    return { created: false, trialEnd: null };
  }
  const sub = await stripe.subscriptions.create(
    buildTrialSubscriptionParams({
      customerId: opts.customerId,
      organizationId: opts.organizationId,
      basePriceId: prices.starter,
    }),
    // Idempotency backstop: the local `subscriptions` row is the primary guard, but
    // if its upsert below fails (logged, not thrown) a retried onboarding would reach
    // create() again. Keying on the org collapses that to ONE Stripe subscription
    // instead of double-billing. (Stripe idempotency keys persist 24h.)
    { idempotencyKey: `trial-sub-${opts.organizationId}` },
  );

  // The Stripe subscription now exists. If either local write fails we must log
  // it (supabase-js returns { error } rather than throwing) — a failed upsert
  // here would make the idempotency guard above miss the row on a retry and
  // create a SECOND Stripe subscription (double billing), and a failed org
  // update would leave a valid trial looking unbilled/locked.
  const { error: subErr } = await sb
    .from('subscriptions')
    .upsert(subscriptionRowFromStripe(sub, opts.organizationId), {
      onConflict: 'stripe_subscription_id',
    });
  if (subErr) {
    logger.error('createTrialSubscription: subscriptions upsert failed', {
      organizationId: opts.organizationId,
      stripeSubscriptionId: sub.id,
      error: subErr.message,
    });
  }

  const trialEnd = sub.trial_end ?? null;
  const { error: orgErr } = await sb
    .from('organizations')
    .update({
      billing_status: 'trialing',
      trial_started_at: new Date().toISOString(),
      ...(trialEnd ? { trial_ends_at: new Date(trialEnd * 1000).toISOString() } : {}),
    })
    .eq('id', opts.organizationId);
  if (orgErr) {
    logger.error('createTrialSubscription: organizations update failed', {
      organizationId: opts.organizationId,
      stripeSubscriptionId: sub.id,
      error: orgErr.message,
    });
  }

  return { created: true, trialEnd };
}
