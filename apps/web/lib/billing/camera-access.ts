import 'server-only';

import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { BROWSER_CAMERA_CONNECTION_TYPES } from '@/lib/cameras/connection-type';
import { cameraEntitlement } from './camera-entitlement';

/**
 * Match the database capacity guard: pausing an assigned camera keeps its slot.
 * Retired browser cameras never watch again and hold no slot.
 */
export async function loadCameraPlanAccess(sb: SupabaseClient<Database>, orgId: string) {
  const billing = await loadBillingPlan(sb, orgId);
  const { data: org, error: orgError } = await sb
    .from('organizations')
    .select('billing_status, trial_ends_at, has_payment_method')
    .eq('id', orgId)
    .single();
  if (orgError || !org) throw new Error('Camera allowance is temporarily unavailable');
  const { capacity, trialEndsAt } = cameraEntitlement({
    ...billing,
    billingStatus: org.billing_status,
    trialEndsAt: org.trial_ends_at,
    hasPaymentMethod: org.has_payment_method,
  });
  const { count, error } = await sb
    .from('cameras')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', orgId)
    .not('connection_type', 'in', `(${BROWSER_CAMERA_CONNECTION_TYPES.join(',')})`)
    .or('room_id.not.is.null,status.eq.active');
  if (error || count === null) throw new Error('Camera allowance is temporarily unavailable');
  return {
    allowed: capacity > 0 && count <= capacity,
    capacity,
    trialEndsAt,
    allocated: count,
    message:
      capacity === 0
        ? 'Camera access requires an unexpired 30-day trial or a paid Pro subscription. Review Settings > Billing.'
        : 'Disconnect cameras above your allowance or add cameras in Settings > Billing to resume monitoring.',
  };
}
