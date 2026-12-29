import { beforeEach, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
vi.mock('@/lib/ordering/config', () => ({ catalogueEnabled: () => true }));
const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  load: vi.fn(),
  csrf: vi.fn(),
  locked: vi.fn(),
  rate: vi.fn(),
  gate: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve('authenticated-client'),
}));
vi.mock('@/lib/pricing/price-analysis-load', () => ({ loadPriceAnalysis: mocks.load }));
vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: mocks.csrf }));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: mocks.locked }));
vi.mock('@/lib/rate-limit', () => ({ checkRateLimit: mocks.rate, rateLimiters: { standard: {} } }));
vi.mock('@/lib/buy/restock-preview-access', () => ({ requireRestockAccess: mocks.gate }));
import { GET, POST } from '../[id]/price-analysis/route';
const id = '3de1a3ae-4e96-46ec-9522-e03309da64be';
const params = { params: Promise.resolve({ id }) };
const request = (method = 'GET', query = '') =>
  new NextRequest(`http://localhost/api/inventory/${id}/price-analysis${query}`, { method });
beforeEach(() => {
  vi.resetAllMocks();
  mocks.session.mockResolvedValue({ organizationId: 'org', userId: 'user', role: 'owner' });
  mocks.load.mockResolvedValue({ analysis: { customerAdvice: 'disabled' } });
  mocks.csrf.mockReturnValue(null);
  mocks.locked.mockResolvedValue(null);
  mocks.rate.mockResolvedValue(null);
  mocks.gate.mockResolvedValue(null);
});
it('GET is a private stored-only read with server-derived tenant and viewer', async () => {
  const result = await GET(request('GET', '?requiredUnits=13'), params);
  expect(result.status).toBe(200);
  expect(result.headers.get('cache-control')).toBe('private, no-store');
  expect(mocks.load).toHaveBeenCalledWith(
    'authenticated-client',
    'org',
    expect.objectContaining({
      itemId: id,
      refresh: false,
      requiredUnits: '13',
      viewer: { userId: 'user', role: 'owner' },
    }),
  );
});
it('refuses anonymous, wrong item and unknown query scope', async () => {
  mocks.session.mockResolvedValueOnce(null);
  expect((await GET(request(), params)).status).toBe(401);
  expect((await GET(request(), { params: Promise.resolve({ id: 'bad' }) })).status).toBe(404);
  expect((await GET(request('GET', '?organizationId=foreign'), params)).status).toBe(422);
  expect(mocks.load).not.toHaveBeenCalled();
});
it('POST requires a separate explicit, same-origin, unlocked non-staff request', async () => {
  mocks.csrf.mockReturnValueOnce(new Response(null, { status: 403 }));
  expect((await POST(request('POST'), params)).status).toBe(403);
  mocks.session.mockResolvedValueOnce({ organizationId: 'org', userId: 'staff', role: 'staff' });
  expect((await POST(request('POST'), params)).status).toBe(403);
  mocks.locked.mockResolvedValueOnce(new Response(null, { status: 402 }));
  expect((await POST(request('POST'), params)).status).toBe(402);
  expect(mocks.load).not.toHaveBeenCalled();
  expect((await POST(request('POST'), params)).status).toBe(200);
  expect(mocks.load).toHaveBeenCalledWith(
    'authenticated-client',
    'org',
    expect.objectContaining({ refresh: true }),
  );
});
