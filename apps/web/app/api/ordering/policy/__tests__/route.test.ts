import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { automaticPolicyFixture } from '@/lib/ordering/__tests__/automatic-policy-fixture';
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  assertSameOrigin: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  requireRestockAccess: vi.fn(),
  loadAutomaticPolicy: vi.fn(),
  mutateAutomaticPolicy: vi.fn(),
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
vi.mock('@/lib/ordering/automatic-policy-load', () => ({
  loadAutomaticPolicy: mocks.loadAutomaticPolicy,
  mutateAutomaticPolicy: mocks.mutateAutomaticPolicy,
}));
import { GET, POST } from '../route';
const enable = { action: 'enable', expectedRevision: 1, mode: 'automatic', consent: true };
const request = (body: unknown = enable) =>
  new NextRequest('https://test/api/ordering/policy', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user', organizationId: 'org', role: 'owner' });
  mocks.createClient.mockResolvedValue({});
  mocks.loadAutomaticPolicy.mockResolvedValue(null);
  mocks.mutateAutomaticPolicy.mockResolvedValue({ policy: automaticPolicyFixture(), error: null });
});
describe('policy route: no execution imports or calls', () => {
  it('uses only authenticated tenant storage and keeps missing policy off', async () => {
    expect(await (await GET()).json()).toEqual({ ok: true, data: { policy: null } });
    expect(mocks.loadAutomaticPolicy).toHaveBeenCalledWith({}, 'org');
    expect((await POST(request())).status).toBe(200);
    expect(mocks.mutateAutomaticPolicy).toHaveBeenCalledWith({}, 'org', enable);
  });
  it('rejects unauthenticated and staff before storage access', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await GET()).status).toBe(401);
    expect((await POST(request())).status).toBe(401);
    mocks.getSession.mockResolvedValue({ role: 'staff' });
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
    expect(mocks.mutateAutomaticPolicy).not.toHaveBeenCalled();
  });
  it('pause remains available after billing or preview access is revoked, with auth/CSRF/rate limit intact', async () => {
    mocks.requireUnlockedWorkspace.mockReturnValue(new Response(null, { status: 402 }));
    mocks.requireRestockAccess.mockReturnValue(new Response(null, { status: 403 }));
    expect((await POST(request({ action: 'pause', expectedRevision: 2 }))).status).toBe(200);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
    expect(mocks.requireRestockAccess).not.toHaveBeenCalled();
    expect(mocks.assertSameOrigin).toHaveBeenCalled();
    expect(mocks.checkRateLimit).toHaveBeenCalled();
  });
  it('bounds body, rejects missing consent, authority fields and invalid JSON', async () => {
    expect((await POST(request({ ...enable, consent: false }))).status).toBe(422);
    expect((await POST(request({ ...enable, organizationId: 'other' }))).status).toBe(422);
    expect((await POST(request({ junk: 'x'.repeat(70001) }))).status).toBe(413);
    expect(
      (
        await POST(
          new NextRequest('https://test/api/ordering/policy', { method: 'POST', body: '{' }),
        )
      ).status,
    ).toBe(422);
    expect(mocks.mutateAutomaticPolicy).not.toHaveBeenCalled();
  });
  it.each([
    ['PT409', 409],
    ['40001', 409],
    ['42501', 403],
    ['22023', 422],
    ['unknown', 500],
  ] as const)('preserves %s without leaking SQL/provider details', async (code, status) => {
    mocks.mutateAutomaticPolicy.mockResolvedValue({ error: { code, message: 'private details' } });
    const response = await POST(request());
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain('private details');
  });
});
