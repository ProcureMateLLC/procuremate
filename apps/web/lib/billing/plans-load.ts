import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { isBillingPlan, monthlyPlanUsd, type BillingPlanId } from './pricing';
export interface BillingPlan {
  plan: BillingPlanId;
  extraCameras: number;
  monthlyUsd: number;
}
/** Read the server-owned entitlement mirror. Errors never grant a paid feature. */
export async function loadBillingPlan(
  sb: SupabaseClient<Database>,
  organizationId: string,
): Promise<BillingPlan> {
  const { data, error } = await sb
    .from('organizations')
    .select('plan, paid_camera_count')
    .eq('id', organizationId)
    .single();
  if (error) throw new Error('Could not load your plan. Please try again.');
  if (!data || !isBillingPlan(data.plan))
    throw new Error('Your plan is being updated. Please try again.');
  return {
    plan: data.plan,
    extraCameras: data.paid_camera_count,
    monthlyUsd: monthlyPlanUsd(data.plan, data.paid_camera_count),
  };
}
