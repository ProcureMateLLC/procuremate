import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  buildMobileNotificationDetail: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  loadNotificationById: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));
const ID = '11111111-1111-4111-8111-111111111111';

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/notifications', () => ({
  buildMobileNotificationDetail: mocks.buildMobileNotificationDetail,
}));
vi.mock('@/lib/notifications/feed-load', () => ({
  loadNotificationById: mocks.loadNotificationById,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request(`https://www.procuremateai.com/api/mobile/notifications/${ID}`, {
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
    role: 'manager',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.loadNotificationById.mockResolvedValue({ id: ID, href: '/requests' });
  mocks.buildMobileNotificationDetail.mockReturnValue({ item: { id: ID } });
});

describe('GET /api/mobile/notifications/[id]', () => {
  it('rejects auth, version, rate limit, and malformed ids before reads', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('0'), context())).status).toBe(401);

    expect((await GET(request('0'), context())).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await GET(request(), context())).status).toBe(429);

    mocks.checkRateLimit.mockResolvedValue(null);
    expect((await GET(request(), context('not-a-uuid'))).status).toBe(404);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('loads only the source-backed record in authenticated scope', async () => {
    const response = await GET(request(), context());

    expect(mocks.loadNotificationById).toHaveBeenCalledWith(client, 'org-1', 'user-1', ID);
    expect(mocks.buildMobileNotificationDetail).toHaveBeenCalledWith(
      { id: ID, href: '/requests' },
      { allowCameraHandoff: true },
    );
    expect(response.status).toBe(200);
  });

  it('makes missing, foreign, and unsupported-action records indistinguishable', async () => {
    mocks.loadNotificationById.mockResolvedValueOnce(null);
    expect((await GET(request(), context())).status).toBe(404);

    mocks.loadNotificationById.mockResolvedValue({ id: ID, href: 'https://evil.example' });
    mocks.buildMobileNotificationDetail.mockReturnValue(null);
    const unsupported = await GET(request(), context());
    expect(unsupported.status).toBe(404);
    await expect(unsupported.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Notification not found', code: 'not_found' },
    });
  });
});
