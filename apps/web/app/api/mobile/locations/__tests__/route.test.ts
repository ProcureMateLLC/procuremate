import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
import type { SessionContext } from '@/lib/auth/session';
import type * as LocationManage from '@/lib/mobile/location-manage';

const sessionMock = vi.hoisted(() => vi.fn());
const createClientMock = vi.hoisted(() => vi.fn());
const loadMobileLocationsMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());
const standardLimiter = vi.hoisted(() => ({}));
const manageMock = vi.hoisted(() => vi.fn());
const lowStockRefreshMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/auth/session', () => ({ getSession: sessionMock }));
vi.mock('@/lib/supabase/server', () => ({ createClient: createClientMock }));
vi.mock('@/lib/mobile/locations-load', () => ({
  loadMobileLocations: loadMobileLocationsMock,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  rateLimiters: { standard: standardLimiter },
}));
vi.mock('@/lib/billing/guard', () => ({ requireUnlockedWorkspace: () => Promise.resolve(null) }));
vi.mock('@/lib/mobile/location-manage', async (importOriginal) => ({
  ...(await importOriginal<typeof LocationManage>()),
  manageMobileLocation: manageMock,
}));
vi.mock('@/lib/notifications/low-stock-alert', () => ({
  scheduleLowStockRefresh: lowStockRefreshMock,
}));

import { GET, POST } from '../route';

const session: SessionContext = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-1',
  organizationName: 'Harbor',
  vertical: 'homeless_shelter',
  role: 'staff',
};

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/locations', {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionMock.mockResolvedValue(session);
  checkRateLimitMock.mockResolvedValue(null);
  createClientMock.mockResolvedValue({ from: vi.fn() });
  loadMobileLocationsMock.mockResolvedValue({ buildings: [] });
});

describe('GET /api/mobile/locations', () => {
  it('returns 401 before mobile-version checks', async () => {
    sessionMock.mockResolvedValue(null);

    const response = await GET(request('0'));

    expect(response.status).toBe(401);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('returns 409 before rate limiting or client creation', async () => {
    const response = await GET(request('0'));

    expect(response.status).toBe(409);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('returns 429 before client creation', async () => {
    checkRateLimitMock.mockResolvedValue(new Response('limited', { status: 429 }));

    const response = await GET(request());

    expect(response.status).toBe(429);
    expect(createClientMock).not.toHaveBeenCalled();
    expect(loadMobileLocationsMock).not.toHaveBeenCalled();
  });

  it('uses the bearer-bound user client and exact session organization', async () => {
    const client = { from: vi.fn() };
    createClientMock.mockResolvedValue(client);

    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(checkRateLimitMock).toHaveBeenCalledWith(standardLimiter, 'user-1');
    expect(createClientMock).toHaveBeenCalledTimes(1);
    expect(loadMobileLocationsMock).toHaveBeenCalledWith(client, 'org-1');
    await expect(response.json()).resolves.toEqual({
      ok: true,
      data: { buildings: [] },
    });
  });

  it('wraps loader failures in the standard error envelope', async () => {
    loadMobileLocationsMock.mockRejectedValue(new Error('locations unavailable'));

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

describe('POST /api/mobile/locations', () => {
  const ROOM = '11111111-1111-4111-8111-111111111111';
  const BUILDING = '22222222-2222-4222-8222-222222222222';

  function post(body: unknown): NextRequest {
    return new Request('http://test/api/mobile/locations', {
      method: 'POST',
      headers: { 'X-ProcureMate-Mobile-Version': String(MOBILE_API_VERSION) },
      body: JSON.stringify(body),
    }) as unknown as NextRequest;
  }

  beforeEach(() => {
    sessionMock.mockResolvedValue({ ...session, role: 'manager' });
    manageMock.mockResolvedValue({ id: ROOM });
  });

  it('refreshes the low-stock alert after a room moves building', async () => {
    const response = await POST(post({ action: 'move_room', id: ROOM, buildingId: BUILDING }));
    expect(response.status).toBe(200);
    // The room's stock now counts toward another building, and no count is written.
    expect(lowStockRefreshMock).toHaveBeenCalledWith('org-1');
  });

  it('leaves the alert alone for a rename, and when the move is refused', async () => {
    expect((await POST(post({ action: 'rename_room', id: ROOM, name: 'Pantry' }))).status).toBe(
      200,
    );
    manageMock.mockRejectedValueOnce(new Error('forbidden: not yours'));
    expect((await POST(post({ action: 'move_room', id: ROOM, buildingId: BUILDING }))).status).toBe(
      403,
    );
    expect(lowStockRefreshMock).not.toHaveBeenCalled();
  });
});
