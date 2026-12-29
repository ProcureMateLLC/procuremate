import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  requireRestockAccess: vi.fn(),
  assertSameOrigin: vi.fn(),
  loadPurchaseReview: vi.fn(),
  writePurchaseReview: vi.fn(),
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
vi.mock('@/lib/invoices/purchase-review-load', () => ({
  loadPurchaseReview: mocks.loadPurchaseReview,
  writePurchaseReview: mocks.writePurchaseReview,
}));
import { GET, POST } from '../route';
const request = (method = 'GET', body: unknown = {}) =>
  new NextRequest('https://test/api/buy/purchase-review', {
    method,
    headers: { 'content-type': 'application/json' },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}),
  });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user', organizationId: 'org', role: 'owner' });
  mocks.createClient.mockResolvedValue({});
  for (const gate of [
    mocks.checkRateLimit,
    mocks.requireUnlockedWorkspace,
    mocks.requireRestockAccess,
    mocks.assertSameOrigin,
  ])
    gate.mockReturnValue(null);
  mocks.loadPurchaseReview.mockResolvedValue({ ok: true, data: { reviews: [], next: null } });
  mocks.writePurchaseReview.mockResolvedValue({ ok: true, data: { state: 'pending' } });
});
describe('purchase review route', () => {
  it('requires login and owner/manager for reads and writes', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await GET(request())).status).toBe(401);
    expect((await POST(request('POST'))).status).toBe(401);
    mocks.getSession.mockResolvedValue({ role: 'staff' });
    expect((await GET(request())).status).toBe(403);
    expect((await POST(request('POST'))).status).toBe(403);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
  it.each([
    'checkRateLimit',
    'requireUnlockedWorkspace',
    'requireRestockAccess',
    'assertSameOrigin',
  ] as const)('honors %s before mutation', async (gate) => {
    mocks[gate].mockReturnValue(new Response(null, { status: 403 }));
    expect((await POST(request('POST'))).status).toBe(403);
    expect(mocks.writePurchaseReview).not.toHaveBeenCalled();
  });
  it('does not cache private invoice drafts', async () => {
    const response = await GET(request());
    expect(response.headers.get('cache-control')).toBe('private, no-store');
    expect(mocks.loadPurchaseReview).toHaveBeenCalledWith({}, {});
  });
  it('uses server session tenant/user and bounds requests', async () => {
    expect((await POST(request('POST', { action: 'save' }))).status).toBe(200);
    expect(mocks.writePurchaseReview).toHaveBeenCalledWith({}, 'org', 'user', { action: 'save' });
    vi.clearAllMocks();
    expect((await POST(request('POST', { oversized: 'x'.repeat(1_000_001) }))).status).toBe(413);
    expect(mocks.writePurchaseReview).not.toHaveBeenCalled();
  });
  it('preserves write conflicts and never returns saved on a failed commit', async () => {
    mocks.writePurchaseReview.mockResolvedValue({
      ok: false,
      response: new Response(null, { status: 409 }),
    });
    expect((await POST(request('POST'))).status).toBe(409);
    mocks.writePurchaseReview.mockRejectedValue(new Error('sensitive detail'));
    const response = await POST(request('POST'));
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('sensitive detail');
  });
});
