import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  loadMobileAudit: vi.fn(),
}));
vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: {} },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/audit-load', () => ({ loadMobileAudit: mocks.loadMobileAudit }));

import { GET } from '../route';

const page = { rows: [], actors: [], categories: [], nextCursor: null };
function request(search = '', version = String(MOBILE_API_VERSION)) {
  return new Request(`https://www.procuremateai.com/api/mobile/audit${search}`, {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({
    userId: 'user-1',
    organizationId: 'org-1',
    role: 'owner',
  });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue('session-client');
  mocks.loadMobileAudit.mockResolvedValue(page);
});

describe('GET /api/mobile/audit', () => {
  it('passes filters and the authenticated organization to the shared read', async () => {
    const response = await GET(request('?category=team&actor=alex%40example.com&cursor=2'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true, data: page });
    expect(mocks.loadMobileAudit).toHaveBeenCalledWith('session-client', 'org-1', {
      category: 'team',
      actor: 'alex@example.com',
      cursor: 2,
    });
  });

  it('rejects anonymous callers before version or rate checks', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await GET(request('', '0'))).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('checks the app version before reading or rate limiting', async () => {
    expect((await GET(request('', '0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it.each(['staff', 'manager'])('honors RLS: never loads audit data for %s', async (role) => {
    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await GET(request())).status).toBe(429);
    mocks.getSession.mockResolvedValue({
      userId: 'staff-1',
      organizationId: 'org-1',
      role,
    });
    expect((await GET(request())).status).toBe(403);
    expect(mocks.createClient).not.toHaveBeenCalled();
    expect(mocks.loadMobileAudit).not.toHaveBeenCalled();
  });

  it.each([
    '?cursor=-1',
    '?cursor=1.5',
    '?cursor=bad',
    '?category=missing',
    '?organizationId=other-org',
  ])('rejects invalid or extra query fields: %s', async (search) => {
    expect((await GET(request(search))).status).toBe(422);
    expect(mocks.loadMobileAudit).not.toHaveBeenCalled();
  });

  it('returns an error envelope when the shared read fails', async () => {
    mocks.loadMobileAudit.mockRejectedValue(new Error('offline'));
    const response = await GET(request());
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ ok: false });
  });
});
