import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  loadMobileActions: vi.fn(),
  checkRateLimit: vi.fn(),
  requireRestockAccess: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/actions-load', () => ({ loadMobileActions: mocks.loadMobileActions }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/buy/restock-preview-access', () => ({
  requireRestockAccess: mocks.requireRestockAccess,
}));

import { GET } from '../route';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/actions', {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'manager',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.requireRestockAccess.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileActions.mockResolvedValue({ buys: [], moves: [], orders: [] });
});

describe('GET /api/mobile/actions', () => {
  it('returns 401 before version checks when there is no authenticated session', async () => {
    mocks.getSession.mockResolvedValue(null);

    const response = await GET(request('0'));

    expect(response.status).toBe(401);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Unauthorized', code: 'unauthorized' },
    });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
    expect(mocks.loadMobileActions).not.toHaveBeenCalled();
  });

  it('returns 409 for an incompatible mobile API version before rate limiting', async () => {
    const response = await GET(request('0'));

    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        message: 'Update ProcureMate to continue',
        code: 'mobile_version',
      },
    });
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
    expect(mocks.loadMobileActions).not.toHaveBeenCalled();
  });

  it('returns the rate-limit response before creating a client or loading actions', async () => {
    mocks.checkRateLimit.mockResolvedValue(new Response('limited', { status: 429 }));

    const response = await GET(request());

    expect(response.status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();
    expect(mocks.loadMobileActions).not.toHaveBeenCalled();
  });

  // The same preview gate as the web /buy page: a non-previewer must not read
  // the board (vendor names, prices, landed costs) the web withholds, and the
  // client renders this exact code as coming-soon rather than an error.
  it('withholds the board from a session outside the restock preview', async () => {
    const { fail } = await import('@/lib/api/respond');
    mocks.requireRestockAccess.mockResolvedValueOnce(
      fail('Restock is coming soon.', 403, 'restock_unavailable'),
    );

    const response = await GET(request());

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Restock is coming soon.', code: 'restock_unavailable' },
    });
    expect(mocks.createClient).not.toHaveBeenCalled();
    expect(mocks.loadMobileActions).not.toHaveBeenCalled();
  });

  it('uses the server-resolved organization', async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { buys: [], moves: [], orders: [] },
    });
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiter, 'user-1');
    expect(mocks.loadMobileActions).toHaveBeenCalledWith(client, 'org-1', 'user-1', 'manager');
  });

  it('wraps loader failures in the standard internal-error envelope', async () => {
    mocks.loadMobileActions.mockRejectedValue(new Error('actions unavailable'));

    const response = await GET(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: {
        message: 'Something went wrong on our end. Please try again.',
        code: 'internal',
      },
    });
  });
});
