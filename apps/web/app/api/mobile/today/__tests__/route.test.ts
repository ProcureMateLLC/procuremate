import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';

const mocks = vi.hoisted(() => ({
  getSession: vi.fn(),
  createClient: vi.fn(),
  loadMobileToday: vi.fn(),
  checkRateLimit: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/mobile/today-load', () => ({ loadMobileToday: mocks.loadMobileToday }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { GET } from '../route';

const session = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-1',
  organizationName: 'Harbor',
  vertical: 'homeless_shelter',
  role: 'manager',
};

function request(version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('http://test/api/mobile/today', {
    headers: { 'X-ProcureMate-Mobile-Version': version },
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue(session);
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue({ from: vi.fn() });
  mocks.loadMobileToday.mockResolvedValue({
    generatedAt: '2026-07-28T12:00:00.000Z',
    cards: [
      {
        id: 'review',
        kind: 'review',
        title: '1 detection needs review',
        detail: 'Check these before counts change.',
        count: 1,
        tone: 'warn',
        destination: { screen: 'track', filter: 'needs_review' },
      },
    ],
    rooms: [],
  });
});

describe('GET /api/mobile/today', () => {
  it('guards auth before mobile version checks', async () => {
    mocks.getSession.mockResolvedValue(null);
    expect((await GET(request('0'))).status).toBe(401);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();
  });

  it('passes the server-resolved session to the loader', async () => {
    const response = await GET(request());

    expect(response.status).toBe(200);
    expect(mocks.loadMobileToday).toHaveBeenCalledTimes(1);
    const call = mocks.loadMobileToday.mock.calls[0] as unknown[] | undefined;
    expect(call).toBeDefined();
    const [client, resolvedSession, now] = call ?? [];
    expect(typeof (client as { from?: unknown } | undefined)?.from).toBe('function');
    expect(resolvedSession).toEqual(session);
    expect(typeof now).toBe('string');
    await expect(response.json()).resolves.toMatchObject({
      ok: true,
      data: {
        cards: [
          {
            kind: 'review',
            destination: { screen: 'track', filter: 'needs_review' },
          },
        ],
      },
    });
  });
});
