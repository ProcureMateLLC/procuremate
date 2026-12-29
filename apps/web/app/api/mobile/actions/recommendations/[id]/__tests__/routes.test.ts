import { type NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  acceptRecommendation: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  dismissRecommendation: vi.fn(),
  getSession: vi.fn(),
  hasCapability: vi.fn(),
  markRecommendationPurchased: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn(), rpc: vi.fn() }));

vi.mock('@/lib/auth/capabilities', () => ({ hasCapability: mocks.hasCapability }));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
// Restock preview gate: pass-through here so this suite keeps testing the
// route. The guard's own behavior is covered in
// lib/buy/__tests__/restock-preview-access.test.ts, and that this seam still
// calls it is covered in app/api/__tests__/restock-gate-wiring.test.ts.
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: () => Promise.resolve(null),
}));
vi.mock('@/lib/recommendations/commands', async () => ({
  ...(await vi.importActual('@/lib/recommendations/commands')),
  acceptRecommendation: mocks.acceptRecommendation,
  dismissRecommendation: mocks.dismissRecommendation,
  markRecommendationPurchased: mocks.markRecommendationPurchased,
}));

import { POST as accept } from '../accept/route';
import { POST as dismiss } from '../dismiss/route';
import { POST as markPurchased } from '../mark-purchased/route';

const recommendationId = '11111111-1111-4111-8111-111111111111';
const organizationId = '22222222-2222-4222-8222-222222222222';
const context = { params: Promise.resolve({ id: recommendationId }) };

function request(
  body: unknown = {},
  version = String(MOBILE_API_VERSION),
  origin = 'https://attacker.example',
) {
  return new Request('https://api.procuremate.ai/api/mobile/actions/recommendations/id/action', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      origin,
      'X-ProcureMate-Mobile-Version': version,
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId,
    role: 'manager',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireUnlockedWorkspace.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.hasCapability.mockResolvedValue(true);
  mocks.acceptRecommendation.mockResolvedValue({ accepted: true });
  mocks.dismissRecommendation.mockResolvedValue({ dismissed: true });
  mocks.markRecommendationPurchased.mockResolvedValue({ purchased: true });
});

describe('mobile recommendation action authorization', () => {
  it('authenticates, versions, rate limits, bills, and capability-checks before executing', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await accept(request(), context)).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValueOnce({ userId: 'user-1', organizationId, role: 'manager' });
    expect((await accept(request({}, '0'), context)).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValueOnce({ userId: 'staff-1', organizationId, role: 'staff' });
    expect((await accept(request(), context)).status).toBe(403);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await accept(request(), context)).status).toBe(429);
    expect(mocks.requireUnlockedWorkspace).not.toHaveBeenCalled();

    mocks.requireUnlockedWorkspace.mockResolvedValueOnce(new Response(null, { status: 402 }));
    expect((await accept(request(), context)).status).toBe(402);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.requireUnlockedWorkspace.mockResolvedValue(null);
    mocks.hasCapability.mockResolvedValueOnce(false);
    expect((await accept(request(), context)).status).toBe(403);
    expect(mocks.acceptRecommendation).not.toHaveBeenCalled();
  });

  it('uses the source capabilities enforced by each recommendation command', async () => {
    await accept(request(), context);
    await dismiss(request(), context);
    await markPurchased(request(), context);

    expect(mocks.hasCapability).toHaveBeenNthCalledWith(1, client, 'user-1', 'recommendation.act');
    expect(mocks.hasCapability).toHaveBeenNthCalledWith(2, client, 'user-1', 'recommendation.act');
    expect(mocks.hasCapability).toHaveBeenNthCalledWith(
      3,
      client,
      'user-1',
      'recommendation.lifecycle',
    );
  });
});

describe('mobile recommendation action commands', () => {
  it('accepts bearer-style cross-origin requests without a CSRF dependency', async () => {
    const response = await accept(request({ note: 'Approved' }), context);

    expect(response.status).toBe(200);
    expect(mocks.acceptRecommendation).toHaveBeenCalledWith(client, {
      recommendationId,
      organizationId,
      note: 'Approved',
    });
    await expect(response.json()).resolves.toEqual({ ok: true, data: { accepted: true } });
  });

  it('never accepts client identity or organization fields', async () => {
    const response = await dismiss(
      request({ organizationId: 'attacker-org', userId: 'attacker-user' }),
      context,
    );
    expect(response.status).toBe(422);
    expect(mocks.dismissRecommendation).not.toHaveBeenCalled();
  });

  it('marks a recommendation purchased with only server-derived identity', async () => {
    const response = await markPurchased(request({ expectedQty: 24 }), context);

    expect(response.status).toBe(200);
    expect(mocks.markRecommendationPurchased).toHaveBeenCalledWith(client, {
      recommendationId,
      organizationId,
      expectedQty: 24,
    });
    await expect(response.json()).resolves.toEqual({ ok: true, data: { purchased: true } });
  });

  it('rejects malformed IDs before command execution', async () => {
    expect(
      (await accept(request(), { params: Promise.resolve({ id: 'not-a-uuid' }) })).status,
    ).toBe(422);
    expect(mocks.acceptRecommendation).not.toHaveBeenCalled();
  });
});
