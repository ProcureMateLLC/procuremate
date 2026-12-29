import type { NextRequest } from 'next/server';
import Stripe from 'stripe';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { getStripe } from '@/lib/stripe/client';
import { applySubscriptionCheckout } from '@/lib/stripe/checkout-completed';
import { pickRecoverableSubscription } from '@/lib/stripe/recover-checkout';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

/**
 * The webhook-independent path for the "start / add a card" checkout.
 *
 * After Checkout, the browser returns to /billing/success with the session id.
 * This verifies that session directly with Stripe and applies it — card flag,
 * new-subscription state (which unlocks a trial-lapsed workspace), and the
 * double-bill supersede of the old subscription — through the SAME function the
 * `checkout.session.completed` webhook runs. It exists because webhook delivery is
 * neither immediate nor guaranteed: a customer who has just paid must not sit on
 * the paywall waiting for it, and must not end up with two live subscriptions if
 * it never arrives (the live endpoint's event list has drifted before). Every step
 * is idempotent, so whichever path lands second is a no-op.
 *
 * Admin-only, like the checkout route that minted the session.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) return fail('You don’t have access to manage billing', 403);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const raw: unknown = await req.json().catch(() => ({}));
    const rawSessionId = (raw as { session_id?: unknown }).session_id;
    // Absent is a DIFFERENT case from malformed. Absent means the return URL lost
    // the id (PM-428) and we fall back to recovering from the customer's own
    // subscriptions below; a present-but-wrong value is a client error.
    const sessionIdMissing = rawSessionId === undefined || rawSessionId === null;
    if (
      !sessionIdMissing &&
      (typeof rawSessionId !== 'string' || !rawSessionId.startsWith('cs_'))
    ) {
      return fail('Invalid checkout session', 422);
    }
    const sessionId = sessionIdMissing ? null : rawSessionId;

    const sb = createServiceRoleClient();
    const { data: org, error: orgErr } = await sb
      .from('organizations')
      .select('stripe_customer_id')
      .eq('id', session.organizationId)
      .maybeSingle();
    if (orgErr) {
      logger.error('billing confirm-checkout: org read failed', {
        organizationId: session.organizationId,
        error: orgErr.message,
      });
      return fail('Could not load your billing account — please try again.', 503);
    }

    if (sessionId === null) {
      return await recoverWithoutSession(sb, {
        organizationId: session.organizationId,
        customerId: org?.stripe_customer_id ?? null,
      });
    }

    let checkout: Stripe.Checkout.Session;
    try {
      checkout = await getStripe().checkout.sessions.retrieve(sessionId);
    } catch (err) {
      // An unknown / other-account `cs_` id is a client fact, not an incident.
      if (err instanceof Stripe.errors.StripeInvalidRequestError) {
        return fail('That checkout session was not found', 404);
      }
      // Transient on Stripe's side; the client keeps polling and the webhook is
      // the other path. (Not `fromError`, whose rate-limit copy is about AI.)
      if (err instanceof Stripe.errors.StripeRateLimitError) {
        return fail('Stripe is busy — please try again in a moment', 503);
      }
      throw err;
    }

    // Tenant guard — everything that decides what to apply comes from Stripe, and
    // the session must be THIS org's: its customer must be the org's Stripe
    // customer, and (when stamped) its metadata must name this org. A foreign
    // session is refused before anything is touched.
    const customerId =
      typeof checkout.customer === 'string' ? checkout.customer : (checkout.customer?.id ?? null);
    const metadataOrgId = checkout.metadata?.organization_id;
    if (
      !customerId ||
      !org?.stripe_customer_id ||
      customerId !== org.stripe_customer_id ||
      (metadataOrgId !== undefined && metadataOrgId !== session.organizationId)
    ) {
      logger.warn('billing confirm-checkout: session does not belong to caller org', {
        callerOrgId: session.organizationId,
        sessionId,
        metadataOrgId,
      });
      return fail('That checkout session belongs to a different organization', 403);
    }
    if (checkout.mode !== 'subscription') {
      return fail('That checkout session is not a subscription checkout', 422);
    }
    // An expired session can never complete — terminal, not "pending", so the
    // client doesn't poll for something that will not happen.
    if (checkout.status === 'expired') {
      return fail('That checkout session has expired — please start again', 410);
    }
    // 202, not 200: "still settling" must be distinguishable from "applied" — the
    // caller keeps polling the lock probe either way, but must not claim success.
    if (checkout.status !== 'complete') {
      return ok({ applied: false, pending: true }, { status: 202 });
    }
    const subscriptionId =
      typeof checkout.subscription === 'string'
        ? checkout.subscription
        : (checkout.subscription?.id ?? null);
    if (!subscriptionId) return fail('Checkout session has no subscription', 422);

    const outcome = await applySubscriptionCheckout(sb, {
      customerId,
      subscriptionId,
    });
    if (outcome.kind === 'payment_method_missing') {
      return ok({ applied: false, pending: true }, { status: 202 });
    }
    if (outcome.kind === 'unresolved_customer') {
      // Can't happen after the guard above (the customer IS this org's), but the
      // outcome type is exhaustive and a 200 here would be a lie.
      return fail('Could not match the checkout to your workspace', 409);
    }
    if (outcome.kind === 'stale_subscription') {
      // A replayed session_id (history / reopened tab) whose subscription has since
      // been superseded. Nothing was changed; the org's current state stands.
      logger.warn('billing confirm-checkout: stale session replay ignored', {
        organizationId: session.organizationId,
        sessionId,
        subscriptionId,
        subscriptionStatus: outcome.subscriptionStatus,
      });
      return fail('That checkout is no longer current', 409);
    }
    return ok({ applied: true });
  } catch (err) {
    return fromError(err);
  }
}

/**
 * PM-428 recovery: apply the customer's live subscription when the return URL
 * carried no `session_id`.
 *
 * Without this, a paid org whose webhook also never landed has NO path back —
 * the success page polls a lock that nothing will ever lift, and the only
 * "action" offered is a reload that changes nothing. Tenant safety is unchanged:
 * we only ever read THIS org's own Stripe customer, and the apply is the same
 * idempotent function both other paths use, so a late webhook is a no-op.
 */
