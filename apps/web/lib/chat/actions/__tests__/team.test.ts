import { describe, it, expect, vi, beforeEach } from 'vitest';
import { changeMemberRole, listTeam, listTeamRead, removeMember, revokeInvitation } from '../team';
import type { ActionContext } from '../index';
import { ROLE_DESCRIPTION } from '@/lib/team/roles';
import { ToolError } from '@/lib/chat/sanitize';

vi.mock('@/lib/team/members-load', () => ({ loadTeamMembers: vi.fn() }));
// The self-lockout guard stays real — it is the rule under test; only the
// writes are spies.
vi.mock('@/lib/team/manage', async (importOriginal) => ({
  ...(await importOriginal<typeof manage>()),
  changeMemberRole: vi.fn(),
  removeMember: vi.fn(),
  revokeInvitation: vi.fn(),
}));

import { loadTeamMembers } from '@/lib/team/members-load';
import * as manage from '@/lib/team/manage';

const SELF = '22222222-2222-4222-8222-222222222222';
const ARI = '11111111-1111-4111-8111-111111111111';
const NONAME = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const session = {
  userId: SELF,
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'owner',
} as ActionContext['session'];

const members = [
  { id: SELF, email: 'owner@acme.test', name: 'Riley', role: 'owner', created_at: '2026-01-01' },
  { id: ARI, email: 'alex@acme.test', name: 'Alex Stone', role: 'staff', created_at: '2026-02-01' },
  { id: NONAME, email: 'new@acme.test', name: null, role: 'manager', created_at: '2026-03-01' },
] as Awaited<ReturnType<typeof loadTeamMembers>>;

const inviteRow = {
  email: 'Pat@acme.test',
  role: 'manager',
  token: TOKEN,
  expires_at: '2026-09-18T00:00:00Z',
};

/** An `invitations` lookup answering `rows` (or `error`), recording the filters applied. */
function ctxWithInvites(rows: (typeof inviteRow)[], error: { message: string } | null = null) {
  const filters: [string, unknown[]][] = [];
  const chain: Record<string, unknown> = {
    order: vi.fn((...args: unknown[]) => {
      filters.push(['order', args]);
      return Promise.resolve({ data: error ? null : rows, error });
    }),
  };
  for (const fn of ['select', 'eq'] as const) {
    chain[fn] = vi.fn((...args: unknown[]) => {
      filters.push([fn, args]);
      return chain;
    });
  }
  const sb = { from: vi.fn(() => chain), rpc: vi.fn() };
  return { ctx: { sb, session, origin: 'http://test' } as unknown as ActionContext, sb, filters };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(loadTeamMembers).mockResolvedValue(members);
});

describe('list-team', () => {
  it('returns members and pending invites trimmed to what the model needs — never the accept token', async () => {
    const { ctx, sb, filters } = ctxWithInvites([inviteRow]);
    const data = await listTeam(ctx.sb, 'org-1');
    expect(data).toEqual({
      members: [
        { id: SELF, name: 'Riley', email: 'owner@acme.test', role: 'owner' },
        { id: ARI, name: 'Alex Stone', email: 'alex@acme.test', role: 'staff' },
        { id: NONAME, name: null, email: 'new@acme.test', role: 'manager' },
      ],
      pendingInvites: [
        { email: 'Pat@acme.test', role: 'manager', expiresAt: '2026-09-18T00:00:00Z' },
      ],
    });
    expect(JSON.stringify(data)).not.toContain(TOKEN);
    expect(loadTeamMembers).toHaveBeenCalledWith(ctx.sb, 'org-1');
    // The invite read is org-scoped and pending-only, like the Settings page's.
    expect(sb.from).toHaveBeenCalledWith('invitations');
    expect(filters).toContainEqual(['eq', ['organization_id', 'org-1']]);
    expect(filters).toContainEqual(['eq', ['status', 'pending']]);
  });

  // `loadPendingInvites` swallows a failed read into [] for the Settings page;
  // here [] would be relayed as "nobody is invited", so the read must throw.
  it('throws on a failed invite read instead of answering "no invites"', async () => {
    const { ctx } = ctxWithInvites([], { message: 'permission denied for table invitations' });
    await expect(listTeam(ctx.sb, 'org-1')).rejects.toThrow('permission denied');
  });

  it('is an admin-only read counting members and invites together', async () => {
    const { ctx } = ctxWithInvites([inviteRow]);
    expect(listTeamRead.tool.adminOnly).toBe(true);
    await expect(listTeamRead.run(ctx, {})).resolves.toMatchObject({ resultCount: 4 });
  });
});

