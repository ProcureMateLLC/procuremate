import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  loadMobileShopping: vi.fn(),
  requireRestockAccess: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/shopping-load', () => ({ loadMobileShopping: mocks.loadMobileShopping }));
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
  return new Request('http://test/api/mobile/buy/shopping', {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

const shopping = { buyAgain: [], deals: [] };

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1', role: 'staff' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireRestockAccess.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileShopping.mockResolvedValue(shopping);
});

describe('GET /api/mobile/buy/shopping', () => {
  it('answers 401 before the version check when there is no session', async () => {
    mocks.getSession.mockResolvedValue(null);
    const response = await GET(request('0'));
    expect(response.status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.loadMobileShopping).not.toHaveBeenCalled();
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
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiter, 'user-1');
    expect(mocks.requireRestockAccess).not.toHaveBeenCalled();
    expect(mocks.loadMobileShopping).not.toHaveBeenCalled();
  });

  it('returns the Restock preview refusal as-is, so the phone shows "coming soon"', async () => {
    mocks.requireRestockAccess.mockResolvedValue(
      fail('Restock is coming soon.', 403, 'restock_unavailable'),
    );
    const response = await GET(request());
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Restock is coming soon.', code: 'restock_unavailable' },
    });
    expect(mocks.loadMobileShopping).not.toHaveBeenCalled();
  });

  it('reads the session’s workspace', async () => {
    const response = await GET(request());
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({ ok: true, data: shopping });
    expect(mocks.loadMobileShopping).toHaveBeenCalledWith(client, 'org-1', expect.any(Date));
  });

  it('answers a failed read with the standard internal error', async () => {
    mocks.loadMobileShopping.mockRejectedValue(new Error('board unavailable'));
    const response = await GET(request());
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({ error: { code: 'internal' } });
  });
});
