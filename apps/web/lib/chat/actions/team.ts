/**
 * The team tools after the invite: `list-team` (the read that grounds them),
 * `change-member-role`, `remove-member`, and `revoke-invitation` — each the
 * Argus face of one PATCH /api/team branch. Build grounds the target through
 * the same readers the Settings page uses, and confirm grounds it again,
 * because both RPCs no-op silently on a stale or foreign id: the grounding is
 * what makes the receipt honest. Confirm is `lib/team/manage.ts`, the function
 * the route itself calls.
 */
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { ROLE_DESCRIPTION, type WorkspaceRole } from '@/lib/team/roles';
import { loadTeamMembers, type TeamMemberRow } from '@/lib/team/members-load';
import { loadPendingInvites, type PendingInvite } from '@/lib/team/invitations-load';
import * as manage from '@/lib/team/manage';
import { ToolError } from '@/lib/chat/sanitize';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

type Sb = SupabaseClient<Database>;

const roleSchema = z.enum(['owner', 'manager', 'staff']);

/** The role as the receipt says it: "is now a manager", "is now staff". */
const ROLE_IN_WORDS: Record<WorkspaceRole, string> = {
  owner: 'an owner',
  manager: 'a manager',
  staff: 'staff',
};

/**
 * The pending invites, read strictly: `loadPendingInvites` swallows a failed
 * read into [] so the Settings page still renders, but here [] is an answer —
 * "nobody is invited", "no invite to X" — the model would relay as fact.
 */
function loadPendingInvitesStrict(sb: Sb, organizationId: string): Promise<PendingInvite[]> {
  return loadPendingInvites(sb, organizationId, { strict: true });
}

/** The team as the Settings page shows it, trimmed to what the model needs. */
export async function listTeam(sb: Sb, organizationId: string) {
  const [members, invites] = await Promise.all([
    loadTeamMembers(sb, organizationId),
    loadPendingInvitesStrict(sb, organizationId),
  ]);
  return {
    members: members.map(({ id, name, email, role }) => ({ id, name, email, role })),
    // The token is the invite's accept secret and revoke-invitation grounds
    // by email, so the model never needs it in its context.
    pendingInvites: invites.map(({ email, role, expiresAt }) => ({ email, role, expiresAt })),
  };
}

export const listTeamRead: ReadDefinition<Record<string, never>> = {
  tool: {
    name: 'list-team',
    adminOnly: true,
    description:
      "Who is on the team and who has been invited but not yet joined: members (id, name, email, role) and pendingInvites (email, role, expiresAt). Removed teammates are not included. Owners and managers only. Use for 'who's on the team', 'what role does Alex have', 'is the invite to X still pending', and to ground change-member-role and remove-member (they take the member's id from here) and revoke-invitation.",
    inputSchema: z.object({}),
  },
  async run(ctx) {
    const data = await listTeam(ctx.sb, ctx.session.organizationId);
    return { data, resultCount: data.members.length + data.pendingInvites.length };
  },
};

/**
 * The active teammate with this id, else a 'not found' carrying `absent`.
 * Build calls it to ground the model's id; confirm calls it again, because a
 * member removed after the card was staged is exactly what `remove_member`
 * no-ops on and what the org-scoped role UPDATE (not filtered on `removed_at`)
 * would silently rewrite — either way a ✓ receipt and an audit row for a
 * change that never happened.
 */
async function groundMember(
  ctx: ActionContext,
  userId: string,
  absent: string,
): Promise<TeamMemberRow> {
  const members = await loadTeamMembers(ctx.sb, ctx.session.organizationId);
  const member = members.find((m) => m.id === userId);
  if (!member) throw new ToolError('not found', absent);
  return member;
}

/** For the model at build: the id it holds is wrong and list-team has the right one. */
const NO_SUCH_MEMBER = 'No active teammate has that id — check list-team.';
/** For the receipt at confirm: the card outlived the member. */
const MEMBER_GONE = 'that teammate is no longer on the team';

/** "Alex Stone (alex@acme.test)", or the address alone when there is no name. */
function memberLine(member: TeamMemberRow): string {
  return member.name ? `${member.name} (${member.email})` : member.email;
}

/** The member as the title and receipt name them — the Settings page's own `name ?? email`. */
function memberLabel(member: TeamMemberRow): string {
  return member.name ?? member.email;
}

const roleInput = z.object({
  userId: z.string().uuid().describe("The member's id from list-team."),
  role: roleSchema,
});

// The member's name is not carried: confirm re-reads the member, so the
// receipt names them as they are now and a stale id stops before any write.
const rolePayload = z.object({
  userId: z.string().uuid(),
  role: roleSchema,
});

export const changeMemberRole: ActionDefinition<
  z.infer<typeof roleInput>,
  z.infer<typeof rolePayload>