describe('changeMemberRole.build', () => {
  it('stages the card with the member, both roles, and what the new role means', async () => {
    const { ctx } = ctxWithInvites([]);
    const r = await changeMemberRole.build(ctx, { userId: ARI, role: 'manager' });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'team.change-role',
        display: {
          title: 'Change Alex Stone to manager',
          rows: [
            { label: 'Member', value: 'Alex Stone (alex@acme.test)' },
            { label: 'From', value: 'staff' },
            { label: 'To', value: 'manager' },
            { label: 'What that means', value: ROLE_DESCRIPTION.manager },
          ],
        },
        payload: { userId: ARI, role: 'manager' },
      },
    });
    expect(loadTeamMembers).toHaveBeenCalledWith(ctx.sb, 'org-1');
  });

  it('names a member with no name by their email', async () => {
    const { ctx } = ctxWithInvites([]);
    const r = await changeMemberRole.build(ctx, { userId: NONAME, role: 'staff' });
    const proposal = r.kind === 'write' && r.proposal.tool === 'action' ? r.proposal : null;
    expect(proposal?.display.title).toBe('Change new@acme.test to staff');
    expect(proposal?.display.rows[0]).toEqual({ label: 'Member', value: 'new@acme.test' });
  });

  it('refuses an id that is not an active teammate, pointing at list-team', async () => {
    const { ctx } = ctxWithInvites([]);
    await expect(
      changeMemberRole.build(ctx, { userId: TOKEN, role: 'manager' }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: 'No active teammate has that id — check list-team.',
    });
  });

  it('refuses a no-op when the member already has that role', async () => {
    const { ctx } = ctxWithInvites([]);
    await expect(changeMemberRole.build(ctx, { userId: ARI, role: 'staff' })).rejects.toMatchObject(
      {
        category: 'invalid input',
        detail: 'Alex Stone (alex@acme.test) is already staff.',
      },
    );
  });

  // The route's self-lockout rule, through the shared guard: yourself → staff
  // is refused, yourself → manager (equal power) is staged.
  it('refuses the user dropping themselves to staff, but stages owner→manager on themselves', async () => {
    const { ctx } = ctxWithInvites([]);
    await expect(
      changeMemberRole.build(ctx, { userId: SELF, role: 'staff' }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'You can’t remove your own access or set yourself to staff',
    });
    await expect(
      changeMemberRole.build(ctx, { userId: SELF, role: 'manager' }),
    ).resolves.toMatchObject({ kind: 'write' });
  });
});

