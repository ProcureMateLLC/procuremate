import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  requireRestockAccess: vi.fn(),
  assertSameOrigin: vi.fn(),
  rpc: vi.fn(),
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
import { POST } from '../route';
const input = { productId: '11111111-1111-4111-8111-111111111111', preference: 'pinned' };
const request = (body: unknown = input) =>
  new NextRequest('https://test/api/buy/repeat-preference', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user', organizationId: 'org', role: 'owner' });
  mocks.createClient.mockResolvedValue({ rpc: mocks.rpc });
  mocks.rpc.mockResolvedValue({ data: input, error: null });
  for (const gate of [
    mocks.checkRateLimit,
    mocks.requireUnlockedWorkspace,
    mocks.requireRestockAccess,
    mocks.assertSameOrigin,
  ])
    gate.mockReturnValue(null);
});
describe('repeat preference API', () => {
  it('uses database session identity and returns a validated receipt', async () => {
    expect((await POST(request())).status).toBe(200);
    expect(mocks.rpc).toHaveBeenCalledExactlyOnceWith('set_repeat_preference_v1', {
      p_product: input.productId,
      p_preference: 'pinned',
    });
  });
  it('authenticates and rejects staff before reading data', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await POST(request())).status).toBe(401);
    mocks.getSession.mockResolvedValue({ role: 'staff' });
    expect((await POST(request())).status).toBe(403);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
  it.each([
    'checkRateLimit',
    'requireUnlockedWorkspace',
    'requireRestockAccess',
    'assertSameOrigin',
  ] as const)('honors %s before any write', async (gate) => {
    const refusal = new Response(null, { status: 403 });
    mocks[gate].mockReturnValue(refusal);
    expect(await POST(request())).toBe(refusal);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('rejects forged tenant/user fields and bounds the body', async () => {
    expect((await POST(request({ ...input, organizationId: 'foreign' }))).status).toBe(422);
    expect((await POST(request({ oversized: 'x'.repeat(5000) }))).status).toBe(413);
    expect(mocks.rpc).not.toHaveBeenCalled();
  });
  it('keeps failed writes as errors with no internal database text', async () => {
    mocks.rpc.mockResolvedValue({
      data: null,
      error: { code: '42501', message: 'private database detail' },
    });
    const response = await POST(request());
    expect(response.status).toBe(403);
    expect(await response.text()).not.toContain('private database detail');
  });
});
