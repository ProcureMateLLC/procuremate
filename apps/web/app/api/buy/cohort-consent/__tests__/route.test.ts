import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { COHORT_POLICY } from '@/lib/buy/cohort';
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  assertSameOrigin: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  requireRestockAccess: vi.fn(),
  loadCohortConsent: vi.fn(),
  mutateCohortConsent: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: mocks.assertSameOrigin }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: mocks.requireRestockAccess,
}));
vi.mock('@/lib/buy/cohort-load', () => ({
  loadCohortConsent: mocks.loadCohortConsent,
  mutateCohortConsent: mocks.mutateCohortConsent,
}));
import { GET, POST } from '../route';
const enable = {
  action: 'opt_in',
  expectedRevision: 1,
  policyVersion: COHORT_POLICY,
  consent: true,
};
const request = (body: unknown = enable) =>
  new NextRequest('https://test/api/buy/cohort-consent', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user', organizationId: 'org', role: 'owner' });
  mocks.createClient.mockResolvedValue({});
  mocks.loadCohortConsent.mockResolvedValue(null);
  mocks.mutateCohortConsent.mockResolvedValue({ consent: null, error: null });
});
describe('policy route: no execution imports or calls', () => {
  it('uses only authenticated tenant storage and keeps missing policy off', async () => {
    expect(await (await GET()).json()).toEqual({ ok: true, data: { consent: null } });
    expect(mocks.loadCohortConsent).toHaveBeenCalledWith({}, 'org');
    expect((await POST(request())).status).toBe(200);
    expect(mocks.mutateCohortConsent).toHaveBeenCalledWith({}, 'org', enable);
  });
  it('rejects unauthenticated and managers before storage access', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect((await POST(request())).status).toBe(401);
    mocks.getSession.mockResolvedValue({ role: 'manager' });
    expect((await GET()).status).toBe(403);
    expect((await POST(request())).status).toBe(403);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
  it.each([
    'assertSameOrigin',
    'checkRateLimit',
    'requireUnlockedWorkspace',
    'requireRestockAccess',
  ] as const)('honors %s on enable', async (gate) => {
    const refused = new Response(null, { status: 403 });
    mocks[gate].mockReturnValue(refused);
    expect(await POST(request())).toBe(refused);
    expect(mocks.mutateCohortConsent).not.toHaveBeenCalled();
  });
  it('withdrawal remains available after billing or preview access is revoked, with auth/CSRF/rate limit intact', async () => {
    mocks.requireUnlockedWorkspace.mockReturnValue(new Response(null, { status: 402 }));
    mocks.requireRestockAccess.mockReturnValue(new Response(null, { status: 403 }));
    expect((await POST(request({ action: 'withdraw' }))).status).toBe(200);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(mocks.requireRestockAccess).not.toHaveBeenCalled();
    expect(mocks.assertSameOrigin).toHaveBeenCalled();
    expect(mocks.checkRateLimit).toHaveBeenCalled();
  });
  it('bounds body, rejects missing consent, authority fields and invalid JSON', async () => {
    expect((await POST(request({ ...enable, consent: false }))).status).toBe(422);
    expect((await POST(request({ ...enable, organizationId: 'other' }))).status).toBe(422);
    expect((await POST(request({ junk: 'x'.repeat(1025) }))).status).toBe(413);
    expect(
      (
        await POST(
          new NextRequest('https://test/api/buy/cohort-consent', { method: 'POST', body: '{' }),
        )
      ).status,
    ).toBe(422);
    expect(mocks.mutateCohortConsent).not.toHaveBeenCalled();
  });
  it.each([
    ['PT409', 409],
    ['40001', 409],
    ['42501', 403],
    ['22023', 422],
    ['unknown', 500],
  ] as const)('preserves %s without leaking SQL/provider details', async (code, status) => {
    mocks.mutateCohortConsent.mockResolvedValue({ error: { code, message: 'private details' } });
    const response = await POST(request());
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain('private details');
  });
});
