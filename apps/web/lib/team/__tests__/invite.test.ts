import { describe, it, expect, vi, beforeEach } from 'vitest';
import { inviteTeammate } from '../invite';
import type { SessionContext } from '@/lib/auth/session';
import { ToolError } from '@/lib/chat/sanitize';

vi.mock('@/lib/audit/log', () => ({ audit: vi.fn().mockResolvedValue(undefined) }));
vi.mock('@/lib/email/resend', () => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/email/templates', () => ({
  inviteEmail: vi.fn(() => ({ subject: 'Invited', html: '<p>hi</p>', text: 'hi' })),
}));

import { audit } from '@/lib/audit/log';
import { sendEmail } from '@/lib/email/resend';
import { inviteEmail } from '@/lib/email/templates';

const session: SessionContext = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'owner',
};

function sbWithRpc(result: { data: string | null; error: { message: string } | null }) {
  return { rpc: vi.fn().mockResolvedValue(result) } as unknown as Parameters<
    typeof inviteTeammate
  >[0];
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(sendEmail).mockResolvedValue({ ok: true, id: 'e-1', delivered: 1 });
});

describe('inviteTeammate', () => {
  it('creates the invitation, mails the accept link under a token-keyed idempotency key, and audits it', async () => {
    const sb = sbWithRpc({ data: 'tok-1', error: null });
    const r = await inviteTeammate(sb, session, {
      email: 'new@acme.test',
      role: 'staff',
      origin: 'https://app.test',
    });
    expect(r).toEqual({
      emailSent: true,
      suppressed: false,
      acceptUrl: 'https://app.test/invite/accept?token=tok-1',
    });
    expect(sb.rpc).toHaveBeenCalledWith('create_invitation', {
      p_email: 'new@acme.test',
      p_role: 'staff',
    });
    expect(inviteEmail).toHaveBeenCalledWith({
      organizationName: 'Acme',
      inviterName: null,
      acceptUrl: 'https://app.test/invite/accept?token=tok-1',
      appUrl: 'https://app.test',
    });
    expect(sendEmail).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'new@acme.test', idempotencyKey: 'team-invite/tok-1' }),
    );
    expect(audit).toHaveBeenCalledWith(session, 'team_member_invited', {
      target_type: 'invitation',
      target_id: 'tok-1',
      metadata: { email: 'new@acme.test', role: 'staff', email_sent: true },
    });
  });

  // The Settings page shows the RPC's own wording ("already a member…",
  // "forbidden: …"), so it travels as the error's detail rather than collapsing
  // to a category.
  it("surfaces the RPC's refusal as an invalid-input ToolError with its message", async () => {
    const sb = sbWithRpc({
      data: null,
      error: { message: 'already a member of this organization' },
    });
    await expect(
      inviteTeammate(sb, session, {
        email: 'alex@acme.test',
        role: 'staff',
        origin: 'https://app.test',
      }),
    ).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'already a member of this organization',
    });
    expect(sendEmail).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it("categorises the RPC's forbidden refusal as permission denied, wording intact", async () => {
    const sb = sbWithRpc({
      data: null,
      error: { message: 'forbidden: admin access required to invite' },
    });
    await expect(
      inviteTeammate(sb, session, {
        email: 'alex@acme.test',
        role: 'staff',
        origin: 'https://app.test',
      }),
    ).rejects.toMatchObject({
      name: 'ToolError',
      category: 'permission denied',
      detail: 'forbidden: admin access required to invite',
    });
  });

  // Only the RPC's own refusals are safe to print: the chat receipt shows a
  // ToolError's detail verbatim, so a driver message must stay a plain Error
  // and collapse to a category.
  it('leaves an unexpected RPC failure as a plain Error, never a ToolError', async () => {
    const sb = sbWithRpc({
      data: null,
      error: { message: 'duplicate key value violates unique constraint "invitations_pending"' },
    });
    const attempt = inviteTeammate(sb, session, {
      email: 'alex@acme.test',
      role: 'staff',
      origin: 'https://app.test',
    });
    await expect(attempt).rejects.not.toBeInstanceOf(ToolError);
    await expect(attempt).rejects.toThrow('duplicate key');
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('reports a suppressed address as not sent, with the link to share instead', async () => {
    vi.mocked(sendEmail).mockResolvedValueOnce({ ok: false, suppressed: true, delivered: 0 });
    const sb = sbWithRpc({ data: 'tok-2', error: null });
    const r = await inviteTeammate(sb, session, {
      email: 'bounced@acme.test',
      role: 'manager',
      origin: 'https://app.test',
    });
    expect(r).toMatchObject({
      emailSent: false,
      suppressed: true,
      acceptUrl: 'https://app.test/invite/accept?token=tok-2',
    });
    expect(audit).toHaveBeenCalledWith(
      session,
      'team_member_invited',
      expect.objectContaining({ metadata: expect.objectContaining({ email_sent: false }) }),
    );
  });
});
