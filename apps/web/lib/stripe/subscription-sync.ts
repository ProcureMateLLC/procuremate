import { configuredPlanPrices, selectionFromSubscription } from './plan-subscription';
import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import type { BillingStatus } from '@/lib/billing/status';
import { sendBillingEmail } from '@/lib/billing/notify';
import { billingPaymentRecoveredEmail } from '@/lib/email/templates';
import { logger } from '@/lib/logger';

type Sb = SupabaseClient<Database>;
type SubscriptionRow = Database['public']['Tables']['subscriptions']['Insert'];

/**
 * The one status→`billing_status` mapping and the one `subscriptions` row shape,
 * plus the org status writer shared by the webhook (events) and the checkout
 * return path (`/api/billing/confirm-checkout`) — so no two entry points can map
 * the same Stripe fact to different app state. Signup (`createTrialSubscription`)
 * uses the row shape but writes its own initial `trialing`.
 *
 * The writers THROW on a DB failure. A swallowed write here is a permanent,
 * invisible Stripe↔DB desync ("paid in Stripe, still locked here"); throwing makes
 * the webhook 500 (Stripe retries) and the return path report failure instead of
 * claiming the checkout was applied.
 */

/** Stripe subscription status → our five-value `billing_status`. */
export function mapStripeStatusToBilling(status: Stripe.Subscription.Status): BillingStatus {
  switch (status) {
    case 'active':
      return 'active';
    case 'past_due':
    case 'unpaid':
      return 'past_due';
    case 'canceled':
    case 'incomplete_expired':
      return 'canceled';
    case 'trialing':
      return 'trialing';
    default:
      // 'incomplete', 'paused', anything new — treat as locked until resolved.
      return 'locked';
  }
}

/**
 * Shape a Stripe subscription into our `subscriptions` row. `current_period_*`
 * live on the SubscriptionItem (moved off the Subscription root in Stripe API
 * 2025-03-31.basil), so they are read from the first item.
 */
export function subscriptionRowFromStripe(
  sub: Stripe.Subscription,
  organizationId: string,
): SubscriptionRow {
  const firstItem = sub.items.data[0];
  const periodStart = firstItem?.current_period_start ?? null;
  const periodEnd = firstItem?.current_period_end ?? null;
  return {
    organization_id: organizationId,
    stripe_subscription_id: sub.id,
    status: sub.status,
    current_period_start: periodStart ? new Date(periodStart * 1000).toISOString() : null,
    current_period_end: periodEnd ? new Date(periodEnd * 1000).toISOString() : null,
    cancel_at_period_end: sub.cancel_at_period_end,
    updated_at: new Date().toISOString(),
  };
}

/**
 * Upsert the org's `subscriptions` row for `sub`. Throws (logged) on a DB
 * failure — with ONE exception: an FK violation on `organization_id` means the
 * org row was hard-deleted (e.g. the nightly QA onboarding run cleans up its
 * throwaway org while Stripe's subscription events are still in flight). That
 * is permanent — no retry can ever succeed, and a deleted org has no state to
 * desync — so it returns `'org_missing'` instead of throwing, and callers skip
 * the rest of their sync.
 */
export async function upsertSubscriptionRow(
  sb: Sb,
  sub: Stripe.Subscription,
  organizationId: string,
): Promise<'ok' | 'org_missing'> {
  const { error } = await sb
    .from('subscriptions')
    .upsert(subscriptionRowFromStripe(sub, organizationId), {
      onConflict: 'stripe_subscription_id',
    });
  if (error) {
    if (error.code === '23503') {
      logger.warn('stripe sync: subscription references an org that no longer exists — skipping', {
        organizationId,
        subscriptionId: sub.id,
        error: error.message,
      });
      return 'org_missing';
    }
    logger.error('stripe sync: subscriptions upsert failed', {
      organizationId,
      subscriptionId: sub.id,
      error: error.message,
    });
    throw new Error(`subscriptions upsert failed: ${error.message}`);
  }
  return 'ok';
}

/**
 * Write `billing_status`. Throws (logged) on a DB failure — see the module note.
 *
 * Also the single source of the "payment recovered" email: it fires on the
 * past_due → active transition (Stripe's `unpaid` is folded into `past_due` by
 * `mapStripeStatusToBilling`, so that is the only dunning value the DB holds), so
 * whichever event flips the org first (subscription.updated OR invoice.paid) sends
 * exactly one email — the other then sees the org already active and sends
 * nothing. Recovery is an ATOMIC compare-and-set: only the update whose WHERE
 * still matches a dunning row returns a row, so exactly ONE caller emails even
 * when Stripe delivers invoice.paid and subscription.updated concurrently.
 */
export async function setOrgBillingStatus(
  sb: Sb,
  organizationId: string,
  status: BillingStatus,
): Promise<void> {
  if (status === 'active') {
    const { data: recovered, error: recErr } = await sb
      .from('organizations')
      .update({ billing_status: 'active' })
      .eq('id', organizationId)
      .eq('billing_status', 'past_due')
      .select('id');
    if (recErr) {
      logger.error('stripe sync: billing_status recovery update failed', {
        organizationId,
        error: recErr.message,
      });
      throw new Error(`billing_status recovery update failed: ${recErr.message}`);
    }
    if (recovered && recovered.length > 0) {
      await sendBillingEmail(sb, { organizationId }, (r) =>
        billingPaymentRecoveredEmail({ organizationName: r.organizationName, appUrl: r.appUrl }),
      );
      return;
    }
    // Not a dunning recovery (trial→active, or already active): ensure active, no email.
  }

  const { error } = await sb
    .from('organizations')
    .update({ billing_status: status })
    .eq('id', organizationId);
  if (error) {
    logger.error('stripe sync: billing_status update failed', {
      organizationId,
      billingStatus: status,
      error: error.message,
    });
    throw new Error(`billing_status update failed: ${error.message}`);
  }
}

/** Writes selected plan access. Paid invoice evidence separately sets camera AI credit. */
export async function syncSubscriptionPlan(
  sb: Sb,
  sub: Stripe.Subscription,
  organizationId: string,
): Promise<void> {
  const selected = ['active', 'trialing'].includes(sub.status)
    ? selectionFromSubscription(sub, configuredPlanPrices())
    : { plan: 'starter' as const, extraCameras: 0 };
  const { error } = await sb.rpc('sync_billing_entitlements', {
    p_organization_id: organizationId,
    p_plan: selected.plan,
    p_extra_cameras: selected.extraCameras,
    p_force: true,
  });
  if (error) throw new Error('Could not synchronize subscription entitlements');
}
