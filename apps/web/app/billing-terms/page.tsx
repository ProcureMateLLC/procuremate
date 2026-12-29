import { autoRenewalDisclosureTerms } from '@/lib/billing/disclosure';
import { BILLING_PLANS, CAMERA_MONTHLY_USD, formatUsd } from '@/lib/billing/pricing';

export const metadata = {
  title: 'Billing & Cancellation Policy — ProcureMate',
  description:
    'How ProcureMate billing works: free trial, pricing, auto-renewal, cancellations, and refunds.',
};

/**
 * Billing, free-trial, auto-renewal, cancellation, and refund policy.
 *
 * This is the plain-language disclosure required by the FTC negative-option rule
 * and state automatic-renewal laws. The auto-renewal terms shown at the point a
 * card is captured (Settings → Billing, /billing/locked, and the billing emails)
 * mirror this page.
 */
export default function BillingTermsPage() {
  return (
    <div className="container max-w-3xl py-12">
      <h1 className="text-h1 font-bold text-navy">Billing &amp; cancellation policy</h1>
      <p className="mt-2 text-body-sm text-navy-60">Last updated: September 13, 2026</p>

      <div className="prose prose-sm mt-8 max-w-none space-y-6 text-sm leading-relaxed">
        <p>
          This page explains how ProcureMate billing works in plain language. Questions? Email{' '}
          <a
            href="mailto:support@procuremateai.com"
            className="text-navy underline decoration-aqua decoration-2"
          >
            support@procuremateai.com
          </a>
          .
        </p>

        <section>
          <h2 className="text-h3 font-bold text-navy">Your free trial</h2>
          <p>
            New organizations get their <strong>first month free</strong>. You do not need to enter
            a credit card to start. We email you a few days before the trial ends. If you add a card
            before then, your subscription continues; if you don&apos;t, access simply pauses and
            your data is kept safe until you return.
          </p>
        </section>

        <section>
          <h2 className="text-h3 font-bold text-navy">Pricing</h2>
          <p>
            Starter costs <strong>{formatUsd(BILLING_PLANS.starter.monthlyUsd)} per month</strong>.
            Pro costs <strong>{formatUsd(BILLING_PLANS.pro.monthlyUsd)} per month</strong> and
            includes one camera. Additional Pro cameras cost{' '}
            <strong>{formatUsd(CAMERA_MONTHLY_USD)} per month each</strong>. Every plan includes
            unlimited buildings, rooms, and users. Installation is included. Buildings are never
            billed separately.
          </p>
        </section>

        {autoRenewalDisclosureTerms({ kind: 'ongoing' }, null).map((term) => (
          <section
            key={term.label}
            id={
              term.label === 'How to cancel'
                ? 'cancellation'
                : term.label === 'It renews automatically'
                  ? 'auto-renewal'
                  : undefined
            }
          >
            <h2 className="text-h3 font-bold text-navy">{term.label}</h2>
            <p>{term.detail}</p>
          </section>
        ))}
        <section>
          <h2 className="text-h3 font-bold text-navy">Plan and camera changes</h2>
          <p>
            Plan changes take effect in the app when confirmed. The new monthly price starts at your
            next renewal, with no immediate charge or proration. You see the monthly total before
            confirming a change in Settings → Billing.
          </p>
        </section>
        <section>
          <h2 className="text-h3 font-bold text-navy">Failed payments</h2>
          <p>
            If a charge fails, we&apos;ll email you and automatically retry over the following days.
            Updating your card in <strong>Settings → Billing</strong> resolves it immediately. If
            payment can&apos;t be collected, access pauses until a working card is on file — your
            data is retained.
          </p>
        </section>
      </div>
    </div>
  );
}
