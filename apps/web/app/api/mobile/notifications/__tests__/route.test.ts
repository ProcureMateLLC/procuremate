import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  buildMobileNotifications: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  loadNotifications: vi.fn(),
  loadUnreadNotificationState: vi.fn(),
  mobileNotificationTargets: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/notifications', () => ({
  buildMobileNotifications: mocks.buildMobileNotifications,
  mobileNotificationTargets: mocks.mobileNotificationTargets,
}));
vi.mock('@/lib/notifications/feed-load', () => ({
  loadNotifications: mocks.loadNotifications,
  loadUnreadNotificationState: mocks.loadUnreadNotificationState,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

function request(version = String(MOBILE_API_VERSION), search = ''): NextRequest {
  return new Request(`https://www.procuremateai.com/api/mobile/notifications${search}`, {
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
  mocks.createClient.mockResolvedValue(client);
  mocks.mobileNotificationTargets.mockReturnValue([{ kind: 'low_stock', href: '/inventory' }]);
  mocks.loadNotifications.mockResolvedValue([{ id: 'notice-1', readAt: null }]);
  mocks.loadUnreadNotificationState.mockResolvedValue({ count: 52, ids: ['notice-1'] });
  mocks.buildMobileNotifications.mockReturnValue({
    rows: [],
    unread: 52,
    unreadIds: [],
    nextCursor: null,
  });
});

describe('GET /api/mobile/notifications', () => {
  it('rejects auth, version, and rate limits before database access', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await GET(request('0'))).status).toBe(401);

    expect((await GET(request('0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('loads the exact scoped count and permits manager camera handoff actions', async () => {
    const response = await GET(request());

    const targets = [{ kind: 'low_stock', href: '/inventory' }];
    expect(mocks.mobileNotificationTargets).toHaveBeenCalledWith({ allowCameraHandoff: true });
    expect(mocks.loadNotifications).toHaveBeenCalledWith(client, 'org-1', 'user-1', {
      cursor: undefined,
      limit: 41,
      targets,
    });
    expect(mocks.loadUnreadNotificationState).toHaveBeenCalledWith(
      client,
      'org-1',
      'user-1',
      targets,
    );
    expect(mocks.buildMobileNotifications).toHaveBeenCalledWith(
      [{ id: 'notice-1', readAt: null }],
      52,
      { allowCameraHandoff: true },
      ['notice-1'],
      null,
    );
    expect(response.status).toBe(200);
  });

  it('does not project manager-only camera actions for staff', async () => {
    mocks.getSession.mockResolvedValue({
      userId: 'user-1',
      organizationId: 'org-1',
      role: 'staff',
    });

    await GET(request());

    expect(mocks.mobileNotificationTargets).toHaveBeenCalledWith({ allowCameraHandoff: false });
    expect(mocks.buildMobileNotifications).toHaveBeenCalledWith(
      expect.any(Array),
      52,
      { allowCameraHandoff: false },
      ['notice-1'],
      null,
    );
  });

  it('validates and forwards a stable pagination cursor', async () => {
    const before = '2026-08-01T12:00:00.000Z';
    const beforeId = '11111111-1111-4111-8111-111111111111';

    await GET(
      request(
        String(MOBILE_API_VERSION),
        `?before=${encodeURIComponent(before)}&beforeId=${beforeId}`,
      ),
    );

    expect(mocks.loadNotifications).toHaveBeenCalledWith(
      client,
      'org-1',
      'user-1',
      expect.objectContaining({ cursor: { createdAt: before, id: beforeId } }),
    );
  });

  it('returns represented unread ids on cursor pages even when the exact total exceeds 200', async () => {
    const oldId = '22222222-2222-4222-8222-222222222222';
    mocks.loadUnreadNotificationState.mockResolvedValue({
      count: 240,
      ids: Array.from({ length: 200 }, (_, index) => `newer-${index}`),
    });
    mocks.loadNotifications.mockResolvedValue([{ id: oldId, readAt: null }]);

    await GET(
      request(
        String(MOBILE_API_VERSION),
        '?before=2026-07-01T12%3A00%3A00.000Z&beforeId=11111111-1111-4111-8111-111111111111',
      ),
    );

    expect(mocks.buildMobileNotifications).toHaveBeenCalledWith(
      [{ id: oldId, readAt: null }],
      240,
      { allowCameraHandoff: true },
      [oldId],
      null,
    );
  });

  it('rejects incomplete, malformed, and extra cursor parameters', async () => {
    for (const search of [
      '?before=2026-08-01T12%3A00%3A00.000Z',
      '?before=bad&beforeId=bad',
      '?extra=true',
    ]) {
      expect((await GET(request(String(MOBILE_API_VERSION), search))).status).toBe(422);
    }
  });

  it('returns the standard internal-error envelope', async () => {
    mocks.loadNotifications.mockRejectedValue(new Error('feed failed'));

    const response = await GET(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'internal' },
    });
  });
});
