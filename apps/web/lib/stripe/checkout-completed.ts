import type Stripe from 'stripe';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { getStripe } from './client';
import {
  mapStripeStatusToBilling,
  syncSubscriptionPlan,
  setOrgBillingStatus,
  upsertSubscriptionRow,
} from './subscription-sync';
import { logger } from '@/lib/logger';
import { pickRecoverableSubscription, isRecoverableSubscriptionStatus } from './recover-checkout';
import { hasSubscriptionPaymentSource } from './payment-source';

type Sb = SupabaseClient<Database>;

export type SubscriptionCheckoutOutcome =
  | { kind: 'applied'; organizationId: string }
  /** No org maps to the session's customer — a retry can't help; caller logs. */
  | { kind: 'unresolved_customer' }
  /** A live trial or consent metadata alone cannot grant paid workspace access. */
  | { kind: 'payment_method_missing'; organizationId: string }
  /**
   * The session's subscription is no longer this customer's live one (already
   * superseded / cancelled / expired, or on another customer). Nothing was
   * touched. A stale `session_id` replay (browser history, reopened tab, a late
   * webhook redelivery) lands here instead of cancelling the org's CURRENT sub.
   */
  | { kind: 'stale_subscription'; organizationId: string; subscriptionStatus: string };

const DEAD_STATUSES: ReadonlySet<Stripe.Subscription.Status> = new Set([
  'canceled',
  'incomplete_expired',
]);

/**
 * Apply a COMPLETED subscription-mode Checkout ("start / add a card") to our state.
 *
 * Reached from two independent paths — the `checkout.session.completed` webhook
 * and the browser's return to /billing/success (`/api/billing/confirm-checkout`)
 * — because webhook delivery is neither immediate nor guaranteed (the live
 * endpoint's event list has drifted before). Both call THIS, so the two paths
 * cannot disagree, and every step is idempotent so whichever lands second is a
 * no-op. Steps: fresh eligibility and winner check → card flag → mirror the new sub + `billing_status` (unlocks a
 * lapsed workspace now, without waiting for the subscription webhooks) →
 * supersede older subscriptions. Buildings never affect the selected plan.
 *
 * The supersede is the double-bill guard: the checkout attaches a default payment
 * method at the CUSTOMER level, and Stripe checks the customer's default PM at
 * trial end — so a *surviving* old sub would CHARGE, not pause. We read the
 * customer's subs from Stripe (not the local table, which onboarding failures can
 * leave incomplete). Metadata is cleared BEFORE cancelling so the cancel event is
 * ignored by the subscription handler (no false "access ended" email / status
 * clobber); a local row is dropped only after Stripe confirms the sub is
 * cancelled. Any invoice still OPEN on the superseded sub (a past-due renewal the
 * customer is replacing by paying now) is voided so a stale hosted-invoice link
 * can't collect a second time — a deliberate forgiveness of that balance.
 *
 * Throws — so a webhook caller 500s (Stripe retries) and the confirm route
 * reports failure rather than "applied" — on any failed DB write, the org lookup,
 * the subscription list, a supersede whose sub is still live afterwards, or a failed entitlement sync. Every step is safe to re-run, so the retry heals it.
 */
