import { billingAction } from '@/lib/billing/billing-action';
import {
  AUTO_RENEWAL_DISCLOSURE_VERSION,
  autoRenewalDisclosureTerms,
} from '@/lib/billing/disclosure';
import { formatBillingDate } from '@/lib/billing/format';
import type { BillingContext } from '@/lib/billing/context-load';
import { isBillingStatus } from '@/lib/billing/status';
import { BILLING_PLANS } from '@/lib/billing/pricing';

export function buildMobileBilling(
  context: BillingContext,
  now = Date.now(),
  includeDetails = false,
) {
  const status = isBillingStatus(context.billingStatus) ? context.billingStatus : 'locked';
  const action = billingAction(status, context.hasPaymentMethod === true);
  const trialActive = status === 'trialing' && new Date(context.trialEndsAt).getTime() > now;
  const planChangeAllowed = status === 'active' || status === 'trialing';
  return {
    status,
    trialEndsAt: formatBillingDate(context.trialEndsAt),
    locationCount: context.currentCount,
    monthlyUsd: context.monthlyUsd,
    hasPaymentMethod: context.hasPaymentMethod === true,
    action:
      includeDetails && status === 'past_due'
        ? { kind: 'portal' as const, label: 'Manage payment method' }
        : action,
    ...(includeDetails
      ? {
          details: {
            plan: context.plan,
            planName: BILLING_PLANS[context.plan].name,
            includedCameras: BILLING_PLANS[context.plan].includedCameras,
            extraCameras: context.extraCameras,
            portalAvailable: context.hasStripeCustomer === true,
            planChangeAllowed,
            planChangeBlockedReason: planChangeAllowed
              ? null
              : status === 'past_due'
                ? 'Resolve the overdue payment before changing plans.'
                : 'Reactivate your subscription before changing plans.',
            disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
          },
        }
      : {}),
    terms: autoRenewalDisclosureTerms(
      action.kind === 'portal'
        ? { kind: 'ongoing' }
        : trialActive
          ? { kind: 'first_charge', date: formatBillingDate(context.trialEndsAt) }
          : { kind: 'immediate' },
      { plan: context.plan, extraCameras: context.extraCameras },
    ),
  };
}
