import type { NextRequest } from 'next/server';
import Stripe from 'stripe';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { logger } from '@/lib/logger';
import { canAdminister } from '@/lib/auth/permissions';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getStripe } from '@/lib/stripe/client';
import { PLAN_IDS } from '@/lib/billing/pricing';
import { validatePlanPrices } from '@/lib/stripe/plan-subscription';
import { ensureStripeCustomer } from '@/lib/stripe/customer';
import {
  buildTrialSubscriptionCheckoutParams,
  CHECKOUT_UI_MODES,
} from '@/lib/stripe/subscription-checkout';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { getCanonicalOrigin } from '@/lib/url/origin';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

const DAY_MS = 86_400_000;

// `embedded` (default) mounts inline via <EmbeddedCheckout>; `hosted` returns a
// redirect URL to checkout.stripe.com.
//
// `acceptedDisclosure` is `literal(true)`, not `boolean` — the auto-renewal
// disclosure must be actively agreed to before a card can be captured (PM-394),
// so `false` and "absent" are both rejected by the schema rather than by a
// hand-written guard someone can forget to keep. This is the server-side half of
// the checkbox: a client that skips the UI still cannot open a checkout.
const bodySchema = z.object({
  mode: z.enum(CHECKOUT_UI_MODES).default('embedded'),
  acceptedDisclosure: z.literal(true),
  disclosureVersion: z.literal(AUTO_RENEWAL_DISCLOSURE_VERSION),
  plan: z.enum(PLAN_IDS),
  extraCameras: z.number().int().min(0).max(999).default(0),
});

