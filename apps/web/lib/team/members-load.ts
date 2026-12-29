import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { WorkspaceRole } from '@/lib/team/roles';

type Sb = SupabaseClient<Database>;

export interface TeamMemberRow {
  id: string;
  email: string;
  name: string | null;
  role: WorkspaceRole | null;
  created_at: string;
}

/**
 * The org's active teammates — the single reader for every members surface.
 *
 * `remove_member` is a SOFT delete (it stamps `removed_at` and leaves
 * `organization_id` intact, migration 0111), and the users SELECT policy is
 * org-scoped only. So any read that forgets `.is('removed_at', null)` lists
 * revoked teammates as if they were active — which is exactly what the Settings
 * page did while /api/team filtered correctly. One reader, no drift.
 */
export async function loadTeamMembers(sb: Sb, organizationId: string): Promise<TeamMemberRow[]> {
  const { data, error } = await sb
    .from('users')
    .select('id, email, name, role, created_at')
    .eq('organization_id', organizationId)
    .is('removed_at', null)
    .order('created_at');
  if (error) throw new Error(error.message);
  return data ?? [];
}
