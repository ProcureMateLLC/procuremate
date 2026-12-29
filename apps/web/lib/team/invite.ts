/**
 * Inviting a teammate: the one seam behind POST /api/team and Argus's
 * `invite-teammate` action, so the two can never drift about what an invite
 * does — the admin-gated, org-scoped `create_invitation` RPC, the invite email
 * under a token-keyed idempotency key, and the audit row.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SessionContext } from '@/lib/auth/session';
import { audit } from '@/lib/audit/log';
import { rpcRefusal } from '@/lib/team/rpc-refusal';
import { sendEmail } from '@/lib/email/resend';
import { inviteEmail } from '@/lib/email/templates';

export interface InviteResult {
  emailSent: boolean;
  /**
   * The address is hard-bounced or complained — permanent, unlike a Resend
   * outage — so the caller can say WHY the email did not go out.
   */
  suppressed: boolean;
  /** The accept link, for the copy-link fallback when the email did not go out. */
  acceptUrl: string;
}

export async function inviteTeammate(
  sb: Pick<SupabaseClient<Database>, 'rpc'>,
  session: SessionContext,
  args: { email: string; role: 'manager' | 'staff'; origin: string },
): Promise<InviteResult> {
  // create_invitation is admin-gated + org-scoped server-side (SECURITY DEFINER).
  // It returns a single-use token; nothing is bound to the invitee until they
  // accept.
  const { data: token, error: rpcErr } = await sb.rpc('create_invitation', {
    p_email: args.email,
    p_role: args.role,
  });
  if (rpcErr || !token) throw rpcRefusal(rpcErr?.message ?? 'Invite failed', INVITE_REFUSALS);

  const acceptUrl = `${args.origin}/invite/accept?token=${token}`;
  const email = inviteEmail({
    organizationName: session.organizationName,
    inviterName: null,
    acceptUrl,
    appUrl: args.origin,
  });
  const sent = await sendEmail({
    to: args.email,
    subject: email.subject,
    html: email.html,
    text: email.text,
    idempotencyKey: `team-invite/${token}`,
  });

  await audit(session, 'team_member_invited', {
    target_type: 'invitation',
    target_id: token,
    metadata: { email: args.email, role: args.role, email_sent: sent.ok },
  });

  return { emailSent: sent.ok, suppressed: sent.suppressed === true, acceptUrl };
}

/** `create_invitation`'s user-caused refusals besides `forbidden:` (see rpcRefusal). */
const INVITE_REFUSALS = ['invalid:', 'already a member'] as const;
