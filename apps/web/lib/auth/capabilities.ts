import type { SupabaseClient } from '@supabase/supabase-js';
import { getGrantedCapabilities } from '@/lib/chat/capabilities';

/**
 * Foundation Spec v2 §3.4 — the second enforcement layer for API routes whose
 * write spans multiple tables or external services. RLS enforces tenancy; this
 * enforces capability against the SAME role_capabilities matrix the gated RPCs
 * use, so the two authorization layers agree instead of drifting (the old code
 * mixed ad-hoc `session.role` string checks with the RPC capability gate).
 *
 * MVP seed grants every capability to every role, so this is permissive today;
 * Q1 resolves by flipping rows in role_capabilities, with no route changes.
 */
export async function hasCapability(
  sb: Pick<SupabaseClient, 'from'>,
  userId: string,
  capability: string,
): Promise<boolean> {
  const caps = await getGrantedCapabilities(sb, userId);
  return caps.includes(capability);
}
