import { describe, it, expect } from 'vitest';
import { buildTrialSubscriptionCheckoutParams } from '../subscription-checkout';

const common = {
  customerId: 'cus_123',
  organizationId: 'org_abc',
  basePriceId: 'price_base',
  trialDays: 14,
  origin: 'https://www.procuremateai.com',
  consent: { acceptedAt: '2026-08-17T12:00:00.000Z', version: '2026-08-17' },
};

describe('buildTrialSubscriptionCheckoutParams', () => {
  it('creates a subscription-mode session with the promo box + card required (both UI modes)', () => {
    for (const mode of ['embedded', 'hosted'] as const) {
      const p = buildTrialSubscriptionCheckoutParams({ mode, ...common });
      expect(p.mode).toBe('subscription');
      expect(p.customer).toBe('cus_123');
      expect(p.line_items).toEqual([{ price: 'price_base', quantity: 1 }]);
      expect(p.allow_promotion_codes).toBe(true);
      expect(p.payment_method_collection).toBe('always');
      expect(p.subscription_data?.trial_period_days).toBe(14);
    }
  });

  // PM-394: the auto-renewal consent has to survive the checkout, or "they ticked
  // the box" is a claim with no evidence behind it. Stripe holds the record.
  it('records the auto-renewal consent on BOTH the session and the subscription', () => {
    for (const mode of ['embedded', 'hosted'] as const) {
      const p = buildTrialSubscriptionCheckoutParams({ mode, ...common });
      // The subscription is the long-lived object — the consent must outlive the
      // 24h checkout session, so it has to be here.
      expect(p.subscription_data?.metadata).toEqual({
        organization_id: 'org_abc',
        billing_plan: 'starter',
        checkout_base_price_id: 'price_base',
        checkout_camera_price_id: '',
        paid_camera_count: '0',
        auto_renewal_consent_at: '2026-08-17T12:00:00.000Z',
        auto_renewal_consent_version: '2026-08-17',
      });
      // …and on the session, which is what the checkout.session.completed webhook
      // sees, so the record exists even if the subscription is later replaced.
      expect(p.metadata).toEqual({
        organization_id: 'org_abc',
        billing_plan: 'starter',
        checkout_base_price_id: 'price_base',
        checkout_camera_price_id: '',
        paid_camera_count: '0',
        auto_renewal_consent_at: '2026-08-17T12:00:00.000Z',
        auto_renewal_consent_version: '2026-08-17',
      });
    }
  });

  it('aligns the trial to remaining days, and omits the trial when it is over', () => {
    expect(
      buildTrialSubscriptionCheckoutParams({ ...common, mode: 'embedded', trialDays: 1 })
        .subscription_data?.trial_period_days,
    ).toBe(1);
    expect(
      buildTrialSubscriptionCheckoutParams({ ...common, mode: 'embedded', trialDays: 0 })
        .subscription_data?.trial_period_days,
    ).toBeUndefined();
    expect(
      buildTrialSubscriptionCheckoutParams({ ...common, mode: 'embedded', trialDays: null })
        .subscription_data?.trial_period_days,
    ).toBeUndefined();
  });

  // Stripe renamed the ui_mode enum in API version 2026-07-29.dahlia
  // (`embedded` → `embedded_page`). Sending the old value is a hard 400, which is
  // exactly how the live "Add a card" flow broke (PM-423). Our OWN `mode` input
  // keeps the short name — it is our wire contract with the browser, not Stripe's.
  it('embedded → ui_mode embedded_page + return_url; hosted → success_url + cancel_url', () => {
    const e = buildTrialSubscriptionCheckoutParams({ ...common, mode: 'embedded' });
    expect(e.ui_mode).toBe('embedded_page');
    expect(e.return_url).toContain('/billing/success');
    expect(e.success_url).toBeUndefined();

    const hosted = buildTrialSubscriptionCheckoutParams({ ...common, mode: 'hosted' });
    expect(hosted.ui_mode).toBeUndefined();
    expect(hosted.success_url).toContain('/billing/success');
    expect(hosted.cancel_url).toContain('/settings?tab=billing');
  });
});
