import type { PostgrestError, SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { isWorkspaceRole, type WorkspaceRole } from '@/lib/team/roles';

export async function loadBridgeActorRole(
  sb: SupabaseClient<Database>,
  userId: string,
  organizationId: string,
): Promise<{ ok: true; role: WorkspaceRole | null } | { ok: false; error: PostgrestError }> {
  const { data, error } = await sb
    .from('users')
    .select('role')
    .eq('id', userId)
    .eq('organization_id', organizationId)
    .is('removed_at', null)
    .maybeSingle();
  if (error) return { ok: false, error };
  const role = data?.role;
  return { ok: true, role: isWorkspaceRole(role) ? role : null };
}
