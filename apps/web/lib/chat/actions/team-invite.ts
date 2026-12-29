/**
 * `invite-teammate`: the Argus tool for POST /api/team's invite. Build only
 * checks the invitee is not already a member — the same refusal
 * `create_invitation` raises — so the model can say so instead of staging a
 * card that would fail on confirm. Confirm is `inviteTeammate`, the function
 * the route itself calls.
 */
import { z } from 'zod';
import { ROLE_DESCRIPTION } from '@/lib/team/roles';
import { inviteTeammate } from '@/lib/team/invite';
import { ToolError } from '@/lib/chat/sanitize';
import type { ActionDefinition } from './index';

const input = z.object({
  email: z.string().email(),
  role: z.enum(['manager', 'staff']),
});

type Input = z.infer<typeof input>;

export const teamInvite: ActionDefinition<Input, Input> = {
  kind: 'team.invite',
  tool: {
    name: 'invite-teammate',
    adminOnly: true,
    description:
      'Invite a teammate to this workspace by email as a manager or staff member. Owners and managers only. Stages a card; the invite email is sent when the user confirms.',
    inputSchema: input,
  },
  // The payload is the input verbatim: nothing to resolve, nothing editable.
  payloadSchema: input,

  async build(ctx, { email, role }) {
    // Case-insensitive exact match, as the RPC's lower(email) = v_email is;
    // % and _ (common in addresses) escaped so the address can't act as a
    // pattern and refuse an invite the RPC would accept.
    const pattern = email.replace(/[\\%_]/g, (c) => `\\${c}`);
    const { data, error } = await ctx.sb
      .from('users')
      .select('id')
      .eq('organization_id', ctx.session.organizationId)
      .ilike('email', pattern);
    if (error) throw new Error(error.message);
    if ((data ?? []).length > 0)
      throw new ToolError('invalid input', `${email} is already a member`);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'team.invite',
        display: {
          title: `Invite ${email}`,
          rows: [
            { label: 'Email', value: email },
            { label: 'Role', value: `${role} — ${ROLE_DESCRIPTION[role]}` },
          ],
        },
        payload: { email, role },
      },
    };
  },

  async confirm(ctx, { email, role }) {
    const sent = await inviteTeammate(ctx.sb, ctx.session, { email, role, origin: ctx.origin });
    const receipt = `✓ Invited ${email} as ${role}.`;
    // The chat renders http(s) links as chips, so the copy-link fallback the
    // Settings page offers reads as one here too.
    return sent.emailSent
      ? receipt
      : `${receipt} The email didn't go out — share this link: ${sent.acceptUrl}`;
  },
};
