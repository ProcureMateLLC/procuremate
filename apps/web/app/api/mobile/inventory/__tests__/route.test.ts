import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
import type { SessionContext } from '@/lib/auth/session';
import {
  SessionUnavailableError,
  SESSION_UNAVAILABLE_MESSAGE,
} from '@/lib/auth/session-unavailable';

const sessionMock = vi.hoisted(() => vi.fn());
const createClientMock = vi.hoisted(() => vi.fn());
const loadMobileInventoryMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());
const standardLimiter = vi.hoisted(() => ({}));
const roomId = '11111111-1111-4111-8111-111111111111';
const buildingId = '22222222-2222-4222-8222-222222222222';

vi.mock('@/lib/auth/session', () => ({
  getSession: sessionMock,
}));
vi.mock('@/lib/supabase/server', () => ({
  createClient: createClientMock,
}));
vi.mock('@/lib/mobile/inventory-load', () => ({
  loadMobileInventory: loadMobileInventoryMock,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  rateLimiters: { standard: standardLimiter },
}));

import { GET } from '../route';

const session: SessionContext = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-1',
  organizationName: 'Harbor',
  vertical: 'homeless_shelter',
  role: 'staff',
};

function request(query = '', version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`http://test/api/mobile/inventory${query}`, {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionMock.mockResolvedValue(session);
  checkRateLimitMock.mockResolvedValue(null);
  createClientMock.mockResolvedValue({ from: vi.fn() });
  loadMobileInventoryMock.mockResolvedValue({ items: [], total: 0, nextCursor: null });
});

describe('GET /api/mobile/inventory', () => {
  it('returns the mobile error envelope when sign-in verification is temporarily unavailable', async () => {
    sessionMock.mockRejectedValue(new SessionUnavailableError(new Error('auth transport failed')));

    const response = await GET(request());

    expect(response.status).toBe(503);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { code: 'session_unavailable', message: SESSION_UNAVAILABLE_MESSAGE },
    });
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(loadMobileInventoryMock).not.toHaveBeenCalled();
  });

  it('authenticates before checking the mobile version', async () => {
    sessionMock.mockResolvedValue(null);

    const response = await GET(request('', '0'));

    expect(response.status).toBe(401);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('checks version before rate limiting', async () => {
    const response = await GET(request('', '0'));

    expect(response.status).toBe(409);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('returns the rate-limit response before validation or database reads', async () => {
    checkRateLimitMock.mockResolvedValue(new Response('limited', { status: 429 }));

    const response = await GET(request('?limit=999'));

    expect(response.status).toBe(429);
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it.each([
    '?limit=0',
    '?limit=1.5',
    '?limit=NaN',
    '?status=unknown',
    '?verdict=buy',
    '?review=unknown',
    '?room=room-1',
    `?q=${'a'.repeat(201)}`,
    '?cursor=not-base64!',
    `?cursor=${'a'.repeat(1025)}`,
  ])('returns 422 before creating a client for invalid query %s', async (query) => {
    const response = await GET(request(query));

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'validation_error' },
    });
    expect(createClientMock).not.toHaveBeenCalled();
    expect(loadMobileInventoryMock).not.toHaveBeenCalled();
  });

  it('passes validated filters and the session organization to the user client loader', async () => {
    const client = { from: vi.fn() };
    createClientMock.mockResolvedValue(client);

    const response = await GET(
      request(
        `?q=%20gloves%20&room=${roomId}&building=${buildingId}&status=getting_low&verdict=move&limit=25`,
      ),
    );

    expect(response.status).toBe(200);
    expect(checkRateLimitMock).toHaveBeenCalledWith(standardLimiter, 'user-1');
    expect(loadMobileInventoryMock).toHaveBeenCalledWith(client, 'org-1', {
      q: 'gloves',
      room: roomId,
      building: buildingId,
      status: 'getting_low',
      verdict: 'move',
      limit: 25,
    });
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { items: [], total: 0, nextCursor: null },
    });
  });

  it.each(['needs_review', 'conflict'] as const)(
    'passes validated review=%s to the live loader',
    async (review) => {
      const client = { from: vi.fn() };
      createClientMock.mockResolvedValue(client);
      const response = await GET(request(`?review=${review}`));
      expect(response.status).toBe(200);
      expect(loadMobileInventoryMock).toHaveBeenCalledWith(client, 'org-1', {
        review,
        limit: 50,
      });
    },
  );

  it('defaults the page limit to 50', async () => {
    await GET(request());

    expect(loadMobileInventoryMock).toHaveBeenCalledWith(expect.anything(), 'org-1', { limit: 50 });
  });

  it('caps a positive integer limit at 100', async () => {
    await GET(request('?limit=999'));

    expect(loadMobileInventoryMock).toHaveBeenCalledWith(expect.anything(), 'org-1', {
      limit: 100,
    });
  });
});
