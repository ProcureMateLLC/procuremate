import { describe, it, expect, vi, beforeEach } from 'vitest';
import { assertNotSelfLockout, changeMemberRole, removeMember, revokeInvitation } from '../manage';
import type { SessionContext } from '@/lib/auth/session';
import { ToolError } from '@/lib/chat/sanitize';

vi.mock('@/lib/audit/log', () => ({ audit: vi.fn().mockResolvedValue(undefined) }));

import { audit } from '@/lib/audit/log';

const MEMBER = '11111111-1111-4111-8111-111111111111';
const TOKEN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const session: SessionContext = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'owner',
};

type Sb = Parameters<typeof changeMemberRole>[0];

function sbWithRpc(result: { data: null; error: { message: string } | null }) {
  const rpc = vi.fn().mockResolvedValue(result);
  return { sb: { rpc } as unknown as Sb, rpc };
}

/** A `users` UPDATE that resolves to `rows`, recording the body and the filters applied. */
function sbWithUpdate(rows: { id: string }[] | null, error: { message: string } | null = null) {
  const filters: [string, unknown[]][] = [];
  const update = vi.fn();
  const chain: Record<string, unknown> = {
    select: vi.fn(() => Promise.resolve({ data: rows, error })),
    eq: vi.fn((...args: unknown[]) => {
      filters.push(['eq', args]);
      return chain;
    }),
  };
  const sb = {
    from: vi.fn(() => ({
      update: (body: unknown) => {
        update(body);
        return chain;
      },
    })),
  };
  return { sb: sb as unknown as Sb, from: sb.from, update, filters };
}

beforeEach(() => vi.clearAllMocks());

describe('assertNotSelfLockout', () => {
  const self = { userId: 'u-1' };

  it('refuses removing yourself, and dropping yourself to staff, with the one sentence', () => {
    for (const change of [
      { userId: 'u-1', remove: true },
      { userId: 'u-1', role: 'staff' as const },
    ]) {
      expect(() => assertNotSelfLockout(self, change)).toThrow(
        expect.objectContaining({
          name: 'ToolError',
          category: 'invalid input',
          detail: 'You can’t remove your own access or set yourself to staff',
        }),
      );
    }
  });

  // Owner⇄manager on yourself is fine (equal power); anything on someone else is not this guard's business.
  it('allows owner⇄manager on yourself and any change to someone else', () => {
    expect(() => assertNotSelfLockout(self, { userId: 'u-1', role: 'manager' })).not.toThrow();
    expect(() => assertNotSelfLockout(self, { userId: 'u-1', role: 'owner' })).not.toThrow();
    expect(() => assertNotSelfLockout(self, { userId: 'u-2', remove: true })).not.toThrow();
    expect(() => assertNotSelfLockout(self, { userId: 'u-2', role: 'staff' })).not.toThrow();
  });
});

describe('changeMemberRole', () => {
  it('updates the role scoped to the org, then audits the new role', async () => {
    const { sb, from, update, filters } = sbWithUpdate([{ id: MEMBER }]);
    await changeMemberRole(sb, session, { userId: MEMBER, role: 'manager' });
    expect(from).toHaveBeenCalledWith('users');
    expect(update).toHaveBeenCalledWith({ role: 'manager' });
    expect(filters).toEqual([
      ['eq', ['id', MEMBER]],
      ['eq', ['organization_id', 'org-1']],
    ]);
    expect(audit).toHaveBeenCalledWith(session, 'team_role_changed', {
      target_type: 'user',
      target_id: MEMBER,
      metadata: { new_role: 'manager' },
    });
  });

  // A zero-row update (RLS denial / wrong org / unknown id) must be a real
  // failure, not a silent success the UI would toast as done.
  it('refuses a zero-row update as permission denied, without auditing', async () => {
    const { sb } = sbWithUpdate([]);
    await expect(
      changeMemberRole(sb, session, { userId: MEMBER, role: 'manager' }),
    ).rejects.toMatchObject({
      name: 'ToolError',
      category: 'permission denied',
      detail: 'That change was not applied — you may not have access to this member.',
    });
    expect(audit).not.toHaveBeenCalled();
  });

  it('leaves a driver error as a plain Error, never a ToolError', async () => {
    const { sb } = sbWithUpdate(null, { message: 'connection reset' });
    const attempt = changeMemberRole(sb, session, { userId: MEMBER, role: 'staff' });
    await expect(attempt).rejects.not.toBeInstanceOf(ToolError);
    await expect(attempt).rejects.toThrow('connection reset');
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('removeMember', () => {
  it('soft-removes through the gated RPC and audits it', async () => {
    const { sb, rpc } = sbWithRpc({ data: null, error: null });
    await removeMember(sb, session, MEMBER);
    expect(rpc).toHaveBeenCalledWith('remove_member', { p_user: MEMBER });
    expect(audit).toHaveBeenCalledWith(session, 'team_member_removed', {
      target_type: 'user',
      target_id: MEMBER,
    });
  });

  // The Settings page matches on the RPC's wording ("forbidden", "cannot remove
  // yourself"), so it travels intact as the error's detail.
  it("categorises the RPC's refusals with their wording intact, and audits nothing", async () => {
    const { sb: forbidden } = sbWithRpc({
      data: null,
      error: { message: 'forbidden: admin access required to remove members' },
    });
    await expect(removeMember(forbidden, session, MEMBER)).rejects.toMatchObject({
      name: 'ToolError',
      category: 'permission denied',
      detail: 'forbidden: admin access required to remove members',
    });

    const { sb: self } = sbWithRpc({ data: null, error: { message: 'cannot remove yourself' } });
    await expect(removeMember(self, session, MEMBER)).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'cannot remove yourself',
    });
    expect(audit).not.toHaveBeenCalled();
  });

  it('leaves an unexpected RPC failure as a plain Error, never a ToolError', async () => {
    const { sb } = sbWithRpc({
      data: null,
      error: { message: 'canceling statement due to timeout' },
    });
    const attempt = removeMember(sb, session, MEMBER);
    await expect(attempt).rejects.not.toBeInstanceOf(ToolError);
    await expect(attempt).rejects.toThrow('timeout');
  });
});

describe('revokeInvitation', () => {
  it('revokes through the gated RPC and audits the invitation as revoked', async () => {
    const { sb, rpc } = sbWithRpc({ data: null, error: null });
    await revokeInvitation(sb, session, TOKEN);
    expect(rpc).toHaveBeenCalledWith('revoke_invitation', { p_token: TOKEN });
    expect(audit).toHaveBeenCalledWith(session, 'team_member_invited', {
      target_type: 'invitation',
      target_id: TOKEN,
      metadata: { revoked: true },
    });
  });

  it("categorises the RPC's forbidden refusal as permission denied, wording intact", async () => {
    const { sb } = sbWithRpc({
      data: null,
      error: { message: 'forbidden: admin access required to revoke invites' },
    });
    await expect(revokeInvitation(sb, session, TOKEN)).rejects.toMatchObject({
      name: 'ToolError',
      category: 'permission denied',
      detail: 'forbidden: admin access required to revoke invites',
    });
    expect(audit).not.toHaveBeenCalled();
  });

  it('leaves an unexpected RPC failure as a plain Error, never a ToolError', async () => {
    const { sb } = sbWithRpc({ data: null, error: { message: 'connection reset' } });
    await expect(revokeInvitation(sb, session, TOKEN)).rejects.not.toBeInstanceOf(ToolError);
  });
});
