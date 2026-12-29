'use client';

import { RESTOCK_READY } from '@/lib/buy/restock-availability';
import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import {
  BILLING_PLANS,
  CAMERA_MONTHLY_USD,
  PLAN_IDS,
  monthlyPlanUsd,
  formatUsd,
  type BillingPlanId,
} from '@/lib/billing/pricing';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';
import dynamic from 'next/dynamic';
import { autoRenewalDisclosureTerms, type DisclosureTiming } from '@/lib/billing/disclosure';

/**
 * The card-entry step, gated on an explicit agreement to the auto-renewal terms.
 *
 * The FTC negative-option rule and state automatic-renewal laws (e.g. California
 * ARL) require the recurring-charge terms to be clear and conspicuous *at the
 * point the card is captured* — not buried in the Terms of Service, and not as
 * fine print underneath the form. They also require affirmative consent, which
 * means an unchecked box the customer actively ticks; a pre-checked box is
 * explicitly not consent.
 *
 * So the payment form is not merely *labelled* — it is not mounted at all until
 * the box is ticked. That ordering is the point: consent precedes card entry,
 * and the terms stay on screen while the card is typed. It also stops the
 * blocked-Stripe.js fallback inside EmbeddedCheckoutPanel from auto-forwarding
 * someone to hosted checkout before they have agreed to anything.
 *
 * Server-side, /api/stripe/checkout rejects any session without
 * `acceptedDisclosure: true` — this component is the humane half of that gate,
 * not the whole of it.
 */

// Lazy so Stripe.js stays out of the initial bundle — and, because the panel only
// mounts after consent, it is never fetched for someone who doesn't get that far.
const LazyEmbeddedCheckoutPanel = dynamic(
  () => import('@/components/billing/embedded-checkout-panel').then((m) => m.EmbeddedCheckoutPanel),
  { ssr: false, loading: () => <p style={{ fontSize: 13 }}>Loading secure payment form…</p> },
);

/**
 * Two surfaces host this: the Settings modal, which is themeable, and
 * /billing/locked, whose card is deliberately a hardcoded white panel on navy
 * (see that page — `bg-background` rendered white-on-white there). `surface`
 * follows the theme; `onLight` is fixed for that always-white card. One set of
 * copy, two palettes — never two components.
 */
type Tone = 'surface' | 'onLight';

const TONES: Record<
  Tone,
  { box: string; border: string; ink: string; inkSoft: string; accent: string }
> = {
  surface: {
    box: 'var(--pm-aqua-tint, #f1f8f8)',
    border: 'var(--pm-line)',
    ink: 'var(--pm-ink)',
    inkSoft: 'var(--pm-ink-2)',
    accent: 'var(--pm-aqua-deep)',
  },
  onLight: {
    box: '#f1f8f8',
    border: '#d7e3e3',
    ink: '#0f172a',
    inkSoft: '#475569',
    accent: '#0b7d83',
  },
};

