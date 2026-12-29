import { BILLING_PLANS, CAMERA_MONTHLY_USD, formatUsd } from '@/lib/billing/pricing';

export default function TermsPage() {
  return (
    <div className="container max-w-3xl py-12">
      <h1 className="text-h1 font-bold text-navy">Terms of service</h1>
      <p className="mt-2 text-body-sm text-navy-60">Last updated: October 22, 2026</p>

      <div className="prose prose-sm mt-8 max-w-none space-y-6 text-sm leading-relaxed">
        <p>
          These terms govern your use of ProcureMate. By creating an account you agree to them. Read
          carefully — and reach out at{' '}
          <a
            href="mailto:support@procuremateai.com"
            className="text-navy underline decoration-aqua decoration-2"
          >
            support@procuremateai.com
          </a>{' '}
          if anything is unclear.
        </p>

        <section>
          <h2 className="text-h3 font-bold text-navy">Eligibility</h2>
          <p>
            ProcureMate is a business product. You must be at least 18 years old and authorized to
            act on behalf of the organization you register. By creating an account you confirm both,
            and that you accept these terms for that organization. The service is not directed to
            children, and we do not knowingly collect information from anyone under 13.
          </p>
        </section>

        <section>
          <h2 className="text-h3 font-bold text-navy">Acceptable use</h2>
          <p>
            You may install ProcureMate cameras only in storage and supply areas you operate or have
            permission to monitor. You may not use the service to surveil customers, residents,
            patients, or employees beyond inventory tracking.
          </p>
        </section>

        <section>
          <h2 className="text-h3 font-bold text-navy">Pharmacies and clinics</h2>
          <p>
            You are responsible for HIPAA compliance and any local regulations. Cameras must not
            capture PHI. We provide the technical safeguards; you provide the operational ones.
          </p>
        </section>

        <section>
          <h2 className="text-h3 font-bold text-navy">Employee notice</h2>
          <p>
            Many jurisdictions require posting visible notice that an area is monitored. When you
            set up a camera, ProcureMate gives you a monitoring notice for your type of business to
            print. You agree to post it in each monitored area.
          </p>
        </section>

        <section>
          <h2 className="text-h3 font-bold text-navy">Service availability</h2>
          <p>
            We aim for high uptime but make no SLA guarantee at this stage. The camera worker
            auto-reconnects on stream drops, but transient outages may occur.
          </p>
        </section>

        <section>
          <h2 className="text-h3 font-bold text-navy">Liability</h2>
          <p>
            ProcureMate is provided &quot;as is&quot;. AI-detected counts may have errors — always
            verify with the review queue before relying on them for compliance, legal, or financial
            reporting.
          </p>
        </section>

        <section>
          <h2 className="text-h3 font-bold text-navy">Billing &amp; cancellation</h2>
          <p>
            Your first month is free with no credit card required. After the trial, Starter is{' '}
            {formatUsd(BILLING_PLANS.starter.monthlyUsd)}/month and Pro is{' '}
            {formatUsd(BILLING_PLANS.pro.monthlyUsd)}/month. Both plans include unlimited buildings,
            rooms, and users. Pro includes one camera; each additional camera is{' '}
            {formatUsd(CAMERA_MONTHLY_USD)}/month. Installation is included. Your selected plan
            renews automatically each month until you cancel. You can cancel anytime from Settings →
            Billing. A 60-day money-back guarantee applies; any hardware supplied by ProcureMate
            must be returned. Full details — auto-renewal, refunds, and failed payments — are in our{' '}
            <a href="/billing-terms" className="text-navy underline decoration-aqua decoration-2">
              Billing &amp; Cancellation Policy
            </a>
            .
          </p>
        </section>

        <section>
          <h2 className="text-h3 font-bold text-navy">Termination</h2>
          <p>
            You can cancel any time. We may suspend accounts that violate these terms or our
            acceptable-use policy. On termination we close your workspace and revoke access; email
            us to have your organization&apos;s data removed.
          </p>
        </section>
      </div>
    </div>
  );
}