describe('changeMemberRole.confirm', () => {
  const { ctx } = ctxWithInvites([]);

  it('re-grounds the member, changes the role through the shared seam, and names them as they are now', async () => {
    vi.mocked(manage.changeMemberRole).mockResolvedValueOnce(undefined);
    await expect(changeMemberRole.confirm(ctx, { userId: ARI, role: 'manager' })).resolves.toBe(
      '✓ Alex Stone is now a manager.',
    );
    expect(loadTeamMembers).toHaveBeenCalledWith(ctx.sb, 'org-1');
    expect(manage.changeMemberRole).toHaveBeenCalledWith(ctx.sb, session, {
      userId: ARI,
      role: 'manager',
    });
  });

  it('says "is now staff" and "is now an owner", not "a staff"', async () => {
    vi.mocked(manage.changeMemberRole).mockResolvedValue(undefined);
    await expect(changeMemberRole.confirm(ctx, { userId: ARI, role: 'staff' })).resolves.toBe(
      '✓ Alex Stone is now staff.',
    );
    await expect(changeMemberRole.confirm(ctx, { userId: ARI, role: 'owner' })).resolves.toBe(
      '✓ Alex Stone is now an owner.',
    );
  });

  // The org-scoped UPDATE is not filtered on removed_at, so a card staged
  // before the member was removed would rewrite the removed row and print ✓.
  it('refuses a card whose member has since been removed, before the seam is called', async () => {
    vi.mocked(loadTeamMembers).mockResolvedValueOnce(members.filter((m) => m.id !== ARI));
    await expect(
      changeMemberRole.confirm(ctx, { userId: ARI, role: 'manager' }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: 'that teammate is no longer on the team',
    });
    expect(manage.changeMemberRole).not.toHaveBeenCalled();
  });

  it("relays the seam's zero-row refusal as its sentence", async () => {
    vi.mocked(manage.changeMemberRole).mockRejectedValueOnce(
      new ToolError(
        'permission denied',
        'That change was not applied — you may not have access to this member.',
      ),
    );
    await expect(
      changeMemberRole.confirm(ctx, { userId: ARI, role: 'manager' }),
    ).rejects.toMatchObject({
      category: 'permission denied',
      detail: 'That change was not applied — you may not have access to this member.',
    });
  });
});

describe('removeMember.build', () => {
  it('stages the card naming the consequence: access off now, nothing deleted', async () => {
    const { ctx } = ctxWithInvites([]);
    const r = await removeMember.build(ctx, { userId: ARI });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'team.remove-member',
        display: {
          title: 'Remove Alex Stone from the team',
          rows: [
            { label: 'Member', value: 'Alex Stone (alex@acme.test)' },
            { label: 'Role', value: 'staff' },
          ],
          consequence:
            'Disables their access immediately. Their history stays; nothing is deleted.',
        },
        payload: { userId: ARI },
      },
    });
  });

  it('refuses an id that is not an active teammate', async () => {
    const { ctx } = ctxWithInvites([]);
    await expect(removeMember.build(ctx, { userId: TOKEN })).rejects.toMatchObject({
      category: 'not found',
    });
  });

  it('refuses the user removing themselves, through the shared guard', async () => {
    const { ctx } = ctxWithInvites([]);
    await expect(removeMember.build(ctx, { userId: SELF })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'You can’t remove your own access or set yourself to staff',
    });
  });
});

describe('removeMember.confirm', () => {
  const { ctx } = ctxWithInvites([]);

  it('re-grounds the member, removes through the shared seam, and names them on the receipt', async () => {
    vi.mocked(manage.removeMember).mockResolvedValueOnce(undefined);
    await expect(removeMember.confirm(ctx, { userId: ARI })).resolves.toBe(
      '✓ Removed Alex Stone from the team.',
    );
    expect(loadTeamMembers).toHaveBeenCalledWith(ctx.sb, 'org-1');
    expect(manage.removeMember).toHaveBeenCalledWith(ctx.sb, session, ARI);
  });

  // remove_member no-ops on an already-removed id, so a stale card would
  // otherwise audit a second removal and print ✓.
  it('refuses a card whose member was already removed, before the seam is called', async () => {
    vi.mocked(loadTeamMembers).mockResolvedValueOnce(members.filter((m) => m.id !== ARI));
    await expect(removeMember.confirm(ctx, { userId: ARI })).rejects.toMatchObject({
      category: 'not found',
      detail: 'that teammate is no longer on the team',
    });
    expect(manage.removeMember).not.toHaveBeenCalled();
  });

  // The seam keeps the RPC's `forbidden:` prefix for the Settings page; the
  // receipt gets the sentence without it.
  it("relays the RPC's forbidden refusal as its sentence, prefix stripped", async () => {
    vi.mocked(manage.removeMember).mockRejectedValueOnce(
      new ToolError('permission denied', 'forbidden: admin access required to remove members'),
    );
    await expect(removeMember.confirm(ctx, { userId: ARI })).rejects.toMatchObject({
      name: 'ToolError',
      category: 'permission denied',
      detail: 'admin access required to remove members',
    });
  });

  it('leaves a raw failure untouched, to collapse to a category', async () => {
    const raw = new Error('connection reset');
    vi.mocked(manage.removeMember).mockRejectedValueOnce(raw);
    await expect(removeMember.confirm(ctx, { userId: ARI })).rejects.toBe(raw);
  });
});

