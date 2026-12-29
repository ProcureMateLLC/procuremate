import { describe, it, expect, vi, beforeEach } from 'vitest';
import { teamInvite } from '../team-invite';
import type { ActionContext } from '../index';
import { ROLE_DESCRIPTION } from '@/lib/team/roles';

vi.mock('@/lib/team/invite', () => ({ inviteTeammate: vi.fn() }));

import { inviteTeammate } from '@/lib/team/invite';

const session = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'owner',
} as ActionContext['session'];

/** A `users` lookup that answers with `rows`, recording the filters applied. */
function ctxWithUsers(rows: { id: string }[]) {
  const filters: [string, unknown[]][] = [];
  const chain: Record<string, unknown> = {
    then: (resolve: (r: { data: typeof rows; error: null }) => unknown) =>
      resolve({ data: rows, error: null }),
  };
  for (const fn of ['select', 'eq', 'ilike'] as const) {
    chain[fn] = vi.fn((...args: unknown[]) => {
      filters.push([fn, args]);
      return chain;
    });
  }
  const sb = { from: vi.fn(() => chain) };
  return { ctx: { sb, session, origin: 'http://test' } as unknown as ActionContext, sb, filters };
}

beforeEach(() => vi.clearAllMocks());

describe('teamInvite.build', () => {
  it('stages the card with the email and the role in plain language', async () => {
    const { ctx, sb, filters } = ctxWithUsers([]);
    const r = await teamInvite.build(ctx, { email: 'new@acme.test', role: 'staff' });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'team.invite',
        display: {
          title: 'Invite new@acme.test',
          rows: [
            { label: 'Email', value: 'new@acme.test' },
            { label: 'Role', value: `staff — ${ROLE_DESCRIPTION.staff}` },
          ],
        },
        payload: { email: 'new@acme.test', role: 'staff' },
      },
    });
    // The membership check is org-scoped and case-insensitive, like the RPC's.
    expect(sb.from).toHaveBeenCalledWith('users');
    expect(filters).toContainEqual(['eq', ['organization_id', 'org-1']]);
    expect(filters).toContainEqual(['ilike', ['email', 'new@acme.test']]);
  });

  // `_` and `%` are LIKE wildcards; escaped, the check stays the RPC's exact
  // lower(email) comparison instead of refusing a_b@ because a.b@ is a member.
  it('escapes LIKE wildcards in the address so the check is exact, like the RPC', async () => {
    const { ctx, filters } = ctxWithUsers([]);
    await teamInvite.build(ctx, { email: 'a_b%c@acme.test', role: 'staff' });
    expect(filters).toContainEqual(['ilike', ['email', 'a\\_b\\%c@acme.test']]);
  });

  it('refuses an address that is already a member, so the model can say so', async () => {
    const { ctx } = ctxWithUsers([{ id: 'u-9' }]);
    await expect(
      teamInvite.build(ctx, { email: 'Alex@acme.test', role: 'manager' }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Alex@acme.test is already a member',
    });
  });
});

describe('teamInvite.confirm', () => {
  const ctx = {
    sb: { rpc: vi.fn() },
    session,
    origin: 'https://app.test',
  } as unknown as ActionContext;

  it('invites through the shared seam and names the invitee on the receipt', async () => {
    vi.mocked(inviteTeammate).mockResolvedValueOnce({
      emailSent: true,
      suppressed: false,
      acceptUrl: 'https://app.test/invite/accept?token=tok-1',
    });
    await expect(
      teamInvite.confirm(ctx, { email: 'new@acme.test', role: 'manager' }),
    ).resolves.toBe('✓ Invited new@acme.test as manager.');
    expect(inviteTeammate).toHaveBeenCalledWith(ctx.sb, session, {
      email: 'new@acme.test',
      role: 'manager',
      origin: 'https://app.test',
    });
  });

  it('carries the accept link when the email did not go out', async () => {
    vi.mocked(inviteTeammate).mockResolvedValueOnce({
      emailSent: false,
      suppressed: true,
      acceptUrl: 'https://app.test/invite/accept?token=tok-2',
    });
    await expect(teamInvite.confirm(ctx, { email: 'new@acme.test', role: 'staff' })).resolves.toBe(
      "✓ Invited new@acme.test as staff. The email didn't go out — share this link: https://app.test/invite/accept?token=tok-2",
    );
  });
});
