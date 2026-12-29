import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  markNotificationsRead:
    vi.fn<
      (
        client: unknown,
        input: { organizationId: string; userId: string; ids: string[]; readAt: string },
      ) => Promise<{ updated: number }>
    >(),
}));
const limiter = vi.hoisted(() => ({}));
const client = vi.hoisted(() => ({ from: vi.fn() }));
const ID = '11111111-1111-4111-8111-111111111111';

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));
vi.mock('@/lib/notifications/mark-read', () => ({
  markNotificationsRead: mocks.markNotificationsRead,
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));

import { POST } from '../route';

function request(body: unknown = { ids: [ID] }, version = String(MOBILE_API_VERSION)): NextRequest {
  return new Request('https://www.procuremateai.com/api/mobile/notifications/read', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'X-ProcureMate-Mobile-Version': version },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.markNotificationsRead.mockResolvedValue({ updated: 1 });
});

describe('POST /api/mobile/notifications/read', () => {
  it('rejects auth, version, and rate limits before parsing or database access', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request(undefined, '0'))).status).toBe(401);

    expect((await POST(request(undefined, '0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request())).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('uses authenticated scope and returns the exact idempotent receipt', async () => {
    const response = await POST(request());

    expect(mocks.markNotificationsRead).toHaveBeenCalledOnce();
    const call = mocks.markNotificationsRead.mock.calls[0];
    expect(call?.[0]).toBe(client);
    expect(call?.[1]).toMatchObject({
      organizationId: 'org-1',
      userId: 'user-1',
      ids: [ID],
    });
    expect(Number.isNaN(Date.parse(call?.[1].readAt ?? ''))).toBe(false);
    await expect(response.json()).resolves.toEqual({ ok: true, data: { updated: 1 } });
  });

  it('strictly validates UUIDs, non-empty batches, and the 200-id ceiling', async () => {
    for (const body of [
      { ids: [] },
      { ids: ['not-a-uuid'] },
      { ids: [ID], extra: true },
      { ids: Array.from({ length: 201 }, () => ID) },
    ]) {
      expect((await POST(request(body))).status).toBe(422);
    }
    expect(mocks.markNotificationsRead).not.toHaveBeenCalled();
  });
});
