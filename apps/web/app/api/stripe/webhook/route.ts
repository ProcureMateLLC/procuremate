import type { NextRequest } from 'next/server';
import { getStripe } from '@/lib/stripe/client';
import { applySubscriptionCheckout } from '@/lib/stripe/checkout-completed';
import { syncPaidInvoiceCameraCredit } from '@/lib/stripe/camera-credit-invoice-load';
import {
  mapStripeStatusToBilling,
  syncSubscriptionPlan,
  setOrgBillingStatus,
  upsertSubscriptionRow,
} from '@/lib/stripe/subscription-sync';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { sendBillingEmail } from '@/lib/billing/notify';
import { formatBillingDate } from '@/lib/billing/format';
import { logger } from '@/lib/logger';
import { grantPurchasedCredit } from '@/lib/ai-credit/grant';
import { AI_CREDIT_SESSION_KIND } from '@/lib/ai-credit/packs';
import { readCreditSession } from '@/lib/ai-credit/session';
import {
  billingAccessEndedEmail,
  billingAccessPausedEmail,
  billingCancellationRevertedEmail,
  billingCancellationScheduledEmail,
  billingCardAddedEmail,
  billingPaymentActionRequiredEmail,
  billingPaymentFailedEmail,
  billingTrialEndingEmail,
} from '@/lib/email/templates';
import type Stripe from 'stripe';

export const dynamic = 'force-dynamic';

/**
 * Stripe webhook receiver.
 *
 * Idempotency: every event is recorded in `stripe_events` via a primary-key
 * insert before processing. A duplicate-key error means we've already handled
 * this event, so we return 200 immediately and skip processing.
 *
 * Stripe requires the raw request body for signature verification; do not
 * parse JSON until after `constructEvent` validates.
 */