> = {
  kind: 'team.change-role',
  tool: {
    name: 'change-member-role',
    adminOnly: true,
    description:
      "Change a teammate's role to owner, manager, or staff. Takes the member's id — ground it with list-team first, never guess one. Owners and managers only. Refuses a no-op (already that role) and the user setting themselves to staff. Stages a card the user confirms. Does not invite anyone (invite-teammate) or remove anyone (remove-member).",
    inputSchema: roleInput,
  },
  payloadSchema: rolePayload,

  async build(ctx, { userId, role }) {
    const member = await groundMember(ctx, userId, NO_SUCH_MEMBER);
    if (member.role === role) {
      throw new ToolError('invalid input', `${memberLine(member)} is already ${role}.`);
    }
    manage.assertNotSelfLockout(ctx.session, { userId, role });
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'team.change-role',
        display: {
          title: `Change ${memberLabel(member)} to ${role}`,
          rows: [
            { label: 'Member', value: memberLine(member) },
            { label: 'From', value: member.role ?? 'no role' },
            { label: 'To', value: role },
            { label: 'What that means', value: ROLE_DESCRIPTION[role] },
          ],
        },
        payload: { userId, role },
      },
    };
  },

  async confirm(ctx, { userId, role }) {
    const member = await groundMember(ctx, userId, MEMBER_GONE);
    // The seam's own refusals are already ToolErrors with no prefix to strip.
    await manage.changeMemberRole(ctx.sb, ctx.session, { userId, role });
    return `✓ ${memberLabel(member)} is now ${ROLE_IN_WORDS[role]}.`;
  },
};

const removeInput = z.object({
  userId: z.string().uuid().describe("The member's id from list-team."),
});

const removePayload = z.object({
  userId: z.string().uuid(),
});

export const removeMember: ActionDefinition<
  z.infer<typeof removeInput>,
  z.infer<typeof removePayload>
> = {
  kind: 'team.remove-member',
  tool: {
    name: 'remove-member',
    adminOnly: true,
    description:
      "Remove a teammate from the workspace: disables their access immediately; their history stays and nothing is deleted. Takes the member's id — ground it with list-team first, never guess one. Owners and managers only; the user cannot remove themselves. Stages a card the user confirms. Does not touch pending invites (revoke-invitation).",
    inputSchema: removeInput,
  },
  payloadSchema: removePayload,

  async build(ctx, { userId }) {
    const member = await groundMember(ctx, userId, NO_SUCH_MEMBER);
    manage.assertNotSelfLockout(ctx.session, { userId, remove: true });
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'team.remove-member',
        display: {
          title: `Remove ${memberLabel(member)} from the team`,
          rows: [
            { label: 'Member', value: memberLine(member) },
            { label: 'Role', value: member.role ?? 'no role' },
          ],
          consequence:
            'Disables their access immediately. Their history stays; nothing is deleted.',
        },
        payload: { userId },
      },
    };
  },

  async confirm(ctx, { userId }) {
    const member = await groundMember(ctx, userId, MEMBER_GONE);
    try {
      await manage.removeMember(ctx.sb, ctx.session, userId);
    } catch (err) {
      // The seam keeps the RPC's `forbidden:` prefix for the Settings page;
      // the receipt reads better without it.
      throw refusalToToolError(err);
    }
    return `✓ Removed ${memberLabel(member)} from the team.`;
  },
};

const revokeInput = z.object({
  email: z.string().email().describe('The invitee, as listed under pendingInvites by list-team.'),
});

const revokePayload = z.object({
  token: z.string().uuid(),
  email: z.string().email(),
});

export const revokeInvitation: ActionDefinition<
  z.infer<typeof revokeInput>,
  z.infer<typeof revokePayload>
> = {
  kind: 'team.revoke-invitation',
  tool: {
    name: 'revoke-invitation',
    adminOnly: true,
    description:
      "Revoke a pending invitation by the invitee's email, so the accept link they were sent stops working. Ground it with list-team (pendingInvites) first. Owners and managers only. Stages a card the user confirms. Only for an invite that has not been accepted — an existing teammate is removed with remove-member.",
    inputSchema: revokeInput,
  },
  payloadSchema: revokePayload,

  async build(ctx, { email }) {
    // Case-insensitive, as create_invitation's lower(email) comparison is.
    const needle = email.toLowerCase();
    const invites = await loadPendingInvitesStrict(ctx.sb, ctx.session.organizationId);
    const invite = invites.find((i) => i.email.toLowerCase() === needle);
    if (!invite) {
      throw new ToolError('not found', `No pending invite to ${email} — check list-team.`);
    }
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'team.revoke-invitation',
        display: {
          title: `Revoke the invite to ${invite.email}`,
          rows: [{ label: 'Invited as', value: invite.role }],
        },
        payload: { token: invite.token, email: invite.email },
      },
    };
  },

  async confirm(ctx, { token, email }) {
    // Grounded again, by token: `revoke_invitation` no-ops once the invite is
    // not pending — accepted (the invitee now has full access), revoked, or
    // expired — and a re-issued invite carries a new token, so a stale card
    // must stop here rather than print ✓ and audit a revocation that never was.
    const invites = await loadPendingInvitesStrict(ctx.sb, ctx.session.organizationId);
    if (!invites.some((i) => i.token === token)) {
      throw new ToolError('not found', `the invite to ${email} is no longer pending`);
    }
    try {
      await manage.revokeInvitation(ctx.sb, ctx.session, token);
    } catch (err) {
      throw refusalToToolError(err);
    }
    return `✓ Revoked the invite to ${email}.`;
  },
};
