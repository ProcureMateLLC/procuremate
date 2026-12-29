import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  loadMobileTimeline: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/timeline-load', () => ({
  loadMobileTimeline: mocks.loadMobileTimeline,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

function request(query = '', version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`http://test/api/mobile/timeline${query}`, {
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
  mocks.loadMobileTimeline.mockResolvedValue({
    events: [],
    matchedRoom: null,
    matchedPerson: null,
    availableRooms: [],
    availablePeople: [],
    truncated: false,
  });
});

describe('GET /api/mobile/timeline', () => {
  it('authenticates and versions before rate limiting or reads', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('', '0'))).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.getSession.mockResolvedValue({
      userId: 'user-1',
      organizationId: 'org-1',
      role: 'staff',
    });
    expect((await GET(request('', '0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('validates filters before creating a database client', async () => {
    const response = await GET(request('?days=0'));

    expect(response.status).toBe(422);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('allows staff reads and passes normalized filters with only the session org', async () => {
    const response = await GET(
      request('?item=%20Gloves%20&location=Supply&days=30&direction=in&source=deliveries'),
    );

    expect(response.status).toBe(200);
    expect(mocks.checkRateLimit).toHaveBeenCalledWith(limiter, 'user-1');
    expect(mocks.loadMobileTimeline).toHaveBeenCalledWith(client, 'org-1', {
      item: 'Gloves',
      location: 'Supply',
      days: 30,
      direction: 'in',
      source: 'deliveries',
    });
  });

  it('honors rate limiting and sanitizes loader failures', async () => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValue(null);
    mocks.loadMobileTimeline.mockRejectedValueOnce(new Error('database host'));
    const response = await GET(request());
    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });

  it('accepts detail opt-in at the existing API version, with session org isolation', async () => {
    expect((await GET(request('?details=1&organizationId=foreign'))).status).toBe(200);
    expect(mocks.loadMobileTimeline).toHaveBeenCalledWith(
      client,
      'org-1',
      expect.objectContaining({ details: '1' }),
    );
  });

  it('rejects invalid detail negotiation before database access', async () => {
    expect((await GET(request('?details=true'))).status).toBe(422);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });
});
