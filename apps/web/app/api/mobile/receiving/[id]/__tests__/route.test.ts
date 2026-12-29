import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  loadMobileReceivingDetail: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/receiving-load', () => ({
  loadMobileReceivingDetail: mocks.loadMobileReceivingDetail,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

const ID = '11111111-1111-4111-8111-111111111111';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`http://test/api/mobile/receiving/${ID}`, {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

function context(id = ID) {
  return { params: Promise.resolve({ id }) };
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
  mocks.loadMobileReceivingDetail.mockResolvedValue({
    kind: 'delivery',
    delivery: { id: ID, productName: 'Gloves' },
  });
});

describe('GET /api/mobile/receiving/[id]', () => {
  it('authenticates and versions before rate limiting or reads', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('0'), context())).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValue({
      userId: 'user-1',
      organizationId: 'org-1',
      role: 'staff',
    });
    expect((await GET(request('0'), context())).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('passes only the session organization and exact id to the detail loader', async () => {
    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiter, 'user-1');
    expect(mocks.loadMobileReceivingDetail).toHaveBeenCalledWith(client, 'org-1', ID);
  });

  it('returns the same 404 for malformed, missing, and foreign ids', async () => {
    expect((await GET(request(), context('not-a-uuid'))).status).toBe(404);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.loadMobileReceivingDetail.mockResolvedValueOnce(null);
    const missing = await GET(request(), context());
    expect(missing.status).toBe(404);
    await expect(missing.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Receiving item not found', code: 'not_found' },
    });
  });

  it('honors rate limiting before validating ids or creating a client', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

    expect((await GET(request(), context('not-a-uuid'))).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('returns the standard safe error envelope', async () => {
    mocks.loadMobileReceivingDetail.mockRejectedValueOnce(new Error('database host'));

    const response = await GET(request(), context());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
