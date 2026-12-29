import type { NextRequest } from 'next/server';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  session: vi.fn(),
  context: vi.fn(),
  client: vi.fn(),
  limit: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.session }));
vi.mock('@/lib/billing/context-load', () => ({ loadBillingContext: mocks.context }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.client }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.limit,
  rateLimiters: { standard: {} },
}));
import { GET } from '../route';

function request(query = '', version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`https://example.test/api/mobile/billing${query}`, {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}
beforeEach(() => {
  vi.clearAllMocks();
  mocks.session.mockResolvedValue({
    userId: 'manager-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  mocks.client.mockResolvedValue({ scoped: true });
  mocks.limit.mockResolvedValue(null);
  mocks.context.mockResolvedValue({
    currentCount: 3,
    plan: 'pro',
    extraCameras: 2,
    monthlyUsd: 700,
    billingStatus: 'past_due',
    trialEndsAt: '2026-01-01T00:00:00Z',
    hasPaymentMethod: true,
    hasStripeCustomer: true,
    subscriptionId: 'private-subscription',
  });
});

describe('GET /api/mobile/billing', () => {
  it('authenticates, versions and authorizes before billing reads', async () => {
    mocks.session.mockResolvedValueOnce(null);
    expect((await GET(request('', '0'))).status).toBe(401);
    expect((await GET(request('', '0'))).status).toBe(409);
    mocks.session.mockResolvedValueOnce({
      userId: 'staff',
      organizationId: 'org-1',
      role: 'staff',
    });
    expect((await GET(request('?details=1'))).status).toBe(403);
    expect(mocks.context).not.toHaveBeenCalled();
  });

  it('uses only session scope and returns opted-in fields at the existing version', async () => {
    const response = await GET(request('?details=1&organizationId=foreign'));
    expect(response.status).toBe(200);
    expect(mocks.context).toHaveBeenCalledWith({ scoped: true }, 'org-1');
    const body: unknown = await response.json();
    expect(body).toMatchObject({
      ok: true,
      data: {
        status: 'past_due',
        action: { kind: 'portal', label: 'Manage payment method' },
        details: { plan: 'pro', extraCameras: 2, includedCameras: 1, planChangeAllowed: false },
      },
    });
    expect(JSON.stringify(body)).not.toContain('private-subscription');
  });

  it('preserves legacy keys and rejects invalid opt-in before loading data', async () => {
    const response = await GET(request());
    const body = (await response.json()) as { data: unknown };
    expect(body.data).not.toHaveProperty('details');
    mocks.context.mockClear();
    expect((await GET(request('?details=true'))).status).toBe(422);
    expect(mocks.context).not.toHaveBeenCalled();
  });

  it('honors rate limits and surfaces unavailable billing without fake defaults', async () => {
    mocks.limit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(mocks.context).not.toHaveBeenCalled();
    mocks.context.mockRejectedValueOnce(new Error('database unavailable'));
    expect((await GET(request('?details=1'))).status).toBe(500);
  });
});
