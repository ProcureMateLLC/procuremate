/**
 * Picking which subscription to apply when the browser came back from Checkout
 * WITHOUT a `session_id`.
 *
 * PM-428: a customer paid, landed on /billing/success with no `session_id` on the
 * URL, and the `checkout.session.completed` webhook never arrived either (the
 * live endpoint's event list has drifted before —). With
 * neither path carrying the checkout, nothing ever applied it: the workspace
 * stayed locked while Stripe happily billed. The client polled the lock probe 12
 * times and gave up.
 *
 * So the recovery asks Stripe the only question that still has an answer: does
 * this org's OWN customer have a live subscription we have not applied yet? That
 * is a strictly weaker claim than "this checkout session succeeded", which is why
 * it is a separate, explicitly-named path rather than a silent fallback inside
 * the normal confirm.
 *
 * Pure so the choice is unit-tested without Stripe; the route does the IO.
 */
import type Stripe from 'stripe';

/** Only a settled subscription or a live trial can replace existing billing. */
export function isRecoverableSubscriptionStatus(status: Stripe.Subscription.Status): boolean {
  return status === 'active' || status === 'trialing';
}
/**
 * The newest live subscription on the customer, or null when there is nothing
 * safe to apply. Newest wins because a supersede leaves the older one briefly
 * alive, and `applySubscriptionCheckout` is what cancels the loser.
 */
export function pickRecoverableSubscription(
  subscriptions: readonly Stripe.Subscription[],
): Stripe.Subscription | null {
  const live = subscriptions.filter((sub) => isRecoverableSubscriptionStatus(sub.status));
  if (live.length === 0) return null;
  return live.reduce((newest, sub) =>
    sub.created > newest.created || (sub.created === newest.created && sub.id > newest.id)
      ? sub
      : newest,
  );
}
