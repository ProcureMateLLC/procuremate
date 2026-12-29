import { RESTOCK_READY } from '@/lib/buy/restock-availability';
import { formatArgusTokens } from '@procuremate/shared-types';
import {
  BILLING_PLANS,
  CAMERA_AI_CREDIT_MICROS,
  CAMERA_MONTHLY_USD,
  PLAN_IDS,
  formatUsd,
  includedAiMicros,
} from '@/lib/billing/pricing';

export function Pricing() {
  return (
    <section className="pricing-section" id="pricing">
      <div className="sec-head">
        <span className="sec-eye mono">Pricing</span>
        <h2 className="sec-h">
          One plan for your whole organization.
          <br />
          <span className="serif">Unlimited buildings, rooms, and users.</span>
        </h2>
      </div>
      <div className="price-grid">
        {PLAN_IDS.map((id) => {
          const plan = BILLING_PLANS[id];
          const isPro = id === 'pro';
          return (
            <div className={isPro ? 'price-card reveal dark' : 'price-card reveal'} key={id}>
              <div className="name">
                ProcureMate <span className="serif">{plan.name}</span>
              </div>
              <div className="tag">
                {isPro
                  ? 'Automatic camera monitoring with one camera included.'
                  : 'Inventory, reorder alerts, and manual counts for your whole team.'}
              </div>
              <div className="amount">
                {formatUsd(plan.monthlyUsd)}
                <small>/ mo</small>
              </div>
              <ul>
                <li>Unlimited buildings, rooms, and users</li>
                <li>Inventory tracking, reorder alerts, and invoice scanning</li>
                <li>
                  {formatArgusTokens(includedAiMicros(id))} Argus tokens each month
                  {isPro &&
                    `, including your Pro camera, plus ${formatArgusTokens(CAMERA_AI_CREDIT_MICROS)} for each paid extra camera slot`}
                </li>
                <li>
                  During your trial:{' '}
                  {formatArgusTokens(plan.aiIncludedMicros + CAMERA_AI_CREDIT_MICROS)} Argus tokens,
                  including one camera slot. No card required.
                </li>
                {isPro && <li>Extra camera credit starts when its invoice is paid.</li>}
                <li>Dashboard and mobile access</li>
                <li>Full Marketplace / Restock access, vendor research, and savings tools</li>
                {!RESTOCK_READY && <li>Live purchasing is currently in preview</li>}
                {isPro ? (
                  <>
                    <li>{plan.includedCameras} camera included</li>
                    <li>Purchasing reports</li>
                    <li>Installation included</li>
                    <li>Each additional camera {formatUsd(CAMERA_MONTHLY_USD)}/month</li>
                    <li>Automatic monitoring of your selected inventory area</li>
                  </>
                ) : (
                  <li>Manual counts and shelf-photo scans</li>
                )}
                <li>60-day money-back guarantee; supplied hardware must be returned</li>
              </ul>
              {/* Auth redirects must receive this plan, not reuse a prefetched /signup redirect. */}
              <a href={`/signup?plan=${id}`} className="btn btn-primary">
                Start free trial <span className="arr">→</span>
              </a>
            </div>
          );
        })}
      </div>
    </section>
  );
}