async function recoverWithoutSession(
  sb: ReturnType<typeof createServiceRoleClient>,
  { organizationId, customerId }: { organizationId: string; customerId: string | null },
) {
  if (!customerId) {
    // Nothing was ever bought under this org — not an incident, just nothing to do.
    return fail('No billing account is set up for this workspace yet', 409);
  }

  let subscriptions: Stripe.Subscription[];
  try {
    const list = await getStripe().subscriptions.list({
      customer: customerId,
      status: 'all',
      limit: 100,
    });
    if (list.has_more) return fail('Could not verify all subscriptions — please try again.', 503);
    subscriptions = list.data.filter(
      (subscription) =>
        subscription.metadata.organization_id === organizationId &&
        (typeof subscription.customer === 'string'
          ? subscription.customer
          : subscription.customer.id) === customerId,
    );
  } catch (err) {
    if (err instanceof Stripe.errors.StripeRateLimitError) {
      return fail('Stripe is busy — please try again in a moment', 503);
    }
    throw err;
  }

  const recovered = pickRecoverableSubscription(subscriptions);
  if (!recovered) {
    // The checkout genuinely has not settled (or never happened). 202 keeps the
    // client polling rather than showing a false failure.
    return ok({ applied: false, pending: true }, { status: 202 });
  }

  logger.warn('billing confirm-checkout: recovering without a session id', {
    organizationId,
    subscriptionId: recovered.id,
    subscriptionStatus: recovered.status,
  });

  const outcome = await applySubscriptionCheckout(sb, {
    customerId,
    subscriptionId: recovered.id,
  });
  // The shared apply reads fresh subscription/customer payment-source evidence.
  // Renewal consent is user-writable metadata and never proof of a saved card.
  if (outcome.kind === 'payment_method_missing') {
    return ok({ applied: false, pending: true }, { status: 202 });
  }
  if (outcome.kind === 'unresolved_customer') {
    return fail('Could not match the checkout to your workspace', 409);
  }
  if (outcome.kind === 'stale_subscription') {
    return fail('That checkout is no longer current', 409);
  }
  return ok({ applied: true, recovered: true });
}
