import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  loadMobileRecountPlan: vi.fn(),
}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
// Mocked only to prove the read never calls it: counting is staff work, and a
// locked workspace still gets to see which rooms need a count.
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/recount-load', () => ({
  loadMobileRecountPlan: mocks.loadMobileRecountPlan,
}));

import { GET } from '../route';

const plan = {
  generatedAt: '2026-09-02T12:00:00.000Z',
  rooms: [
    {
      id: '44444444-4444-4444-8444-444444444444',
      name: 'Supply',
      buildingName: 'Main',
      itemCount: 12,
      lastCountedAt: null,
      freshness: { tier: 'never', label: 'Never counted', sublabel: null },
      suggested: true,
    },
  ],
};

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('https://api.procuremate.ai/api/mobile/recount', {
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
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileRecountPlan.mockResolvedValue(plan);
});

describe('GET /api/mobile/recount', () => {
  it('serves the plan for the caller org, stamped with the server clock', async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: plan });
    expect(mocks.loadMobileRecountPlan).toHaveBeenCalledTimes(1);
    const [sb, organizationId, now] = mocks.loadMobileRecountPlan.mock.calls[0] as unknown[];
    expect(sb).toBe(client);
    expect(organizationId).toBe('org-1');
    expect(typeof now).toBe('string');
    expect(Number.isNaN(Date.parse(now as string))).toBe(false);
  });

  it('refuses an unauthenticated caller before checking the version', async () => {
    mocks.getSession.mockResolvedValue(null);

    const response = await GET(request('0'));

    expect(response.status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.loadMobileRecountPlan).not.toHaveBeenCalled();
  });

  it('refuses an out-of-date app before rate limiting', async () => {
    const response = await GET(request('0'));

    expect(response.status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.loadMobileRecountPlan).not.toHaveBeenCalled();
  });

  it('honours the rate limiter before reading anything', async () => {
    const limited = new Response(null, { status: 429 });
    mocks.checkRateLimit.mockResolvedValue(limited);

    const response = await GET(request());

    expect(response).toBe(limited);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith({}, 'user-1');
    expect(mocks.createClient).not.toHaveBeenCalled();
    expect(mocks.loadMobileRecountPlan).not.toHaveBeenCalled();
  });

  it('does not billing-guard a read', async () => {
    await GET(request());

    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();
  });

  it('answers a failed read with the error envelope', async () => {
    mocks.loadMobileRecountPlan.mockRejectedValue(new Error('freshness unavailable'));

    const response = await GET(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ ok: false });
  });
});
