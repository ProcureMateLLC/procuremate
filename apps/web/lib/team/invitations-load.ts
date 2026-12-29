/**
 * Pending teammate invitations for the team-management UI (Foundation Spec v2 §6).
 * The invitations table's RLS only lets an ADMIN (owner or manager) read its org's
 * rows, so this returns [] for staff — the settings Members tab is admin-only
 * anyway. The token is included so the admin UI can revoke (revoke_invitation is
 * token-keyed); it never leaves the admin-scoped response.
 */
import type { SupabaseClient } from '@supabase/supabase-js';

interface Sb {
  from: SupabaseClient['from'];
}

export interface PendingInvite {
  id: string;
  email: string;
  role: 'owner' | 'manager' | 'staff';
  token: string;
  invitedAt: string;
  expiresAt: string;
}

export async function loadPendingInvites(
  sb: Sb,
  organizationId: string,
  opts: { strict?: boolean } = {},
): Promise<PendingInvite[]> {
  const { data, error } = await sb
    .from('invitations')
    .select('id, email, role, token, created_at, expires_at')
    .eq('organization_id', organizationId)
    .eq('status', 'pending')
    .order('created_at', { ascending: false });
  // RLS denies non-owners — treat any read failure as "nothing to show" rather
  // than breaking the whole settings page. Argus asks for `strict`: there [] is
  // an answer ("nobody is invited") the model would relay as fact.
  if (error) {
    if (opts.strict) throw new Error(error.message);
    return [];
  }

  return (data ?? []).map((r) => ({
    id: r.id,
    email: r.email,
    role: (r.role ?? 'staff') as PendingInvite['role'],
    token: r.token,
    invitedAt: r.created_at,
    expiresAt: r.expires_at,
  }));
}