/**
 * Creates a SUBSCRIPTION-mode Stripe Checkout session for the "start / add a card"
 * flow. Subscription mode (not setup) lets Stripe render its promotion-code box —
 * `allow_promotion_codes` only works in subscription/payment mode — while also
 * collecting the card. The session creates a NEW subscription with the trial
 * aligned to the org's remaining trial, so nothing is charged today. The
 * `checkout.session.completed` webhook then cancels the org's old subscription so
 * exactly one remains (cancelling is the double-bill guard — see the webhook).
 *
 * `embedded` returns a `client_secret`; `hosted` returns a redirect `url`.
 * Admin-only (owner or manager).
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

    try {
      const raw: unknown = await req.json().catch(() => ({}));
      const parsed = bodySchema.safeParse(raw);
      if (!parsed.success) {
        // Actionable, because the likeliest cause is a page open from before this
        // shipped: its bundle posts no `acceptedDisclosure` and a bare "invalid
        // request" would read as a broken payment form on the revenue path.
        return fail(
          'Please refresh the page and confirm you agree to the auto-renewal terms before adding a card.',
          422,
        );
      }
      const { mode, plan, extraCameras } = parsed.data;
      if (plan === 'starter' && extraCameras > 0) return fail('Choose Pro to add cameras.', 422);
      const stripe = getStripe();
      const prices = await validatePlanPrices(stripe, { plan, extraCameras });
      // The customer's clock is not evidence. Stamp acceptance with ours, at the
      // moment we act on it, alongside the version of the copy they were shown.
      const consent = {
        acceptedAt: new Date().toISOString(),
        version: AUTO_RENEWAL_DISCLOSURE_VERSION,
      };

      const sb = createServiceRoleClient();
      const customerId = await ensureStripeCustomer(
        sb,
        session.organizationId,
        session.email,
        session.organizationName,
      );

      const currentSubs = await stripe.subscriptions.list({
        customer: customerId,
        status: 'all',
        limit: 100,
      });
      if (
        currentSubs.has_more ||
        currentSubs.data.some((sub) =>
          ['active', 'past_due', 'unpaid', 'incomplete'].includes(sub.status),
        )
      )
        return fail('Manage your existing plan in Settings → Billing.', 409, 'subscription_exists');

      // Align the new subscription's trial to whatever remains of the org's trial so
      // the user isn't charged today. A READ FAILURE must NOT be treated as "trial
      // over" — that would silently charge a mid-trial customer — so fail instead.
      const { data: org, error: orgErr } = await sb
        .from('organizations')
        .select('trial_ends_at')
        .eq('id', session.organizationId)
        .maybeSingle();
      if (orgErr || !org || (org.trial_ends_at && !Number.isFinite(Date.parse(org.trial_ends_at))))
        return fail('Could not load your trial status — please try again.', 503);
      const trialEndsMs = org?.trial_ends_at ? new Date(org.trial_ends_at).getTime() : 0;
      const trialDays =
        trialEndsMs > Date.now() ? Math.ceil((trialEndsMs - Date.now()) / DAY_MS) : null;

      // Reuse the one open checkout for this exact selection. Expire older links
      // before issuing another, including the embedded → hosted fallback.
      const sessions = await stripe.checkout.sessions.list({ customer: customerId, limit: 100 });
      if (sessions.has_more)
        return fail('Please contact support to finish setting up billing.', 409);
      const open = sessions.data.filter(
        (item) => item.mode === 'subscription' && item.status === 'open',
      );
      const matching = open.find(
        (item) =>
          item.metadata?.organization_id === session.organizationId &&
          item.metadata.billing_plan === plan &&
          item.metadata.paid_camera_count === String(extraCameras) &&
          item.metadata.auto_renewal_consent_version === AUTO_RENEWAL_DISCLOSURE_VERSION &&
          item.metadata.checkout_base_price_id === prices[plan] &&
          item.metadata.checkout_camera_price_id === prices.camera &&
          item.ui_mode === (mode === 'hosted' ? 'hosted_page' : 'embedded_page'),
      );
      for (const prior of open) {
        if (prior.id !== matching?.id) await stripe.checkout.sessions.expire(prior.id);
      }
      // A checkout completing while we expired it must never be followed by a
      // second payable session. Stripe rejects expiration of a completed session.
      // A shared predecessor key also collapses concurrent creation requests;
      // retries discover and reuse the session instead of changing its consent stamp.
      const checkout =
        matching ??
        (await stripe.checkout.sessions.create(
          buildTrialSubscriptionCheckoutParams({
            mode,
            customerId,
            organizationId: session.organizationId,
            basePriceId: prices[plan],
            cameraPriceId: prices.camera,
            plan,
            extraCameras,
            trialDays,
            origin: getCanonicalOrigin(req),
            consent,
          }),
          {
            idempotencyKey: `plan-checkout-${session.organizationId}-${sessions.data[0]?.id ?? 'initial'}`,
          },
        ));

      if (mode === 'hosted') {
        if (!checkout.url) return fail('Stripe did not return a checkout URL', 502);
        return ok({ url: checkout.url });
      }
      if (!checkout.client_secret) {
        return fail('Stripe did not return a client secret', 502);
      }
      return ok({ clientSecret: checkout.client_secret });
    } catch (err) {
      // PM-424: every Stripe refusal used to fall through to `fromError`'s generic
      // 500 ("Something went wrong on our end"), which the embedded panel rethrows
      // as an opaque `IntegrationError: fetchClientSecret failed`. That hid a real
      // outage (PM-423's retired `ui_mode`) behind a message nobody could act on.
      // Never echo err.message — the Stripe SDK leaks key fingerprints in auth
      // errors (see the note in lib/api/respond.ts) — so map by error class instead.
      if (err instanceof Stripe.errors.StripeInvalidRequestError) {
        logger.error('billing checkout: Stripe rejected the session params', {
          organizationId: session.organizationId,
          stripeCode: err.code ?? null,
          stripeParam: err.param ?? null,
        });
        return fail(
          'Our billing configuration is being updated — please try again shortly or contact support.',
          502,
          'stripe_config',
        );
      }
      if (err instanceof Stripe.errors.StripeRateLimitError) {
        return fail('Stripe is busy — please try again in a moment', 503);
      }
      if (err instanceof Stripe.errors.StripeConnectionError) {
        return fail('Could not reach Stripe — please try again in a moment', 503);
      }
      return fromError(err);
    }
  } catch (error) {
    return fromError(error);
  }
}
