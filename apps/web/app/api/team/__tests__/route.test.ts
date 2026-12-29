import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const sessionMock = vi.hoisted(() => vi.fn());
const rpcMock = vi.hoisted(() => vi.fn());
const updateMock = vi.hoisted(() => vi.fn());
// Rows the role-update `.select('id')` resolves to. Default: one row (applied);
// set to [] to simulate an RLS-denied / cross-org update matching nothing.
const updateState = vi.hoisted(() => ({ rows: [{ id: 'x' }] as { id: string }[] }));

// Minimal Supabase stub: only the seams the PATCH/POST paths touch. The role path
// is `update(body).eq(id).eq(org).select('id')`.
function makeClient() {
  const select = () => Promise.resolve({ data: updateState.rows, error: null });
  const eq2 = () => ({ select });
  const eq1 = () => ({ eq: eq2 });
  const update = (body: unknown) => {
    updateMock(body);
    return { eq: eq1 };
  };
  return { rpc: rpcMock, from: () => ({ update }) };
}

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(makeClient()),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: () => sessionMock() }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/audit/log', () => ({ audit: () => Promise.resolve() }));
vi.mock('@/lib/email/resend', () => ({ sendEmail: () => Promise.resolve({ ok: true }) }));
vi.mock('@/lib/email/templates', () => ({
  inviteEmail: () => ({ subject: 's', html: 'h', text: 't' }),
}));
vi.mock('@/lib/url/origin', () => ({ getRequestOrigin: () => 'http://test' }));

import { POST, PATCH } from '../route';

