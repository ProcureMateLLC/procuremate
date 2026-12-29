import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  loadMobileRequestDetail: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));
const requestId = '11111111-1111-4111-8111-111111111111';

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/requests-load', () => ({
  loadMobileRequestDetail: mocks.loadMobileRequestDetail,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`http://test/api/mobile/requests/${requestId}`, {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

function context(id = requestId) {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileRequestDetail.mockResolvedValue({ request: { id: requestId } });
});

describe('GET /api/mobile/requests/[id]', () => {
  it('rejects auth, version, rate limit, and malformed IDs before database reads', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('0'), context())).status).toBe(401);

    expect((await GET(request('0'), context())).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response('limited', { status: 429 }));
    expect((await GET(request(), context())).status).toBe(429);

    mocks.checkRateLimit.mockResolvedValue(null);
    expect((await GET(request(), context('not-a-uuid'))).status).toBe(404);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('passes only server session scope and returns an exact detail envelope', async () => {
    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(mocks.loadMobileRequestDetail).toHaveBeenCalledWith(
      client,
      'org-1',
      'user-1',
      requestId,
    );
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: { request: { id: requestId } },
    });
  });

  it('makes missing, foreign, and recipient-hidden records indistinguishable', async () => {
    mocks.loadMobileRequestDetail.mockResolvedValue(null);

    const response = await GET(request(), context());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Request not found', code: 'not_found' },
    });
  });
});