export async function POST(req: NextRequest): Promise<Response> {
  // Burst guard against webhook amplification. The signature check below is the
  // real defense; this caps unauthenticated POST volume from any single IP.
  const limited = await checkRateLimit(rateLimiters.webhook, getClientIp(req));
  if (limited) return limited;

  const signature = req.headers.get('stripe-signature');
  if (!signature) {
    logger.warn('stripe webhook: request missing stripe-signature header');
    return new Response('missing signature', { status: 400 });
  }

  const webhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!webhookSecret) {
    logger.error('stripe webhook: STRIPE_WEBHOOK_SECRET not configured');
    return new Response('webhook secret not configured', { status: 500 });
  }

  let event: Stripe.Event;
  try {
    const body = await req.text();
    event = getStripe().webhooks.constructEvent(body, signature, webhookSecret);
  } catch (err) {
    // Log it — a WRONG secret makes every delivery fail here, and without this the
    // resulting Stripe↔DB desync is invisible (logger is the only Sentry mirror).
    // This is the failure mode behind the 2026-06-10 prod webhook outage.
    logger.error('stripe webhook signature verification failed', {
      error: err instanceof Error ? err.message : String(err),
    });
    return new Response('invalid signature', { status: 400 });
  }

  const sb = createServiceRoleClient();

  // Idempotency guard — record receipt before processing. On a duplicate we must
  // distinguish "already fully processed" (skip) from "seen but processing never
  // finished" (a prior attempt threw AFTER this insert but BEFORE marking
  // processed_at). The latter MUST be reprocessed — otherwise a Stripe retry hits
  // the duplicate and the event's side-effects are dropped forever. Handlers are
  // upsert/set-based, so reprocessing is safe.
  const { error: idemErr } = await sb
    .from('stripe_events')
    .insert({ id: event.id, type: event.type });
  if (idemErr) {
    const isDuplicate = idemErr.code === '23505' || /duplicate/i.test(idemErr.message ?? '');
    if (!isDuplicate) {
      // Return a generic body (Stripe only needs a non-2xx to retry) and log the
      // real error — never echo a raw DB message back out.
      logger.error('stripe webhook idempotency insert failed', { error: idemErr });
      return new Response('internal error', { status: 500 });
    }
    const { data: existing, error: readErr } = await sb
      .from('stripe_events')
      .select('processed_at')
      .eq('id', event.id)
      .maybeSingle();
    if (readErr) {
      logger.error('stripe webhook idempotency read failed', {
        eventId: event.id,
        error: readErr.message,
      });
      return new Response('internal error', { status: 500 });
    }
    if (existing?.processed_at) {
      // Already fully processed — succeed so Stripe stops retrying.
      return new Response('ok', { status: 200 });
    }
    // Seen but never finished — fall through and reprocess (handlers are idempotent).
    logger.warn('stripe webhook: reprocessing an unfinished event', {
      eventId: event.id,
      type: event.type,
    });
  }

  try {
    switch (event.type) {
      case 'customer.subscription.created':
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        await handleSubscriptionChanged(sb, event.data.object, event.type);
        break;
      case 'customer.subscription.trial_will_end':
        await handleTrialWillEnd(sb, event.data.object);
        break;
      case 'setup_intent.succeeded':
        await handleCardAdded(sb, event.data.object);
        break;
      case 'payment_method.detached':
        // `object.customer` is already null on detach — recover the owner from the
        // event's previous_attributes.
        await handlePaymentMethodDetached(sb, event.data.object, event.data.previous_attributes);
        break;
      case 'invoice.payment_failed':
        await handlePaymentFailed(sb, event.data.object);
        break;
      case 'invoice.payment_action_required':
        await handlePaymentActionRequired(sb, event.data.object);
        break;
      case 'invoice.paid':
        await handleInvoicePaid(sb, event.data.object);
        break;
      case 'charge.dispute.created':
        await handleDisputeCreated(sb, event.data.object);
        break;
      case 'checkout.session.completed':
        await handleCheckoutCompleted(sb, event.data.object);
        break;
      // Delayed-notification methods (ACH, Bacs) complete Checkout as 'unpaid'
      // and settle hours later via this event. Without it, those purchases were
      // charged and never granted, on either grant path.
      case 'checkout.session.async_payment_succeeded':
        await handleCheckoutCompleted(sb, event.data.object);
        break;
      // Other event types are intentionally no-ops; Stripe still gets a 200.
    }

    await sb
      .from('stripe_events')
      .update({ processed_at: new Date().toISOString() })
      .eq('id', event.id);

    return new Response('ok', { status: 200 });
  } catch (err) {
    // Generic body (Stripe only needs a non-2xx to retry); the real error goes
    // to the logger, never back out to the caller.
    logger.error('stripe webhook handler failed', { error: err, type: event.type });
    return new Response('internal error', { status: 500 });
  }
}

type ServiceClient = ReturnType<typeof createServiceRoleClient>;

async function handleSubscriptionChanged(
  sb: ServiceClient,
  sub: Stripe.Subscription,
  eventType: string,
): Promise<void> {
  // A delayed event must not overwrite a newer plan or resurrect a superseded subscription.
  sub = await getStripe().subscriptions.retrieve(sub.id);
  const organizationId = sub.metadata?.organization_id ?? null;
  if (!organizationId) {
    logger.warn('stripe webhook: subscription event missing organization_id metadata', {
      subscriptionId: sub.id,
      eventType,
    });
    return;
  }

  // Read the prior row to detect transitions (pause, cancellation scheduled).
  const { data: prior } = await sb
    .from('subscriptions')
    .select('status, cancel_at_period_end')
    .eq('stripe_subscription_id', sub.id)
    .maybeSingle();

  // 'org_missing': the org was hard-deleted while this event was in flight
  // (nightly QA cleanup). Permanent — stop here so the event is stamped
  // processed instead of 500ing into a three-day retry loop.
  const upserted = await upsertSubscriptionRow(sb, sub, organizationId);
  if (upserted === 'org_missing') return;
  await syncSubscriptionPlan(sb, sub, organizationId);
  await setOrgBillingStatus(sb, organizationId, mapStripeStatusToBilling(sub.status));

  // Lifecycle emails on meaningful transitions.
  if (eventType === 'customer.subscription.deleted') {
    await sendBillingEmail(sb, { organizationId }, (r) =>
      billingAccessEndedEmail({ organizationName: r.organizationName, appUrl: r.appUrl }),
    );
    return;
  }
  if (sub.status === 'paused' && prior?.status !== 'paused') {
    await sendBillingEmail(sb, { organizationId }, (r) =>
      billingAccessPausedEmail({ organizationName: r.organizationName, appUrl: r.appUrl }),
    );
  }
  if (sub.cancel_at_period_end && !prior?.cancel_at_period_end) {
    await sendBillingEmail(sb, { organizationId }, (r) =>
      billingCancellationScheduledEmail({
        organizationName: r.organizationName,
        accessUntilDate: formatBillingDate(sub.items.data[0]?.current_period_end ?? null),
        appUrl: r.appUrl,
      }),
    );
  }
  // Reversal: a scheduled cancellation was called off (true → false). Reassure them.
  if (!sub.cancel_at_period_end && prior?.cancel_at_period_end) {
    await sendBillingEmail(sb, { organizationId }, (r) =>
      billingCancellationRevertedEmail({
        organizationName: r.organizationName,
        appUrl: r.appUrl,
      }),
    );
  }
}