function req(body: unknown): NextRequest {
  return new Request('http://test/api/team', {
    method: 'POST',
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  sessionMock.mockReset();
  rpcMock.mockReset();
  updateMock.mockReset();
  updateState.rows = [{ id: 'x' }];
});

describe('team route authorization (manager == owner)', () => {
  it('lets a manager invite a teammate', async () => {
    sessionMock.mockResolvedValue({
      userId: 'u-1',
      organizationId: 'o-1',
      organizationName: 'Org',
      role: 'manager',
    });
    rpcMock.mockResolvedValue({ data: 'token-1', error: null });
    const res = await POST(req({ email: 'new@x.com', role: 'staff' }));
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('create_invitation', {
      p_email: 'new@x.com',
      p_role: 'staff',
    });
  });

  it('forbids staff from inviting', async () => {
    sessionMock.mockResolvedValue({ userId: 'u-2', organizationId: 'o-1', role: 'staff' });
    const res = await POST(req({ email: 'new@x.com', role: 'staff' }));
    expect(res.status).toBe(403);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  // The RPC's own refusals reach the Settings page verbatim, with the status
  // they always had; anything else is an unexpected fault and stays generic.
  it("returns the RPC's refusal verbatim: forbidden as 403, already a member as 400", async () => {
    sessionMock.mockResolvedValue({
      userId: 'u-1',
      organizationId: 'o-1',
      organizationName: 'Org',
      role: 'manager',
    });
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'forbidden: admin access required to invite' },
    });
    const forbidden = await POST(req({ email: 'new@x.com', role: 'staff' }));
    expect(forbidden.status).toBe(403);
    await expect(forbidden.json()).resolves.toMatchObject({
      error: { message: 'forbidden: admin access required to invite' },
    });

    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'already a member of this organization' },
    });
    const member = await POST(req({ email: 'new@x.com', role: 'staff' }));
    expect(member.status).toBe(400);
    await expect(member.json()).resolves.toMatchObject({
      error: { message: 'already a member of this organization' },
    });
  });

  it('hides an unexpected RPC failure behind the generic 500', async () => {
    sessionMock.mockResolvedValue({
      userId: 'u-1',
      organizationId: 'o-1',
      organizationName: 'Org',
      role: 'manager',
    });
    rpcMock.mockResolvedValue({
      data: null,
      error: { message: 'duplicate key value violates unique constraint "invitations_pending"' },
    });
    const res = await POST(req({ email: 'new@x.com', role: 'staff' }));
    expect(res.status).toBe(500);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).not.toMatch(/duplicate key/);
  });

  // Privilege-escalation guard (PM-316): no one can grant a role above their own
  // authority — 'owner' isn't an invitable role, so even an owner can't mint one
  // through the invite path. Rejected by the schema before the RPC is touched.
  it('rejects an invite at the owner role', async () => {
    sessionMock.mockResolvedValue({
      userId: 'u-1',
      organizationId: 'o-1',
      organizationName: 'Org',
      role: 'owner',
    });
    const res = await POST(req({ email: 'new@x.com', role: 'owner' }));
    expect(res.status).toBe(422);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  const MEMBER_ID = '11111111-1111-4111-8111-111111111111';
  const SELF_ID = '22222222-2222-4222-8222-222222222222';

  it('lets a manager change another member’s role', async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'manager' });
    const res = await PATCH(req({ user_id: MEMBER_ID, role: 'manager' }));
    expect(res.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({ role: 'manager' });
  });

  it('forbids staff from managing the team', async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'staff' });
    const res = await PATCH(req({ user_id: MEMBER_ID, role: 'manager' }));
    expect(res.status).toBe(403);
  });

  it('blocks an admin from dropping themselves to staff (self-lockout)', async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'manager' });
    const res = await PATCH(req({ user_id: SELF_ID, role: 'staff' }));
    expect(res.status).toBe(400);
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('blocks an admin from removing themselves (self-lockout, remove branch)', async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'manager' });
    const res = await PATCH(req({ user_id: SELF_ID, remove: true }));
    expect(res.status).toBe(400);
    expect(rpcMock).not.toHaveBeenCalled();
  });

  // The behavior that actually changed: an admin may now move their OWN role
  // between owner/manager (old guard blocked anything !== 'owner'). Only →staff
  // is blocked. This case fails if the guard is reverted to `role !== 'owner'`.
  it('lets an admin change their own role owner⇄manager', async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'owner' });
    const res = await PATCH(req({ user_id: SELF_ID, role: 'manager' }));
    expect(res.status).toBe(200);
    expect(updateMock).toHaveBeenCalledWith({ role: 'manager' });
  });

  // A role update that matches zero rows (RLS denial / cross-org) must be a real
  // failure, not a silently-successful `ok` the UI would toast as done.
  it('returns 403 when the role update affects no rows', async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'manager' });
    updateState.rows = [];
    const res = await PATCH(req({ user_id: MEMBER_ID, role: 'manager' }));
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toMatchObject({
      error: { message: 'That change was not applied — you may not have access to this member.' },
    });
  });

  it('removes a member through the gated RPC', async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'manager' });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await PATCH(req({ user_id: MEMBER_ID, remove: true }));
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('remove_member', { p_user: MEMBER_ID });
  });

  // The Settings page maps on the RPC's own wording ("forbidden", "cannot remove
  // yourself"), so the message reaches it verbatim with the status it always had.
  it("returns the remove RPC's refusal verbatim: forbidden as 403, cannot-remove-yourself as 400", async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'manager' });
    rpcMock.mockResolvedValueOnce({
      data: null,
      error: { message: 'forbidden: admin access required to remove members' },
    });
    const forbidden = await PATCH(req({ user_id: MEMBER_ID, remove: true }));
    expect(forbidden.status).toBe(403);
    await expect(forbidden.json()).resolves.toMatchObject({
      error: { message: 'forbidden: admin access required to remove members' },
    });

    rpcMock.mockResolvedValueOnce({ data: null, error: { message: 'cannot remove yourself' } });
    const self = await PATCH(req({ user_id: MEMBER_ID, remove: true }));
    expect(self.status).toBe(400);
    await expect(self.json()).resolves.toMatchObject({
      error: { message: 'cannot remove yourself' },
    });
  });

  // An RPC failure without a refusal prefix is an unexpected fault, not a
  // "no": like the invite path it is hidden behind the generic 500 (before the
  // seam was extracted, the raw driver text went to the page as a 400).
  it('hides an unexpected remove/revoke RPC failure behind the generic 500', async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'manager' });
    rpcMock.mockResolvedValue({
      data: null,
      error: { message: 'canceling statement due to statement timeout' },
    });
    for (const change of [{ user_id: MEMBER_ID, remove: true }, { revoke_token: MEMBER_ID }]) {
      const res = await PATCH(req(change));
      expect(res.status).toBe(500);
      const body = (await res.json()) as { error: { message: string } };
      expect(body.error.message).not.toMatch(/statement timeout/);
    }
  });

  it('revokes a pending invitation by token through the gated RPC', async () => {
    sessionMock.mockResolvedValue({ userId: SELF_ID, organizationId: 'o-1', role: 'manager' });
    rpcMock.mockResolvedValue({ data: null, error: null });
    const res = await PATCH(req({ revoke_token: MEMBER_ID }));
    expect(res.status).toBe(200);
    expect(rpcMock).toHaveBeenCalledWith('revoke_invitation', { p_token: MEMBER_ID });
  });
});
