import type { BillingPlanId } from '@/lib/billing/pricing';
import type Stripe from 'stripe';

/**
 * How the "start / add a card" Checkout session is presented:
 *  - `embedded`: mounts inline via <EmbeddedCheckout> (needs js.stripe.com).
 *  - `hosted`: a full redirect to checkout.stripe.com (robust when js.stripe.com
 *    is blocked; also where the auto-forward fallback sends people).
 *
 * These are OUR names, on the wire between the browser and /api/stripe/checkout —
 * deliberately NOT Stripe's `ui_mode` values, which were renamed under us in API
 * version 2026-07-29.dahlia (`embedded` → `embedded_page`). Keeping them insulates
 * our request format from Stripe's renames: the translation happens in one place,
 * below, instead of in every caller.
 *
 * (This does NOT make a pre-PM-394 bundle compatible — the checkout route now
 * also requires `acceptedDisclosure`, and rejects a body without it with a
 * "refresh the page" 422. The body shape is versioned by that schema.)
 */
export const CHECKOUT_UI_MODES = ['embedded', 'hosted'] as const;
export type CheckoutUiMode = (typeof CHECKOUT_UI_MODES)[number];

const SUCCESS_PATH = '/billing/success?session_id={CHECKOUT_SESSION_ID}';
const CANCEL_PATH = '/settings?tab=billing';

/**
 * Builds a SUBSCRIPTION-mode Checkout session for the "start / add a card" flow.
 *
 * Subscription mode (not setup) is deliberate: it collects the card AND renders
 * Stripe's promotion-code box — `allow_promotion_codes` only works in
 * subscription/payment mode, never setup mode. The session creates a NEW
 * subscription with the trial aligned to the org's remaining trial (rounded up to
 * the next whole day), so nothing is charged today. Applying the completed session
 * (`applySubscriptionCheckout`, from the `checkout.session.completed` webhook OR
 * the browser's return via `/api/billing/confirm-checkout`) then CANCELS the org's
 * old subscription so exactly one remains.
 *
 * Double-bill safety comes from that cancel, NOT from the old sub being "cardless":
 * this checkout attaches a default payment method at the CUSTOMER level, and Stripe
 * checks the customer's default PM at trial end — so a *surviving* old sub would
 * charge, not pause. Cancelling it is the guarantee; see checkout-completed.ts.
 */
export function buildTrialSubscriptionCheckoutParams(args: {
  mode: CheckoutUiMode;
  customerId: string;
  organizationId: string;
  basePriceId: string;
  plan?: BillingPlanId;
  extraCameras?: number;
  cameraPriceId?: string;
  /** Remaining whole trial days; null/<=0 → no trial (charge now, trial is over). */
  trialDays: number | null;
  origin: string;
  /**
   * The customer's active acceptance of the auto-renewal disclosure, captured at
   * the card-entry step (PM-394). Required — a session can only be built for a
   * customer who has agreed, so "we forgot to ask" is unrepresentable rather than
   * merely discouraged. `acceptedAt` is the SERVER's clock, never the browser's.
   */
  consent: { acceptedAt: string; version: string };
}): Stripe.Checkout.SessionCreateParams {
  const { mode, customerId, organizationId, basePriceId, trialDays, origin, consent } = args;

  // Written to the session AND the subscription. The session is what the
  // checkout.session.completed webhook and the return path
  // (/api/billing/confirm-checkout, which refuses a session naming another org)
  // read; the subscription is what still exists a year later when someone asks
  // what this customer agreed to.
  const metadata = {
    organization_id: organizationId,
    billing_plan: args.plan ?? 'starter',
    checkout_base_price_id: basePriceId,
    checkout_camera_price_id: args.cameraPriceId ?? '',
    paid_camera_count: String(args.extraCameras ?? 0),
    auto_renewal_consent_at: consent.acceptedAt,
    auto_renewal_consent_version: consent.version,
  };

  if ((args.extraCameras ?? 0) > 0 && (!args.cameraPriceId || args.plan !== 'pro'))
    throw new Error('Additional cameras require Pro and a configured camera price');
  const base: Stripe.Checkout.SessionCreateParams = {
    mode: 'subscription',
    customer: customerId,
    line_items: [
      { price: basePriceId, quantity: 1 },
      ...((args.extraCameras ?? 0) > 0
        ? [{ price: args.cameraPriceId!, quantity: args.extraCameras! }]
        : []),
    ],
    // The whole point of subscription mode here: render Stripe's promo-code box.
    allow_promotion_codes: true,
    // Require a card even during the trial (nothing is charged until it ends).
    payment_method_collection: 'always',
    metadata,
    subscription_data: {
      metadata,
      // Mirror the signup sub: if the trial lapses without a card, pause (→ our
      // 'locked') rather than charge. A card is collected here, so belt-and-braces.
      trial_settings: { end_behavior: { missing_payment_method: 'pause' } },
      ...(trialDays && trialDays > 0 ? { trial_period_days: trialDays } : {}),
    },
  };

  if (mode === 'hosted') {
    return {
      ...base,
      success_url: `${origin}${SUCCESS_PATH}`,
      cancel_url: `${origin}${CANCEL_PATH}`,
    };
  }
  return {
    ...base,
    // `embedded_page`, not `embedded`: renamed in API version 2026-07-29.dahlia,
    // which the SDK bump rolled us onto. The old value is now a hard 400 — see
    // the pinned apiVersion in lib/stripe/client.ts, which is what keeps this
    // literal and the version it belongs to moving together. The SDK type also
    // admits any string, so tests/stripe-contract sends these params to Stripe.
    ui_mode: 'embedded_page',
    return_url: `${origin}${SUCCESS_PATH}`,
  };
}
