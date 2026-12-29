import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadBillingPlan, type BillingPlan } from './plans-load';

/** Billing state and current plan, shared by mobile and web. */
export interface BillingContext extends BillingPlan {
  currentCount: number;
  billingStatus: string;
  trialEndsAt: string;
  hasPaymentMethod: boolean | null;
  subscriptionId: string | null;
  hasStripeCustomer?: boolean;
}

export async function loadBillingContext(
  sb: SupabaseClient<Database>,
  organizationId: string,
): Promise<BillingContext> {
  const [{ data: org, error: orgErr }, { count, error: countErr }, { data: subRow }] =
    await Promise.all([
      sb
        .from('organizations')
        .select('billing_status, trial_ends_at, has_payment_method, stripe_customer_id')
        .eq('id', organizationId)
        .maybeSingle(),
      sb
        .from('locations')
        .select('id', { count: 'exact', head: true })
        .eq('organization_id', organizationId),
      sb
        .from('subscriptions')
        .select('stripe_subscription_id')
        .eq('organization_id', organizationId)
        // Exclude dead subs so a stale canceled row (e.g. a failed supersede) is
        // never chosen as the charge target — that would throw at add-on time.
        .not('status', 'in', '(canceled,incomplete,incomplete_expired)')
        .order('updated_at', { ascending: false })
        .limit(1)
        .maybeSingle(),
    ]);
  if (orgErr) throw new Error(orgErr.message);
  if (countErr) throw new Error(countErr.message);
  if (!org) throw new Error('organization not found');

  return {
    currentCount: count ?? 0,
    ...(await loadBillingPlan(sb, organizationId)),
    billingStatus: org.billing_status,
    trialEndsAt: org.trial_ends_at,
    hasPaymentMethod: org.has_payment_method,
    subscriptionId: subRow?.stripe_subscription_id ?? null,
    hasStripeCustomer: Boolean(org.stripe_customer_id),
  };
}
