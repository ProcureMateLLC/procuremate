import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  loadMobileReports: vi.fn(),
  checkRateLimit: vi.fn(),
  loadBillingPlan: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/plans-load', () => ({ loadBillingPlan: mocks.loadBillingPlan }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/reports-load', () => ({
  loadMobileReports: mocks.loadMobileReports,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/reports', {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'staff',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileReports.mockResolvedValue({ summary: 'Healthy', cards: [] });
  mocks.loadBillingPlan.mockResolvedValue({ plan: 'pro' });
});

describe('GET /api/mobile/reports', () => {
  it('returns only inventory usage for Starter, including a Pro upgrade explanation', async () => {
    mocks.loadBillingPlan.mockResolvedValue({ plan: 'starter' });
    mocks.loadMobileReports.mockResolvedValue({
      summary: 'Saved $100 with a cheaper vendor',
      cards: [{ key: 'usage' }, { key: 'spend' }, { key: 'suppliers' }, { key: 'savings' }],
    });
    const response = await GET(request());
    expect(response.status).toBe(200);
    const body = (await response.json()) as { data: { summary: string; cards: { key: string }[] } };
    expect(body.data.summary).toContain('Upgrade to Pro');
    expect(body.data.cards).toEqual([{ key: 'usage' }]);
  });

  it('does not load reports when the plan cannot be verified', async () => {
    mocks.loadBillingPlan.mockRejectedValueOnce(new Error('database host'));
    expect((await GET(request())).status).toBe(500);
    expect(mocks.loadMobileReports).not.toHaveBeenCalled();
  });
  it('authenticates and versions before rate limiting or reads', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('0'))).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValue({
      userId: 'user-1',
      organizationId: 'org-1',
      role: 'staff',
    });
    expect((await GET(request('0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('allows staff reads and passes only the session organization to the loader', async () => {
    expect((await GET(request())).status).toBe(200);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiter, 'user-1');
    expect(mocks.loadMobileReports).toHaveBeenCalledWith(client, 'org-1');
  });

  it('honors rate limiting and sanitizes loader failures', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValue(null);
    mocks.loadMobileReports.mockRejectedValueOnce(new Error('database host'));
    const response = await GET(request());
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
