import { BILLING_PLANS, type BillingPlanId } from './pricing';

/**
 * How many cameras a workspace may allocate (mirrors guard_camera_plan_capacity).
 * During an unexpired 30-day trial, Pro with a card on file (a real checkout,
 * which Stripe keeps 'trialing' until the trial ends) gets its full allowance;
 * anyone else gets one camera, so choosing Pro without a card is not a larger
 * free trial. Outside the trial the plan rule is unchanged: Pro keeps its
 * included camera plus paid ones, whatever the billing status. `trialEndsAt` is
 * set only when the trial alone allows the camera, which is when the Helper must
 * stop at that deadline. There is no card-on-file grace after the trial ends.
 */
export function cameraEntitlement(
  input: {
    plan: BillingPlanId;
    extraCameras: number;
    billingStatus: string | null;
    trialEndsAt: string | null;
    hasPaymentMethod: boolean;
  },
  now = Date.now(),
): { capacity: number; trialEndsAt: string | null } {
  const end = input.trialEndsAt ? Date.parse(input.trialEndsAt) : Number.NaN;
  const trialActive = input.billingStatus === 'trialing' && Number.isFinite(end) && end > now;
  const paid = input.plan === 'pro' && (!trialActive || input.hasPaymentMethod);
  if (paid)
    return { capacity: BILLING_PLANS.pro.includedCameras + input.extraCameras, trialEndsAt: null };
  if (trialActive) return { capacity: 1, trialEndsAt: input.trialEndsAt };
  return { capacity: 0, trialEndsAt: null };
}