async function handleTrialWillEnd(sb: ServiceClient, sub: Stripe.Subscription): Promise<void> {
  const organizationId = sub.metadata?.organization_id ?? null;
  if (!organizationId) return;
  // Stripe fires trial_will_end regardless of whether a card is attached. Don't
  // send the "add a card" nudge to an org that already added one during the trial.
  // Check both the sub's default PM AND our own has_payment_method flag — a checkout
  // attaches the card at the CUSTOMER level, so sub.default_payment_method can be
  // null while a card is genuinely on file.
  if (sub.default_payment_method) return;
  const { data: org } = await sb
    .from('organizations')
    .select('has_payment_method')
    .eq('id', organizationId)
    .maybeSingle();
  if (org?.has_payment_method) return;
  await sendBillingEmail(sb, { organizationId }, (r) =>
    billingTrialEndingEmail({
      organizationName: r.organizationName,
      trialEndDate: formatBillingDate(sub.trial_end ?? null),
      appUrl: r.appUrl,
    }),
  );
}

async function handleCardAdded(sb: ServiceClient, si: Stripe.SetupIntent): Promise<void> {
  const customerId = typeof si.customer === 'string' ? si.customer : (si.customer?.id ?? null);
  if (!customerId) return;

  const { data: org } = await sb
    .from('organizations')
    .select('id, trial_ends_at')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();
  if (!org?.id) return;

  const { data: subRow } = await sb
    .from('subscriptions')
    .select('stripe_subscription_id, current_period_end')
    .eq('organization_id', org.id)
    .order('updated_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  // Make the newly-saved card the default so the trial-end invoice can charge it.
  // A card was saved — record it so the app shell stops nagging to add one
  // (the trial keeps billing_status = 'trialing', so status alone can't tell).
  await sb.from('organizations').update({ has_payment_method: true }).eq('id', org.id);

  const paymentMethodId =
    typeof si.payment_method === 'string' ? si.payment_method : (si.payment_method?.id ?? null);
  if (paymentMethodId) {
    try {
      await getStripe().customers.update(customerId, {
        invoice_settings: { default_payment_method: paymentMethodId },
      });
      if (subRow?.stripe_subscription_id) {
        const stripe = getStripe();
        const updated = await stripe.subscriptions.update(subRow.stripe_subscription_id, {
          default_payment_method: paymentMethodId,
        });
        // If the trial lapsed with no card, Stripe paused the subscription (→ our
        // 'locked'). A trial-paused sub is NOT resumed by setting a default PM or by
        // clearing pause_collection (it isn't paused via pause_collection): it must be
        // resumed via the resume endpoint, and the resulting invoice paid, before it
        // reactivates. (Adding a card during an active trial leaves status 'trialing'
        // and skips this — Stripe charges automatically at trial end.) Sequence
        // verified against Stripe test mode with a test clock.
        if (updated.status === 'paused') {
          const resumed = await stripe.subscriptions.resume(subRow.stripe_subscription_id, {
            billing_cycle_anchor: 'now',
          });
          const invoiceId =
            typeof resumed.latest_invoice === 'string'
              ? resumed.latest_invoice
              : (resumed.latest_invoice?.id ?? null);
          if (invoiceId) {
            await stripe.invoices.pay(invoiceId, { payment_method: paymentMethodId });
          }
        }
      }
    } catch (err) {
      // Throw (→500) so Stripe retries: a swallowed failure here leaves a customer
      // who DID add a card paused and locked out permanently. Retry is safe — the
      // default-PM set is idempotent and the resume/pay block only runs while the
      // sub is still `paused`, so a re-run after a partial success skips it.
      logger.error('stripe webhook: failed to set default PM / resume after card add', {
        customerId,
        subscriptionId: subRow?.stripe_subscription_id ?? null,
        paymentMethodId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err instanceof Error ? err : new Error('card-add PM/resume failed');
    }
  }

  await sendBillingEmail(sb, { customerId }, (r) =>
    billingCardAddedEmail({
      organizationName: r.organizationName,
      firstChargeDate: formatBillingDate(org.trial_ends_at ?? subRow?.current_period_end ?? null),
      appUrl: r.appUrl,
    }),
  );
}

/**
 * Grant prepaid AI credit for a completed payment-mode Checkout session.
 *
 * This is one of two grant paths; the other is the checkout return URL
 * (app/api/ai-credit/confirm). Both insert against the same UNIQUE
 * stripe_session_id, so whichever lands second is a no-op. The redundancy is
 * deliberate — the production webhook signing secret is currently mismatched,
 * and a webhook-only grant would charge the customer and give them nothing.
 */
async function handleAiCreditCheckout(
  sb: ServiceClient,
  cs: Stripe.Checkout.Session,
): Promise<void> {
  // Shared with the checkout return URL and the reconciliation sweep so the
  // three grant paths cannot disagree about what counts as a paid purchase.
  const verdict = readCreditSession(cs);

  // 'pending' is an unsettled ACH/Bacs payment, not a failure — the later
  // async_payment_succeeded event carries it. Returning quietly avoids a retry
  // storm against a session that is behaving normally.
  if (verdict.kind === 'not_credit' || verdict.kind === 'pending') return;

  if (verdict.kind === 'invalid') {
    logger.error('stripe webhook: ai credit session missing/invalid metadata', {
      sessionId: cs.id,
      reason: verdict.reason,
      orgId: cs.metadata?.organization_id,
      amountMicros: cs.metadata?.amount_micros,
    });
    // Throw so Stripe retries: the customer has paid and must get their credit.
    throw new Error('ai credit checkout session has invalid metadata');
  }

  await grantPurchasedCredit(sb, {
    orgId: verdict.orgId,
    amountMicros: verdict.amountMicros,
    stripeSessionId: cs.id,
  });
}

/**
 * A Checkout session completed. Two kinds ride this event: prepaid AI credit
 * (payment mode) and the subscription-mode "start / add a card" flow. The latter
 * is applied by the shared `applySubscriptionCheckout` — the same code the browser
 * return path runs — so the double-bill supersede and the card flag never depend
 * on which of the two paths lands first.
 */
async function handleCheckoutCompleted(
  sb: ServiceClient,
  cs: Stripe.Checkout.Session,
): Promise<void> {
  // Prepaid AI credit is payment-mode, not subscription-mode, and rides the
  // same event. Handle it before the subscription guard below returns.
  if (cs.metadata?.kind === AI_CREDIT_SESSION_KIND) {
    await handleAiCreditCheckout(sb, cs);
    return;
  }
  if (cs.mode !== 'subscription') return;
  const newSubId =
    typeof cs.subscription === 'string' ? cs.subscription : (cs.subscription?.id ?? null);
  const customerId = typeof cs.customer === 'string' ? cs.customer : (cs.customer?.id ?? null);
  if (!newSubId || !customerId) return;

  // Throws (→500, Stripe retries) on a failed org lookup / DB write / sub list /
  // live-sub supersede / add-on re-apply — a swallowed return would mark the event
  // processed and abandon the double-bill guard.
  const outcome = await applySubscriptionCheckout(sb, {
    customerId,
    subscriptionId: newSubId,
  });
  if (outcome.kind === 'payment_method_missing') {
    // Retry a completed Checkout if Stripe's payment-source state has not
    // settled yet; never acknowledge an unverified workspace unlock.
    throw new Error('Subscription checkout has no verified payment source');
  }
  if (outcome.kind === 'unresolved_customer') {
    // Not transient — no org maps to this customer, so a retry can't help — but
    // money was taken for a workspace we can't find: an incident, not a note.
    logger.error('stripe webhook: checkout.completed for unresolved customer', {
      customerId,
      sessionId: cs.id,
      subscriptionId: newSubId,
    });
  } else if (outcome.kind === 'stale_subscription') {
    // A late redelivery of a checkout whose sub was since superseded — nothing to do.
    logger.warn('stripe webhook: checkout.completed for a superseded subscription — ignored', {
      organizationId: outcome.organizationId,
      subscriptionId: newSubId,
      subscriptionStatus: outcome.subscriptionStatus,
    });
  }
}

/**
 * A payment method was detached (e.g. the customer removed their card in the portal).
 * If no card remains on the customer, clear `has_payment_method` so the trial banner
 * nag reappears — the flag is only ever set true elsewhere, so without this it would
 * be permanently stale after a card removal.
 */
async function handlePaymentMethodDetached(
  sb: ServiceClient,
  pm: Stripe.PaymentMethod,
  previous: Stripe.Event.Data.PreviousAttributes | undefined,
): Promise<void> {
  // `previous_attributes` is loosely typed; the prior owner lives under `customer`.
  const prevCustomer = (previous as unknown as { customer?: string | Stripe.Customer | null })
    ?.customer;
  const customerId =
    (typeof pm.customer === 'string' ? pm.customer : (pm.customer?.id ?? null)) ??
    (typeof prevCustomer === 'string' ? prevCustomer : (prevCustomer?.id ?? null));
  if (!customerId) return;

  // Keep the flag set if the customer still has a default PM or any card on file
  // (e.g. this detach was one half of a card swap). Guard the Stripe reads: a
  // retrieve on a purged/invalid customer throws, and we must NOT let that 500 the
  // webhook into a permanent retry loop — treat it as "can't verify, leave as-is".
  const stripe = getStripe();
  try {
    const customer = await stripe.customers.retrieve(customerId);
    if ('deleted' in customer && customer.deleted) return;
    const defaultPm = (customer as Stripe.Customer).invoice_settings?.default_payment_method;
    if (defaultPm) return;
    const remaining = await stripe.paymentMethods.list({
      customer: customerId,
      type: 'card',
      limit: 1,
    });
    if (remaining.data.length > 0) return;
  } catch (err) {
    logger.warn(
      'stripe webhook: could not verify remaining PMs after detach — leaving flag as-is',
      {
        customerId,
        error: err instanceof Error ? err.message : String(err),
      },
    );
    return;
  }

  const { data: org } = await sb
    .from('organizations')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();
  if (!org?.id) return;

  const { error } = await sb
    .from('organizations')
    .update({ has_payment_method: false })
    .eq('id', org.id);
  if (error) {
    logger.error('stripe webhook: failed to clear has_payment_method after detach', {
      organizationId: org.id,
      customerId,
      error: error.message,
    });
  }
}

async function handlePaymentFailed(sb: ServiceClient, invoice: Stripe.Invoice): Promise<void> {
  const current = await syncInvoiceSubscriptionState(sb, invoice);
  if (current?.billingStatus !== 'past_due') return;
  await sendBillingEmail(sb, { organizationId: current.organizationId }, (r) =>
    billingPaymentFailedEmail({ organizationName: r.organizationName, appUrl: r.appUrl }),
  );
}

/** Invoice delivery order is not subscription state. Verify the current parent,
 * its tenant and its latest invoice before applying the canonical Stripe state. */
async function syncInvoiceSubscriptionState(
  sb: ServiceClient,
  invoice: Stripe.Invoice,
  paidInvoice = false,
) {
  const customerId =
    typeof invoice.customer === 'string' ? invoice.customer : (invoice.customer?.id ?? null);
  const parent = invoice.parent?.subscription_details?.subscription;
  const subscriptionId = typeof parent === 'string' ? parent : parent?.id;
  if (!customerId || !subscriptionId) return null;

  const sub = await getStripe().subscriptions.retrieve(subscriptionId);
  const subCustomer = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
  const latestInvoiceId =
    typeof sub.latest_invoice === 'string' ? sub.latest_invoice : sub.latest_invoice?.id;
  if (
    subCustomer !== customerId ||
    !sub.metadata.organization_id ||
    ['canceled', 'incomplete_expired'].includes(sub.status) ||
    latestInvoiceId !== invoice.id
  )
    return null;

  const { data: org, error } = await sb
    .from('organizations')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();
  if (error) throw new Error('Could not verify invoice organization');
  if (!org?.id || org.id !== sub.metadata.organization_id) return null;
  if ((await upsertSubscriptionRow(sb, sub, org.id)) === 'org_missing') return null;
  await syncSubscriptionPlan(sb, sub, org.id);
  const billingStatus = mapStripeStatusToBilling(sub.status);
  await setOrgBillingStatus(sb, org.id, billingStatus);
  if (paidInvoice) await syncPaidInvoiceCameraCredit(sb, getStripe(), org.id, invoice, sub);
  return { organizationId: org.id, billingStatus };
}

/**
 * An invoice needs extra authentication (SCA/3DS) before it can be charged. Stripe
 * does NOT send payment_failed in this case, so without this the org silently keeps
 * access without paying and gets no nudge. Email a "confirm your payment" prompt; we
 * leave billing_status alone (the sub is still active/whatever until the deadline).
 */
async function handlePaymentActionRequired(
  sb: ServiceClient,
  invoice: Stripe.Invoice,
): Promise<void> {
  const customerId =
    typeof invoice.customer === 'string' ? invoice.customer : (invoice.customer?.id ?? null);
  if (!customerId) return;
  await sendBillingEmail(sb, { customerId }, (r) =>
    billingPaymentActionRequiredEmail({ organizationName: r.organizationName, appUrl: r.appUrl }),
  );
}

/**
 * A chargeback was opened. Funds are clawed back, so the org is effectively unpaid:
 * alert loudly (Sentry-mirrored) with context and move it to past_due (→ locked).
 * Policy is reversible — swap to alert-only if the team prefers not to auto-lock.
 */
async function handleDisputeCreated(sb: ServiceClient, dispute: Stripe.Dispute): Promise<void> {
  const chargeId =
    typeof dispute.charge === 'string' ? dispute.charge : (dispute.charge?.id ?? null);
  let customerId: string | null = null;
  if (chargeId) {
    try {
      const charge = await getStripe().charges.retrieve(chargeId);
      customerId =
        typeof charge.customer === 'string' ? charge.customer : (charge.customer?.id ?? null);
    } catch (err) {
      logger.error('stripe webhook: dispute charge lookup failed', {
        disputeId: dispute.id,
        chargeId,
        error: err instanceof Error ? err.message : String(err),
      });
      throw err instanceof Error ? err : new Error('dispute charge lookup failed');
    }
  }

  logger.error('stripe webhook: chargeback opened (dispute created)', {
    disputeId: dispute.id,
    chargeId,
    amount: dispute.amount,
    currency: dispute.currency,
    customerId,
  });

  if (!customerId) return;
  const { data: org } = await sb
    .from('organizations')
    .select('id')
    .eq('stripe_customer_id', customerId)
    .maybeSingle();
  if (!org?.id) return;
  await setOrgBillingStatus(sb, org.id, 'past_due');
}

async function handleInvoicePaid(sb: ServiceClient, invoice: Stripe.Invoice): Promise<void> {
  // The canonical status writer sends recovery email only on the atomic
  // past_due → active transition. An old paid invoice cannot unlock a new debt.
  await syncInvoiceSubscriptionState(sb, invoice, true);
}
