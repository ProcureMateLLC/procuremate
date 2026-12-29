import type { SupabaseClient } from '@supabase/supabase-js';
import { getStripe } from './client';
import type { Database } from '@procuremate/shared-types';

/**
 * Ensure an organization has a Stripe customer. Idempotent — safe to call
 * on every signup / every webhook. Returns the customer id.
 */
export async function ensureStripeCustomer(
  supabase: SupabaseClient<Database>,
  organizationId: string,
  ownerEmail: string,
  organizationName: string,
): Promise<string> {
  const { data: org } = await supabase
    .from('organizations')
    .select('stripe_customer_id')
    .eq('id', organizationId)
    .maybeSingle();

  if (org?.stripe_customer_id) return org.stripe_customer_id;

  // Key the create on the org so two concurrent first-touches (double-click, or two
  // admins) resolve to the SAME Stripe customer instead of creating two (which would
  // orphan one and can strand a later checkout that resolves against it).
  const customer = await getStripe().customers.create(
    {
      email: ownerEmail,
      name: organizationName,
      metadata: { organization_id: organizationId },
    },
    { idempotencyKey: `ensure-customer-${organizationId}` },
  );

  // Conditional write: only claim the column if still null, so a concurrent request
  // that already stored an id wins. Re-select to return the id that actually stuck.
  const { data: claimed } = await supabase
    .from('organizations')
    .update({ stripe_customer_id: customer.id })
    .eq('id', organizationId)
    .is('stripe_customer_id', null)
    .select('stripe_customer_id')
    .maybeSingle();
  if (claimed?.stripe_customer_id) return claimed.stripe_customer_id;

  const { data: fresh } = await supabase
    .from('organizations')
    .select('stripe_customer_id')
    .eq('id', organizationId)
    .maybeSingle();
  return fresh?.stripe_customer_id ?? customer.id;
}
