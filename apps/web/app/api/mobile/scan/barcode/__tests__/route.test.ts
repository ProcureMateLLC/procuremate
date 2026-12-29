import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  checkRateLimit: vi.fn(),
  requireUnlockedWorkspace: vi.fn(),
  topCatalogMatch: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/billing/guard', () => ({
  requireUnlockedWorkspace: mocks.requireUnlockedWorkspace,
}));
vi.mock('@/lib/inventory/catalog-match', () => ({ topCatalogMatch: mocks.topCatalogMatch }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { POST } from '../route';

function request(code: unknown, version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/scan/barcode', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    body: JSON.stringify({ code }),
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
  mocks.topCatalogMatch.mockResolvedValue(null);
});

describe('POST /api/mobile/scan/barcode', () => {
  it('authenticates and versions before rate limiting or reading', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request('012345678905', '0'))).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    expect((await POST(request('012345678905', '0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('looks the canonicalized code up against the session organization only', async () => {
    mocks.topCatalogMatch.mockResolvedValue({
      id: 'item-1',
      name: 'Gloves',
      score: 1,
      via: 'code',
    });

    const response = await POST(request('012345678905'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: {
        code: '012345678905',
        match: { id: 'item-1', name: 'Gloves', score: 1, via: 'code' },
      },
    });
    // Empty name keeps this a pure code lookup.
    expect(mocks.topCatalogMatch).toHaveBeenCalledWith(client, 'org-1', '', ['012345678905']);
  });

  it('reports no match for a code shape that is not a product identifier', async () => {
    const response = await POST(request('??'));

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { code: '??', match: null },
    });
    expect(mocks.topCatalogMatch).not.toHaveBeenCalled();
  });

  it('never returns a name-similarity guess for a scanned code', async () => {
    mocks.topCatalogMatch.mockResolvedValue({
      id: 'item-9',
      name: 'Something vaguely similar',
      score: 0.31,
      via: 'name',
    });

    const response = await POST(request('012345678905'));

    await expect(response.json()).resolves.toMatchObject({ data: { match: null } });
  });

  it('rejects an unparseable body and honors rate limiting', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request('012345678905'))).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValue(null);
    const response = await POST(request(''));
    expect(response.status).toBe(422);
  });
});
