/**
 * Managing the team after the invite: the one seam behind PATCH /api/team and
 * Argus's `change-member-role`, `remove-member`, and `revoke-invitation`
 * actions, so the route and the chat can never drift about what each does —
 * the guarded RPC (or the org-scoped UPDATE), the refusal it may raise, and the
 * audit row. Same shape as `lib/team/invite.ts`.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SessionContext } from '@/lib/auth/session';
import { audit } from '@/lib/audit/log';
import { ToolError } from '@/lib/chat/sanitize';
import { rpcRefusal } from '@/lib/team/rpc-refusal';
import type { WorkspaceRole } from '@/lib/team/roles';

type Sb = SupabaseClient<Database>;

/**
 * The self-lockout rule, in one place: an admin can't remove their own access
 * or drop themselves to staff — that would leave them unable to administer
 * (and could strand the org). Owner⇄manager on yourself is fine (equal power).
 * The route calls it before dispatching a change; the Argus actions call it in
 * build, so the model hears the refusal instead of staging a doomed card.
 */
export function assertNotSelfLockout(
  session: Pick<SessionContext, 'userId'>,
  change: { userId: string; role?: WorkspaceRole; remove?: boolean },
): void {
  if (change.userId === session.userId && (change.remove || change.role === 'staff')) {
    throw new ToolError(
      'invalid input',
      'You can’t remove your own access or set yourself to staff',
    );
  }
}

export async function changeMemberRole(
  sb: Sb,
  session: SessionContext,
  change: { userId: string; role: WorkspaceRole },
): Promise<void> {
  // Defense in depth: scope the mutation to the caller's org. RLS enforces it
  // on the users table too, but an explicit filter prevents cross-org touch.
  // `.select()` so a zero-row result (RLS denial, wrong org, unknown id) is a
  // real failure rather than a silent "ok" the UI would toast as success.
  const { data: updated, error } = await sb
    .from('users')
    .update({ role: change.role })
    .eq('id', change.userId)
    .eq('organization_id', session.organizationId)
    .select('id');
  if (error) throw new Error(error.message);
  if (!updated || updated.length === 0) {
    throw new ToolError(
      'permission denied',
      'That change was not applied — you may not have access to this member.',
    );
  }
  await audit(session, 'team_role_changed', {
    target_type: 'user',
    target_id: change.userId,
    metadata: { new_role: change.role },
  });
}

/**
 * Soft-remove ONLY — the gated RPC stamps `removed_at`, which disables access
 * and preserves the row + attribution. Never a hard delete (migrations
 * 0110/0111 dropped the users DELETE policy). Note the RPC silently no-ops on
 * an id that is not an active member of this org, so callers ground the id
 * first if their receipt is to be honest.
 */
export async function removeMember(sb: Sb, session: SessionContext, userId: string): Promise<void> {
  const { error } = await sb.rpc('remove_member', { p_user: userId });
  if (error) throw rpcRefusal(error.message, MEMBER_REFUSALS);
  await audit(session, 'team_member_removed', { target_type: 'user', target_id: userId });
}

/** Revokes a pending invitation by its token; like `remove_member`, the RPC no-ops when it is not pending. */
export async function revokeInvitation(
  sb: Sb,
  session: SessionContext,
  token: string,
): Promise<void> {
  const { error } = await sb.rpc('revoke_invitation', { p_token: token });
  if (error) throw rpcRefusal(error.message, MEMBER_REFUSALS);
  await audit(session, 'team_member_invited', {
    target_type: 'invitation',
    target_id: token,
    metadata: { revoked: true },
  });
}

/** `remove_member`'s user-caused refusal besides `forbidden:` (see rpcRefusal). */
const MEMBER_REFUSALS = ['cannot remove yourself'] as const;