describe('revokeInvitation.build', () => {
  it('grounds the pending invite by email, case-insensitively, and stages its token', async () => {
    const { ctx } = ctxWithInvites([inviteRow]);
    const r = await revokeInvitation.build(ctx, { email: 'pat@ACME.test' });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'team.revoke-invitation',
        display: {
          title: 'Revoke the invite to Pat@acme.test',
          rows: [{ label: 'Invited as', value: 'manager' }],
        },
        payload: { token: TOKEN, email: 'Pat@acme.test' },
      },
    });
  });

  it('refuses when no invite to that address is pending', async () => {
    const { ctx } = ctxWithInvites([inviteRow]);
    await expect(revokeInvitation.build(ctx, { email: 'nobody@acme.test' })).rejects.toMatchObject({
      category: 'not found',
      detail: 'No pending invite to nobody@acme.test — check list-team.',
    });
  });

  it('throws on a failed invite read rather than claiming nothing is pending', async () => {
    const { ctx } = ctxWithInvites([], { message: 'permission denied for table invitations' });
    await expect(revokeInvitation.build(ctx, { email: 'pat@acme.test' })).rejects.toThrow(
      'permission denied',
    );
  });
});

describe('revokeInvitation.confirm', () => {
  const { ctx } = ctxWithInvites([inviteRow]);

  it('re-grounds the invite by token, revokes through the shared seam, and names the invitee on the receipt', async () => {
    vi.mocked(manage.revokeInvitation).mockResolvedValueOnce(undefined);
    await expect(
      revokeInvitation.confirm(ctx, { token: TOKEN, email: 'Pat@acme.test' }),
    ).resolves.toBe('✓ Revoked the invite to Pat@acme.test.');
    expect(manage.revokeInvitation).toHaveBeenCalledWith(ctx.sb, session, TOKEN);
  });

  // revoke_invitation no-ops once the invite is not pending — accepted (Pat
  // now has full access), revoked, or expired — so a stale card must not
  // print ✓ and audit a revocation. The match is by token, not email: a
  // re-issued invite to the same address is a different invite.
  it('refuses a card whose invite is no longer pending, before the seam is called', async () => {
    const REISSUED = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    for (const pending of [[], [{ ...inviteRow, token: REISSUED }]]) {
      const { ctx: stale } = ctxWithInvites(pending);
      await expect(
        revokeInvitation.confirm(stale, { token: TOKEN, email: 'Pat@acme.test' }),
      ).rejects.toMatchObject({
        category: 'not found',
        detail: 'the invite to Pat@acme.test is no longer pending',
      });
    }
    expect(manage.revokeInvitation).not.toHaveBeenCalled();
  });

  it('throws on a failed invite read rather than revoking blind', async () => {
    const { ctx: failing } = ctxWithInvites([], {
      message: 'permission denied for table invitations',
    });
    await expect(
      revokeInvitation.confirm(failing, { token: TOKEN, email: 'Pat@acme.test' }),
    ).rejects.toThrow('permission denied');
    expect(manage.revokeInvitation).not.toHaveBeenCalled();
  });

  it("relays the RPC's forbidden refusal as its sentence, prefix stripped", async () => {
    vi.mocked(manage.revokeInvitation).mockRejectedValueOnce(
      new ToolError('permission denied', 'forbidden: admin access required to revoke invites'),
    );
    await expect(
      revokeInvitation.confirm(ctx, { token: TOKEN, email: 'Pat@acme.test' }),
    ).rejects.toMatchObject({
      category: 'permission denied',
      detail: 'admin access required to revoke invites',
    });
  });
});
