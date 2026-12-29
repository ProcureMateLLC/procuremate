import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { SessionContext } from '@/lib/auth/session';

const sessionMock = vi.hoisted(() => vi.fn());
const createClientMock = vi.hoisted(() => vi.fn());
const loadMobileItemDetailMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());
const standardLimiter = vi.hoisted(() => ({}));

vi.mock('@/lib/auth/session', () => ({ getSession: sessionMock }));
vi.mock('@/lib/supabase/server', () => ({ createClient: createClientMock }));
vi.mock('@/lib/mobile/item-detail-load', () => ({
  loadMobileItemDetail: loadMobileItemDetailMock,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  rateLimiters: { standard: standardLimiter },
}));

import { GET } from '../route';

const ITEM_ID = '11111111-1111-4111-8111-111111111111';
const session: SessionContext = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-1',
  organizationName: 'Harbor',
  vertical: 'homeless_shelter',
  role: 'staff',
};

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`http://test/api/mobile/inventory/${ITEM_ID}`, {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as unknown as NextRequest;
}

function context(id = ITEM_ID) {
  return { params: Promise.resolve({ id }) };
}

beforeEach(() => {
  vi.clearAllMocks();
  sessionMock.mockResolvedValue(session);
  createClientMock.mockResolvedValue({ from: vi.fn() });
  loadMobileItemDetailMock.mockResolvedValue({
    item: { id: ITEM_ID },
    recentActivity: [],
    bestOffer: null,
  });
  checkRateLimitMock.mockResolvedValue(null);
});

describe('GET /api/mobile/inventory/[id]', () => {
  it('authenticates before checking the mobile version', async () => {
    sessionMock.mockResolvedValue(null);

    const response = await GET(request('0'), context());

    expect(response.status).toBe(401);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('checks version before rate limiting', async () => {
    const response = await GET(request('0'), context());

    expect(response.status).toBe(409);
    expect(checkRateLimitMock).not.toHaveBeenCalled();
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('returns rate limiting before parsing the id or reading data', async () => {
    checkRateLimitMock.mockResolvedValue(new Response('limited', { status: 429 }));

    const response = await GET(request(), context('not-a-uuid'));

    expect(response.status).toBe(429);
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('returns 404 for an invalid id without creating a client', async () => {
    const response = await GET(request(), context('not-a-uuid'));

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    expect(createClientMock).not.toHaveBeenCalled();
  });

  it('passes the session organization and ordinary user client to the loader', async () => {
    const client = { from: vi.fn() };
    createClientMock.mockResolvedValue(client);

    const response = await GET(request(), context());

    expect(response.status).toBe(200);
    expect(checkRateLimitMock).toHaveBeenCalledWith(standardLimiter, 'user-1');
    expect(loadMobileItemDetailMock).toHaveBeenCalledWith(client, 'org-1', ITEM_ID);
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: { item: { id: ITEM_ID }, bestOffer: null },
    });
  });

  it('returns 404 for a foreign or removed item', async () => {
    loadMobileItemDetailMock.mockResolvedValue(null);

    const response = await GET(request(), context());

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Inventory item not found', code: 'not_found' },
    });
  });

  it('uses the standard internal error envelope when the loader fails', async () => {
    loadMobileItemDetailMock.mockRejectedValue(new Error('database detail'));

    const response = await GET(request(), context());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
