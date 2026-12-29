import { describe, expect, it } from 'vitest';
import { buildMobileBilling } from '../billing';
import { BILLING_PLANS } from '@/lib/billing/pricing';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';

const context = {
  currentCount: 3,
  plan: 'starter' as const,
  extraCameras: 0,
  monthlyUsd: 250,
  billingStatus: 'trialing',
  trialEndsAt: '2026-10-01T00:00:00Z',
  hasPaymentMethod: false,
  subscriptionId: null,
  hasStripeCustomer: true,
};

describe('mobile billing', () => {
  it('keeps three buildings at the flat organization price and active trial disclosure', () => {
    const result = buildMobileBilling(context, Date.parse('2026-09-10'));
    expect(result.monthlyUsd).toBe(BILLING_PLANS.starter.monthlyUsd);
    expect(result.action).toEqual({
      kind: 'checkout',
      label: 'Add payment method',
      secondaryPortal: false,
    });
    expect(result.terms[0]?.detail).toContain('starting October 1, 2026');
  });
  it('does not offer another subscription to an active subscriber', () => {
    const result = buildMobileBilling({
      ...context,
      billingStatus: 'active',
      hasPaymentMethod: true,
    });
    expect(result.action.kind).toBe('portal');
    expect(result.terms[0]?.detail).not.toContain('starting');
  });
  it('states immediate charging after trial expiry and fails unknown statuses closed', () => {
    expect(buildMobileBilling(context, Date.parse('2026-11-01')).terms[0]?.detail).toContain(
      'starting today',
    );
    expect(buildMobileBilling({ ...context, billingStatus: 'unknown' }).status).toBe('locked');
  });

  it('keeps the legacy response shape and overdue action unchanged without opt-in', () => {
    const result = buildMobileBilling({ ...context, billingStatus: 'past_due' });
    expect(Object.keys(result).sort()).toEqual([
      'action',
      'hasPaymentMethod',
      'locationCount',
      'monthlyUsd',
      'status',
      'terms',
      'trialEndsAt',
    ]);
    expect(result.action).toEqual({ kind: 'portal', label: 'Update payment & reactivate' });
  });

  it('uses authoritative plan and camera fields rather than inferring them from price', () => {
    const result = buildMobileBilling(
      { ...context, plan: 'pro', extraCameras: 2 },
      Date.now(),
      true,
    );
    expect(result.details).toEqual({
      plan: 'pro',
      planName: 'Pro',
      includedCameras: BILLING_PLANS.pro.includedCameras,
      extraCameras: 2,
      portalAvailable: true,
      planChangeAllowed: true,
      planChangeBlockedReason: null,
      disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
    });
    expect(result.monthlyUsd).toBe(context.monthlyUsd);
  });

  it('offers overdue payment recovery while retaining the plan-change restriction', () => {
    const result = buildMobileBilling({ ...context, billingStatus: 'past_due' }, Date.now(), true);
    expect(result.status).toBe('past_due');
    expect(result.action).toEqual({ kind: 'portal', label: 'Manage payment method' });
    expect(result.details).toMatchObject({
      planChangeAllowed: false,
      planChangeBlockedReason: 'Resolve the overdue payment before changing plans.',
    });
    expect(result.terms[0]?.detail).not.toContain('starting');
  });

  it('does not claim a portal exists without a Stripe customer', () => {
    expect(
      buildMobileBilling({ ...context, hasStripeCustomer: false }, Date.now(), true).details
        ?.portalAvailable,
    ).toBe(false);
  });
});
