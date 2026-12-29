import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  loadMobileOrderingContext: vi.fn(),
  requireRestockAccess: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/ordering-load', () => ({
  loadMobileOrderingContext: mocks.loadMobileOrderingContext,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: mocks.requireRestockAccess,
}));

import { fail } from '@/lib/api/respond';
import { GET } from '../route';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/ordering/context', {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

const orderingContext = { open: false, testMode: false, buildings: [], stores: [] };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'owner' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireRestockAccess.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileOrderingContext.mockResolvedValue(orderingContext);
});

describe('GET /api/mobile/ordering/context', () => {
  it('answers 401 before the version check when there is no session', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await GET(request('0'))).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('answers 409 mobile_version to a stale build, before the rate limit', async () => {
    const response = await GET(request('0'));
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'mobile_version' } });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('returns the rate-limit refusal before reading anything', async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response(null, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(mocks.loadMobileOrderingContext).not.toHaveBeenCalled();
  });

  it('returns the Restock preview refusal as-is', async () => {
    mocks.requireRestockAccess.mockResolvedValue(
      fail('Restock is coming soon.', 403, 'restock_unavailable'),
    );
    const response = await GET(request());
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: 'restock_unavailable' },
    });
    expect(mocks.loadMobileOrderingContext).not.toHaveBeenCalled();
  });

  it('reads the session’s workspace', async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: orderingContext });
    expect(mocks.loadMobileOrderingContext).toHaveBeenCalledWith(client, 'org-1');
  });

  it('answers a failed read with the standard internal error', async () => {
    mocks.loadMobileOrderingContext.mockRejectedValue(new Error('db down'));
    expect((await GET(request())).status).toBe(500);
  });
});
