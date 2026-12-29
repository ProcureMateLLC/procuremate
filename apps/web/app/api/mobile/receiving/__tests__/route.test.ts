import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  loadMobileReceiving: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/receiving-load', () => ({
  loadMobileReceiving: mocks.loadMobileReceiving,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/receiving', {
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
  mocks.createClient.mockResolvedValue(client);
  mocks.loadMobileReceiving.mockResolvedValue({
    deliveries: [],
    receivingStock: [],
    destinations: [],
    receivingRoom: null,
  });
});

describe('GET /api/mobile/receiving', () => {
  it('authenticates and versions before rate limiting or reads', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('0'))).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValue({
      userId: 'user-1',
      organizationId: 'org-1',
      role: 'staff',
    });
    expect((await GET(request('0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('allows staff reads and passes only the session organization to the loader', async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiter, 'user-1');
    expect(mocks.loadMobileReceiving).toHaveBeenCalledWith(client, 'org-1');
  });

  it('honors rate limiting before creating a client', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));

    expect((await GET(request())).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('returns the standard safe error envelope', async () => {
    mocks.loadMobileReceiving.mockRejectedValueOnce(new Error('database host'));

    const response = await GET(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
