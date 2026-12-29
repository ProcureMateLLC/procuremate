/** PM-393: buildings, rooms and seats never affect the organization price. */
export const PLAN_IDS = ['starter', 'pro'] as const;
export type BillingPlanId = (typeof PLAN_IDS)[number];
export const BILLING_PLANS = {
  starter: { name: 'Starter', monthlyUsd: 250, includedCameras: 0, aiIncludedMicros: 10_000_000 },
  pro: { name: 'Pro', monthlyUsd: 500, includedCameras: 1, aiIncludedMicros: 30_000_000 },
} as const;
export const CAMERA_MONTHLY_USD = 100;
/** Monthly AI credit per camera slot: Pro includes one; extras require a paid invoice. */
export const CAMERA_AI_CREDIT_MICROS = 60_000_000;
export function isBillingPlan(value: unknown): value is BillingPlanId {
  return value === 'starter' || value === 'pro';
}
function validateExtraCameras(plan: BillingPlanId, extraCameras: number): void {
  if (
    !Number.isSafeInteger(extraCameras) ||
    extraCameras < 0 ||
    (plan === 'starter' && extraCameras !== 0)
  ) {
    throw new Error(
      'Choose Pro to add cameras. Camera quantity must be a nonnegative whole number.',
    );
  }
}
export function monthlyPlanUsd(plan: BillingPlanId, extraCameras = 0): number {
  validateExtraCameras(plan, extraCameras);
  return BILLING_PLANS[plan].monthlyUsd + extraCameras * CAMERA_MONTHLY_USD;
}
/** Plan level plus quoted extra-camera credit, not a grant for selected extras.
 * Runtime balances use ai_credit_state's plan floor and paid-invoice/trial evidence. */
export function includedAiMicros(plan: BillingPlanId, extraCameras = 0): number {
  validateExtraCameras(plan, extraCameras);
  const included =
    BILLING_PLANS[plan].aiIncludedMicros +
    (plan === 'pro'
      ? (BILLING_PLANS.pro.includedCameras + extraCameras) * CAMERA_AI_CREDIT_MICROS
      : 0);
  if (!Number.isSafeInteger(included)) {
    throw new Error('Included AI credit must fit a safe integer of micro-dollars.');
  }
  return included;
}
export function formatUsd(amount: number): string {
  return `$${Math.round(amount).toLocaleString('en-US')}`;
}
