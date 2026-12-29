import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  invite: vi.fn(),
  teamUpdate: vi.fn(),
  orgUpdate: vi.fn(),
  checkout: vi.fn(),
  portal: vi.fn(),
  members: vi.fn(),
  invitations: vi.fn(),
  client: vi.fn(),
  limit: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/app/api/team/route', () => ({ POST: mocks.invite, PATCH: mocks.teamUpdate }));
vi.mock('@/app/api/org/route', () => ({ PATCH: mocks.orgUpdate }));
vi.mock('@/app/api/stripe/checkout/route', () => ({ POST: mocks.checkout }));
vi.mock('@/app/api/stripe/portal/route', () => ({ POST: mocks.portal }));
vi.mock('@/lib/team/members-load', () => ({ loadTeamMembers: mocks.members }));
vi.mock('@/lib/team/invitations-load', () => ({ loadPendingInvites: mocks.invitations }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.client }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.limit,
  rateLimiters: { standard: {} },
}));

import { GET as teamRead, POST as invite, PATCH as updateTeam } from '@/app/api/mobile/team/route';
import { PATCH as updateRules } from '@/app/api/mobile/notification-rules/route';
import { POST as checkout } from '@/app/api/mobile/billing/checkout/route';
import { POST as portal } from '@/app/api/mobile/billing/portal/route';

function request(body: unknown = {}, version = String(MOBILE_API_VERSION)) {
  return new Request('https://www.procuremateai.com/api/mobile/team', {
    method: 'POST',
    headers: { 'X-ProcureMate-Mobile-Version': version, 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  }) as NextRequest;
}
const rules = {
  notify_low_stock: true,
  notify_camera_offline: true,
  notify_review_queue: false,
  notify_daily_summary: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'manager' });
  mocks.limit.mockResolvedValue(null);
  mocks.client.mockResolvedValue({});
  mocks.members.mockResolvedValue([]);
  mocks.invitations.mockResolvedValue([]);
  for (const handler of [mocks.invite, mocks.teamUpdate, mocks.checkout, mocks.portal])
    handler.mockImplementation(() => Promise.resolve(Response.json({ ok: true, data: {} })));
  mocks.orgUpdate.mockImplementation(() =>
    Promise.resolve(
      Response.json({ ok: true, data: { ...rules, stripe_customer_id: 'not-for-mobile' } }),
    ),
  );
});

describe('native administration adapters', () => {
  it.each([teamRead, invite, updateTeam, updateRules, checkout, portal])(
    'checks authentication before processing incompatible requests',
    async (handler) => {
      mocks.session.mockResolvedValue(null);
      expect((await handler(request({}, '0'))).status).toBe(401);
      expect(mocks.invite).not.toHaveBeenCalled();
      expect(mocks.orgUpdate).not.toHaveBeenCalled();
    },
  );
  it.each([invite, updateTeam, updateRules, checkout, portal])(
    'rejects incompatible writes before delegating',
    async (handler) => {
      expect((await handler(request({}, '0'))).status).toBe(409);
      expect(mocks.invite).not.toHaveBeenCalled();
      expect(mocks.orgUpdate).not.toHaveBeenCalled();
      expect(mocks.checkout).not.toHaveBeenCalled();
    },
  );
  it('reads team data from the session org and never exposes invitations to staff', async () => {
    await teamRead(request());
    expect(mocks.members).toHaveBeenCalledWith({}, 'org-1');
    expect(mocks.invitations).toHaveBeenCalledWith({}, 'org-1');
    mocks.session.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'staff' });
    expect((await teamRead(request())).status).toBe(403);
    expect(mocks.invitations).toHaveBeenCalledTimes(1);
  });
  it('passes invites and member changes to the existing permission/RPC handlers', async () => {
    const input = request({ email: 'alex@example.com', role: 'staff' });
    await invite(input);
    expect(mocks.invite).toHaveBeenCalledWith(input);
    const change = request({ user_id: 'user-2', remove: true });
    await updateTeam(change);
    expect(mocks.teamUpdate).toHaveBeenCalledWith(change);
  });
  it('limits notification writes and responses to the actual notification preferences', async () => {
    expect((await updateRules(request({ ...rules, name: 'Other org name' }))).status).toBe(422);
    expect(mocks.orgUpdate).not.toHaveBeenCalled();
    const input = request(rules);
    const response = await updateRules(input);
    expect(mocks.orgUpdate).toHaveBeenCalledWith(input);
    await expect(response.json()).resolves.toEqual({ ok: true, data: rules });
  });
  it('requires explicit consent and hosted checkout before delegating to Stripe', async () => {
    expect((await checkout(request({ mode: 'hosted', acceptedDisclosure: false }))).status).toBe(
      422,
    );
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect((await checkout(request({ mode: 'hosted', acceptedDisclosure: true }))).status).toBe(
      422,
    );
    expect(mocks.checkout).not.toHaveBeenCalled();
    const input = request({
      mode: 'hosted',
      acceptedDisclosure: true,
      plan: 'pro',
      extraCameras: 2,
      disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
    });
    await checkout(input);
    expect(mocks.checkout).toHaveBeenCalledWith(input);
  });

  it('rejects obsolete disclosure consent instead of substituting current terms', async () => {
    expect(
      (
        await checkout(
          request({
            mode: 'hosted',
            acceptedDisclosure: true,
            plan: 'starter',
            extraCameras: 0,
            disclosureVersion: 'old-copy',
          }),
        )
      ).status,
    ).toBe(422);
    expect(mocks.checkout).not.toHaveBeenCalled();
  });
});