export async function applySubscriptionCheckout(
  sb: Sb,
  args: {
    customerId: string;
    subscriptionId: string;
  },
): Promise<SubscriptionCheckoutOutcome> {
  const { customerId, subscriptionId } = args;

  const { data: org, error: orgErr } = await sb
    .from('organizations')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();
  if (orgErr) {
    logger.error('stripe checkout apply: org lookup failed', {
      customerId,
      error: orgErr.message,
    });
    throw new Error('checkout apply: org lookup failed');
  }
  if (!org?.id) return { kind: 'unresolved_customer' };

  const stripe = getStripe();
  // Liveness guard. A Checkout Session is retrievable forever, so the SAME
  // completed session can be re-applied later — by which time its subscription
  // may have been superseded by a newer checkout. Applying it then would mirror a
  // dead sub (locking the org) and cancel the org's current one below.
  const subscription = await stripe.subscriptions.retrieve(subscriptionId);
  const subCustomer =
    typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id;
  if (
    !isRecoverableSubscriptionStatus(subscription.status) ||
    subscription.id !== subscriptionId ||
    subCustomer !== customerId ||
    subscription.metadata.organization_id !== org.id
  ) {
    return {
      kind: 'stale_subscription',
      organizationId: org.id,
      subscriptionStatus: subscription.status,
    };
  }

  // Read the complete customer set before any mutation. Concurrent completion
  // paths elect the same newest active/trialing subscription (created, then id).
  // A stale loser must not update entitlements or cancel the winner.
  const list = await stripe.subscriptions.list({ customer: customerId, status: 'all', limit: 100 });
  if (list.has_more) throw new Error('checkout apply: subscription list is incomplete');
  const listedSubscription = list.data.find((candidate) => candidate.id === subscriptionId);
  if (!listedSubscription) {
    throw new Error('checkout apply: current subscription missing from customer list');
  }
  const belongsToCustomer = (candidate: Stripe.Subscription) =>
    (typeof candidate.customer === 'string' ? candidate.customer : candidate.customer.id) ===
    customerId;
  if (
    !isRecoverableSubscriptionStatus(listedSubscription.status) ||
    !belongsToCustomer(listedSubscription) ||
    listedSubscription.metadata.organization_id !== org.id
  ) {
    return {
      kind: 'stale_subscription',
      organizationId: org.id,
      subscriptionStatus: listedSubscription.status,
    };
  }
  const subscriptions = list.data.map((candidate) =>
    candidate.id === subscriptionId ? subscription : candidate,
  );
  const eligible = subscriptions.filter(
    (candidate) => belongsToCustomer(candidate) && candidate.metadata.organization_id === org.id,
  );
  const winner = pickRecoverableSubscription(eligible);
  if (winner?.id !== subscriptionId) {
    return {
      kind: 'stale_subscription',
      organizationId: org.id,
      subscriptionStatus: subscription.status,
    };
  }
  // This is also reached without a Checkout Session. Validate Stripe's actual
  // source before any card/entitlement write or cancellation of an older sub.
  if (!(await hasSubscriptionPaymentSource(subscription))) {
    return { kind: 'payment_method_missing', organizationId: org.id };
  }
  const others = subscriptions.filter(
    (candidate) =>
      candidate.id !== subscriptionId &&
      belongsToCustomer(candidate) &&
      !DEAD_STATUSES.has(candidate.status) &&
      (candidate.metadata.organization_id === org.id ||
        candidate.metadata.superseded_organization_id === org.id) &&
      (candidate.created < subscription.created ||
        (candidate.created === subscription.created && candidate.id < subscription.id)),
  );
  const { error: pmErr } = await sb
    .from('organizations')
    .update({ has_payment_method: true })
    .eq('id', org.id);
  if (pmErr) {
    logger.error('stripe checkout apply: has_payment_method update failed', {
      organizationId: org.id,
      customerId,
      error: pmErr.message,
    });
    throw new Error(`checkout apply: has_payment_method update failed: ${pmErr.message}`);
  }

  await upsertSubscriptionRow(sb, subscription, org.id);
  await syncSubscriptionPlan(sb, subscription, org.id);
  await setOrgBillingStatus(sb, org.id, mapStripeStatusToBilling(subscription.status));

  for (const old of others) {
    await supersede(stripe, sb, old, { organizationId: org.id, newSubscriptionId: subscriptionId });
  }

  return { kind: 'applied', organizationId: org.id };
}

/**
 * Cancel one superseded subscription and drop its local row. The webhook and the
 * return path run this concurrently BY DESIGN, so the loser's update/cancel is
 * rejected by Stripe ("a canceled subscription may not be updated") — that is not
 * an incident. On any failure we re-read the sub: cancelled → done, same as
 * success; still live → log at error and rethrow so the caller retries, because
 * that is a chargeable sub left standing.
 */
async function supersede(
  stripe: Stripe,
  sb: Sb,
  old: Stripe.Subscription,
  ctx: { organizationId: string; newSubscriptionId: string },
): Promise<void> {
  try {
    await stripe.subscriptions.update(old.id, {
      metadata: { organization_id: '', superseded_organization_id: ctx.organizationId },
    });
    await stripe.subscriptions.cancel(old.id);
  } catch (err) {
    const now = await stripe.subscriptions.retrieve(old.id).catch(() => null);
    if (!now || !DEAD_STATUSES.has(now.status)) {
      logger.error('stripe checkout apply: failed to supersede old subscription (still live)', {
        organizationId: ctx.organizationId,
        oldSubscriptionId: old.id,
        newSubscriptionId: ctx.newSubscriptionId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err instanceof Error ? err : new Error('supersede failed');
    }
  }
  await voidOpenInvoices(stripe, old.id, ctx.organizationId);
  const { error: delErr } = await sb
    .from('subscriptions')
    .delete()
    .eq('stripe_subscription_id', old.id);
  // Logged, not thrown: Stripe already holds the truth (the sub IS cancelled), a
  // retry would skip it as dead and never reach this delete, and a stale mirror
  // row is inert because its Stripe events are ignored after ownership is cleared.
  if (delErr) {
    logger.error('stripe checkout apply: failed to drop superseded subscription row', {
      organizationId: ctx.organizationId,
      oldSubscriptionId: old.id,
      error: delErr.message,
    });
  }
}

/**
 * Void whatever is still open on a superseded subscription. Best-effort: a void
 * failure is logged (Sentry-mirrored) but must not undo the supersede — Stripe
 * already stops auto-collection on cancel; this closes the manual-pay hole.
 */
async function voidOpenInvoices(
  stripe: Stripe,
  subscriptionId: string,
  organizationId: string,
): Promise<void> {
  try {
    const open = await stripe.invoices.list({
      subscription: subscriptionId,
      status: 'open',
      limit: 20,
    });
    for (const inv of open.data) {
      await stripe.invoices.voidInvoice(inv.id);
    }
  } catch (err) {
    logger.error('stripe checkout apply: could not void open invoices on superseded sub', {
      organizationId,
      oldSubscriptionId: subscriptionId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
}