export function CheckoutWithConsent({
  tone = 'surface',
  timing,
  initialPlan = 'starter',
  initialExtraCameras = 0,
  changeExisting = false,
}: {
  tone?: Tone;
  initialPlan?: BillingPlanId;
  initialExtraCameras?: number;
  changeExisting?: boolean;
  /**
   * When money actually moves. REQUIRED and not defaulted: this is the sentence
   * the checkbox below collects consent to, so a caller that has not decided
   * must not be able to fall through to a plausible-sounding guess. It was two
   * optional props, and the omission shipped — /billing/locked, whose entire
   * premise is that the trial has ended, promised a first charge "when your
   * free trial ends".
   */
  timing: DisclosureTiming;
}) {
  const [accepted, setAccepted] = useState(false);
  const [plan, setPlan] = useState(initialPlan);
  const [extraCameras, setExtraCameras] = useState(initialExtraCameras);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const router = useRouter();
  const headingId = useId();
  async function savePlan() {
    if (!accepted || busy) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/billing/plan', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          plan,
          extraCameras,
          acceptedDisclosure: true,
          disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
        }),
      });
      const result = (await response.json().catch(() => null)) as
        { ok: true } | { ok: false; error: { message: string } } | null;
      if (!response.ok || !result?.ok)
        throw new Error(
          result && !result.ok
            ? result.error.message
            : 'Could not change your plan. Please try again.',
        );
      setMessage('Plan updated. Your new monthly price starts at your next renewal.');
      setAccepted(false);
      router.refresh();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Could not change your plan.');
    } finally {
      setBusy(false);
    }
  }
  const t = TONES[tone];
  const terms = autoRenewalDisclosureTerms(timing, { plan, extraCameras });

  return (
    <div style={{ display: 'grid', gap: 16, color: t.ink }}>
      <label>
        Plan
        <select
          className="pm-input"
          aria-label="Plan"
          value={plan}
          disabled={busy}
          onChange={(e) => {
            setPlan(e.target.value as BillingPlanId);
            setExtraCameras(0);
            setAccepted(false);
            setMessage('');
          }}
        >
          {PLAN_IDS.map((id) => (
            <option key={id} value={id}>
              {BILLING_PLANS[id].name} — {formatUsd(BILLING_PLANS[id].monthlyUsd)}/month
              {id === 'pro' ? ', one camera included' : ''}
            </option>
          ))}
        </select>
      </label>
      {plan === 'pro' && (
        <label>
          Additional cameras — {formatUsd(CAMERA_MONTHLY_USD)}/month each
          <input
            className="pm-input"
            aria-label="Additional cameras"
            type="number"
            min={0}
            max={999}
            step={1}
            value={extraCameras}
            disabled={busy}
            onChange={(e) => {
              const n = Number(e.target.value);
              if (Number.isSafeInteger(n) && n >= 0 && n <= 999) {
                setExtraCameras(n);
                setAccepted(false);
                setMessage('');
              }
            }}
          />
        </label>
      )}
      <p>
        <strong>{formatUsd(monthlyPlanUsd(plan, extraCameras))}/month</strong>. Unlimited rooms,
        buildings and users. Installation included.
      </p>
      <p>Full Marketplace / Restock access, vendor research, and savings tools are included.</p>
      {!RESTOCK_READY && <p>Live purchasing is currently in preview.</p>}
      {changeExisting && (
        <p>
          Your plan changes now. The new monthly price starts at your next renewal, with no
          immediate charge or proration.
        </p>
      )}
      <section
        aria-labelledby={headingId}
        style={{
          background: t.box,
          border: `1px solid ${t.border}`,
          borderLeft: `4px solid ${t.accent}`,
          borderRadius: 10,
          padding: '14px 16px',
          color: t.ink,
        }}
      >
        <h3
          id={headingId}
          style={{ margin: 0, fontSize: 15, fontWeight: 800, letterSpacing: '-0.01em' }}
        >
          {changeExisting ? 'Before you change your plan' : 'Before you add a card'}
        </h3>
        <dl style={{ margin: '10px 0 0', display: 'grid', gap: 8 }}>
          {terms.map((term) => (
            <div key={term.label}>
              <dt style={{ fontSize: 13.5, fontWeight: 700 }}>{term.label}</dt>
              <dd style={{ margin: 0, fontSize: 13.5, lineHeight: 1.5, color: t.inkSoft }}>
                {term.detail}
              </dd>
            </div>
          ))}
        </dl>

        <label
          style={{
            marginTop: 14,
            display: 'flex',
            alignItems: 'flex-start',
            gap: 10,
            fontSize: 13.5,
            lineHeight: 1.5,
            fontWeight: 600,
            cursor: 'pointer',
          }}
        >
          <input
            type="checkbox"
            disabled={busy}
            checked={accepted}
            onChange={(e) => setAccepted(e.target.checked)}
            style={{
              marginTop: 2,
              width: 17,
              height: 17,
              flexShrink: 0,
              accentColor: t.accent,
              cursor: 'pointer',
            }}
          />
          <span>
            I understand this subscription renews automatically each month until I cancel, and I
            authorize these charges.
          </span>
        </label>
      </section>

      {message && <p role="status">{message}</p>}
      {accepted && changeExisting ? (
        <button
          type="button"
          className="pm-btn is-primary"
          disabled={busy}
          onClick={() => void savePlan()}
        >
          {busy ? 'Updating…' : 'Confirm plan change'}
        </button>
      ) : accepted ? (
        // `consentAccepted` is typed as the literal `true`, so a caller cannot
        // mount the payment form without having collected consent first.
        <LazyEmbeddedCheckoutPanel
          key={`${plan}-${extraCameras}`}
          consentAccepted
          plan={plan}
          extraCameras={extraCameras}
        />
      ) : (
        <p style={{ margin: 0, fontSize: 13, color: t.inkSoft }} role="status">
          {changeExisting
            ? 'Tick the box above to confirm your plan change.'
            : 'Tick the box above to continue to payment.'}
        </p>
      )}
    </div>
  );
}
