import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireRestockAccess: vi.fn(),
  loadPurchaseReviewSource: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: mocks.requireRestockAccess,
}));
vi.mock('@/lib/invoices/purchase-review-load', () => ({
  loadPurchaseReviewSource: mocks.loadPurchaseReviewSource,
}));
import { GET } from '../route';
const request = new NextRequest('https://test/api/buy/purchase-review/source?id=fixture');
beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ role: 'owner', userId: 'user', organizationId: 'org' });
  mocks.createClient.mockResolvedValue({});
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireRestockAccess.mockResolvedValue(null);
  mocks.loadPurchaseReviewSource.mockResolvedValue(new Response('fixture'));
});
it('requires owner session before accessing invoice source', async () => {
  mocks.getSession.mockResolvedValue(null);
  expect((await GET(request)).status).toBe(401);
  mocks.getSession.mockResolvedValue({ role: 'staff' });
  expect((await GET(request)).status).toBe(403);
  expect(mocks.loadPurchaseReviewSource).not.toHaveBeenCalled();
});
it.each(['checkRateLimit', 'requireRestockAccess'] as const)(
  'honors %s before source download',
  async (gate) => {
    mocks[gate].mockResolvedValue(new Response(null, { status: 403 }));
    expect((await GET(request)).status).toBe(403);
    expect(mocks.loadPurchaseReviewSource).not.toHaveBeenCalled();
  },
);
it('uses tenant from server and propagates missing source status', async () => {
  mocks.loadPurchaseReviewSource.mockResolvedValue(new Response(null, { status: 404 }));
  expect((await GET(request)).status).toBe(404);
  expect(mocks.loadPurchaseReviewSource).toHaveBeenCalledWith({}, 'org', 'fixture');
});
