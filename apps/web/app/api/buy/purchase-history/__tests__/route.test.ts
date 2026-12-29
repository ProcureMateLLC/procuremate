import { beforeEach, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  requireRestockAccess: vi.fn(),
  assertSameOrigin: vi.fn(),
  loadPurchaseHistory: vi.fn(),
  processPurchaseHistory: vi.fn(),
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
vi.mock('@/lib/purchasing/purchase-history-load', () => ({
  loadPurchaseHistory: mocks.loadPurchaseHistory,
  processPurchaseHistory: mocks.processPurchaseHistory,
}));
import { GET, POST } from '../route';
const request = (method = 'GET', body: unknown = {}) =>
  new NextRequest('https://test/api/buy/purchase-history', {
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
  mocks.loadPurchaseHistory.mockResolvedValue({ ok: true, data: { mode: 'dry_run' } });
  mocks.processPurchaseHistory.mockResolvedValue({ ok: true, data: { processedCount: 2 } });
});
describe('history review API', () => {
  it('defaults GET to the read-only service and never invokes processing', async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(mocks.loadPurchaseHistory).toHaveBeenCalledExactlyOnceWith({}, {});
    expect(mocks.processPurchaseHistory).not.toHaveBeenCalled();
  });
  it('requires a session and owner/manager before any data access', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await GET(request())).status).toBe(401);
    expect((await POST(request('POST'))).status).toBe(401);
    mocks.getSession.mockResolvedValue({ userId: 'staff', role: 'staff' });
    expect((await GET(request())).status).toBe(403);
    expect((await POST(request('POST'))).status).toBe(403);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
  it.each([
    'checkRateLimit',
    'requireUnlockedWorkspace',
    'requireRestockAccess',
    'assertSameOrigin',
  ] as const)('honors %s before processing', async (gate) => {
    const refusal = new Response(null, { status: 403 });
    mocks[gate].mockReturnValue(refusal);
    expect(await POST(request('POST'))).toBe(refusal);
    expect(mocks.processPurchaseHistory).not.toHaveBeenCalled();
  });
  it('gates preview reads and bounds processing requests', async () => {
    mocks.requireRestockAccess.mockReturnValue(new Response(null, { status: 403 }));
    expect((await GET(request())).status).toBe(403);
    mocks.requireRestockAccess.mockReturnValue(null);
    expect((await POST(request('POST', { oversized: 'x'.repeat(4097) }))).status).toBe(413);
    expect(mocks.processPurchaseHistory).not.toHaveBeenCalled();
  });
  it('returns the processing receipt and preserves domain errors', async () => {
    expect((await POST(request('POST', { action: 'start' }))).status).toBe(200);
    expect(mocks.processPurchaseHistory).toHaveBeenCalledExactlyOnceWith({}, { action: 'start' });
    mocks.processPurchaseHistory.mockResolvedValue({
      ok: false,
      response: new Response(null, { status: 409 }),
    });
    expect((await POST(request('POST'))).status).toBe(409);
    mocks.loadPurchaseHistory.mockResolvedValue({
      ok: false,
      response: new Response(null, { status: 404 }),
    });
    expect((await GET(request())).status).toBe(404);
  });
  it('returns unavailable on failed or malformed results, not zero totals', async () => {
    mocks.loadPurchaseHistory.mockRejectedValue(new Error('sensitive internal detail'));
    const response = await GET(request());
    expect(response.status).toBe(500);
    expect(await response.text()).not.toContain('sensitive internal detail');
  });
});
