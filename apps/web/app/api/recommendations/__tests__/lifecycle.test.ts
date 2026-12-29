import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const rpcMock = vi.hoisted(() => vi.fn());
const sessionMock = vi.hoisted(() => vi.fn());
const markRecommendationPurchasedMock = vi.hoisted(() => vi.fn());
const client = vi.hoisted(() => ({ rpc: rpcMock, from: vi.fn() }));

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => Promise.resolve(client),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: sessionMock }));

// Restock preview gate: pass-through here so these suites keep testing the
// route. The guard's own behavior is covered in
// lib/buy/__tests__/restock-preview-access.test.ts, and that every gated route
// still calls it is covered in app/api/__tests__/restock-gate-wiring.test.ts.
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: () => Promise.resolve(null),
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: () => Promise.resolve(null),
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/recommendations/commands', async () => ({
  ...(await vi.importActual('@/lib/recommendations/commands')),
  markRecommendationPurchased: markRecommendationPurchasedMock,
}));

import { POST as markPurchased } from '../[id]/mark-purchased/route';

const recommendationId = '11111111-1111-4111-8111-111111111111';
const organizationId = '22222222-2222-4222-8222-222222222222';
const ctx = (id: string = recommendationId) => ({ params: Promise.resolve({ id }) });
const post = (body?: unknown) =>
  new Request(`http://test/api/recommendations/${recommendationId}/mark-purchased`, {
    method: 'POST',
    headers: { host: 'test' },
    body: body === undefined ? undefined : JSON.stringify(body),
  }) as unknown as NextRequest;

beforeEach(() => {
  rpcMock.mockReset();
  markRecommendationPurchasedMock.mockReset();
  sessionMock.mockReset();
  sessionMock.mockResolvedValue({ userId: 'u-1', organizationId, role: 'owner' });
  markRecommendationPurchasedMock.mockResolvedValue({ purchased: true });
});

describe('POST /api/recommendations/[id]/mark-purchased', () => {
  it('401 when unauthenticated', async () => {
    sessionMock.mockResolvedValueOnce(null);
    const res = await markPurchased(post(), ctx());
    expect(res.status).toBe(401);
  });

  it('passes the expected quantity through to the RPC', async () => {
    const res = await markPurchased(post({ expectedQty: 24 }), ctx());
    expect(markRecommendationPurchasedMock).toHaveBeenCalledWith(client, {
      recommendationId,
      organizationId,
      expectedQty: 24,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { purchased: true } });
  });

  it('omits expected quantity when not supplied', async () => {
    await markPurchased(post(), ctx());
    expect(markRecommendationPurchasedMock).toHaveBeenCalledWith(client, {
      recommendationId,
      organizationId,
      expectedQty: undefined,
    });
  });

  it('422 on an invalid expected quantity (does not call the RPC)', async () => {
    const res = await markPurchased(post({ expectedQty: -3 }), ctx());
    expect(res.status).toBe(422);
    expect(markRecommendationPurchasedMock).not.toHaveBeenCalled();
  });

  it('denies staff and cross-origin cookie writes before command execution', async () => {
    sessionMock.mockResolvedValueOnce({ userId: 'staff-1', organizationId, role: 'staff' });
    expect((await markPurchased(post(), ctx())).status).toBe(403);

    const crossOrigin = new Request(
      `http://test/api/recommendations/${recommendationId}/mark-purchased`,
      {
        method: 'POST',
        headers: { host: 'test', origin: 'https://attacker.example' },
        body: JSON.stringify({}),
      },
    );
    expect((await markPurchased(crossOrigin as NextRequest, ctx())).status).toBe(403);
    expect(markRecommendationPurchasedMock).not.toHaveBeenCalled();
  });
});
