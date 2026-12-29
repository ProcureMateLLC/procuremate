import { CheckoutWithConsent } from '@/components/billing/checkout-with-consent';
import { CheckoutErrorBoundary } from '@/components/billing/checkout-error-boundary';
import { SignOutLink } from '@/components/billing/locked-actions';
import { PortalButton } from '@/components/billing/portal-button';
import { requireSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { formatUsd, isBillingPlan, monthlyPlanUsd } from '@/lib/billing/pricing';
import { isBillingStatus, type BillingStatus } from '@/lib/billing/status';
import { billingAction } from '@/lib/billing/billing-action';
import { lockedHeadline } from '@/lib/billing/locked-copy';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const SUPPORT = (
  <a href="mailto:support@procuremateai.com" style={{ color: 'white' }}>
    support@procuremateai.com
  </a>
);

/**
 * Post-trial paywall. Embeds Stripe Checkout inline, with a hosted-page fallback
 * (redirect to checkout.stripe.com) when js.stripe.com is blocked in the browser
 * OR the embedded session can't be created — see EmbeddedCheckoutPanel. After
 * successful payment the user is sent to /billing/success, which applies the
 * session server-side and routes on once the workspace is unlocked.
 *
 * Only an owner/manager can pay (the checkout route is admin-only), so a locked-
 * out STAFF member sees who to ask instead of a form that would 403 under them.
 * An admin whose org already has a card on file (a failed renewal, a lapsed
 * card) also gets the portal, to fix the card rather than start over.
 *
 * A server component with an EXPLICIT navy background (not the themeable
 * `bg-background`, which is white in the default theme — that made the white
 * heading text render white-on-white and the page look blank). The heading +
 * plan copy live outside the checkout, and the checkout is wrapped in an error
 * boundary, so the page is never blank even if Stripe fails to load.
 */
export default async function BillingLockedPage({
  searchParams,
}: {
  searchParams?: Promise<{ plan?: string | string[] }>;
}) {
  const session = await requireSession();
  const isAdmin = canAdminister(session.role);

  const supabase = await createClient();
  const billingPlan = await loadBillingPlan(supabase, session.organizationId);
  const { data: org, error: orgErr } = await supabase
    .from('organizations')
    .select('billing_status, has_payment_method, stripe_customer_id')
    .eq('id', session.organizationId)
    .maybeSingle();
  if (orgErr) {
    // Falls back to the generic "trial ended" copy; logged so a DB blip that
    // hides the portal link from a past-due customer is visible.
    logger.warn('billing locked: org read failed', {
      organizationId: session.organizationId,
      error: orgErr.message,
    });
  }
  const status: BillingStatus = isBillingStatus(org?.billing_status)
    ? org.billing_status
    : 'locked';
  const cardOnFile = isAdmin && Boolean(org?.has_payment_method && org.stripe_customer_id);
  const action = billingAction(status, cardOnFile);
  const requestedPlan = (await searchParams)?.plan;
  const selectedPlan =
    isAdmin && action.kind === 'checkout' && isBillingPlan(requestedPlan)
      ? requestedPlan
      : billingPlan.plan;
  const selectedExtraCameras = selectedPlan === billingPlan.plan ? billingPlan.extraCameras : 0;
  const selectedMonthlyUsd = monthlyPlanUsd(selectedPlan, selectedExtraCameras);

  return (
    <main
      style={{
        minHeight: '100vh',
        background: '#00143F',
        color: 'white',
        padding: '56px 24px',
      }}
    >
      <div style={{ maxWidth: 640, margin: '0 auto' }}>
        <h1 style={{ fontSize: 28, marginBottom: 12, fontWeight: 700 }}>
          {lockedHeadline(status)}
        </h1>
        {isAdmin ? (
          <>
            <p
              style={{
                fontSize: 16,
                lineHeight: 1.6,
                color: 'rgba(255,255,255,.8)',
                marginBottom: 8,
              }}
            >
              {action.kind === 'portal'
                ? 'Resolve your payment in Manage billing to restore access.'
                : 'Add a payment method to keep using ProcureMate.'}
            </p>
            <p style={{ fontSize: 14, color: 'rgba(255,255,255,.6)', marginBottom: 24 }}>
              Your plan:{' '}
              <strong style={{ color: 'white' }}>{formatUsd(selectedMonthlyUsd)}/month</strong>,
              with unlimited rooms, buildings and users. Your data is safe. Access resumes when
              Stripe confirms your subscription.
            </p>
            <div
              style={{
                background: 'white',
                borderRadius: 12,
                padding: 16,
                boxShadow: 'var(--pm-lift-overlay)',
                minHeight: 80,
              }}
            >
              <CheckoutErrorBoundary
                fallback={
                  <p style={{ color: '#0f172a', fontSize: 14, lineHeight: 1.6 }}>
                    We couldn’t load the payment form. Please refresh the page, or email{' '}
                    <a href="mailto:support@procuremateai.com" style={{ color: '#00143F' }}>
                      support@procuremateai.com
                    </a>{' '}
                    and we’ll get you sorted.
                  </p>
                }
              >
                {/* The terms used to sit BELOW this card as 11.5px, 45%-opacity text —
                    present, but the opposite of conspicuous, and with nothing to agree
                    to. They now lead the card, inside it, with a real checkbox that
                    gates the payment form (PM-394). `onLight` because this card is a
                    hardcoded white panel, not a themeable surface. */}
                {action.kind === 'portal' ? (
                  <PortalButton label={action.label} />
                ) : (
                  <CheckoutWithConsent
                    initialPlan={selectedPlan}
                    initialExtraCameras={selectedExtraCameras}
                    tone="onLight"
                    timing={{ kind: 'immediate' }}
                  />
                )}
              </CheckoutErrorBoundary>
            </div>
            {cardOnFile && action.kind !== 'portal' && (
              <div style={{ marginTop: 16, fontSize: 13, color: 'rgba(255,255,255,.7)' }}>
                Already have a card with us? A recent charge may have failed.{' '}
                <PortalButton
                  label="Update your card in the billing portal →"
                  style={{
                    background: 'transparent',
                    border: 'none',
                    padding: 0,
                    color: 'white',
                    textDecoration: 'underline',
                    cursor: 'pointer',
                    font: 'inherit',
                  }}
                  errorStyle={{ color: '#ffb4ab', marginTop: 6 }}
                />
              </div>
            )}
          </>
        ) : (
          <p
            style={{
              fontSize: 16,
              lineHeight: 1.6,
              color: 'rgba(255,255,255,.8)',
              marginBottom: 24,
            }}
          >
            An owner or manager of{' '}
            <strong style={{ color: 'white' }}>{session.organizationName}</strong> needs to add a
            payment method to keep using ProcureMate — please ask them to open Settings → Billing.
            Your data is safe and the workspace unlocks the moment they do.
          </p>
        )}
        <p style={{ marginTop: 16, fontSize: 13, color: 'rgba(255,255,255,.6)' }}>
          Questions? Email {SUPPORT} · <SignOutLink />
        </p>
      </div>
    </main>
  );
}
