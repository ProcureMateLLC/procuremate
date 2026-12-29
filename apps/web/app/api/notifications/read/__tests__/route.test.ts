import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertSameOrigin: vi.fn(),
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

vi.mock('@/lib/api/csrf', () => ({ assertSameOrigin: mocks.assertSameOrigin }));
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

const ID = '11111111-1111-4111-8111-111111111111';

function request(body: unknown = { ids: [ID] }): NextRequest {
  return new Request('https://www.procuremateai.com/api/notifications/read', {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://www.procuremateai.com' },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.assertSameOrigin.mockReturnValue(null);
  mocks.getSession.mockResolvedValue({ userId: 'user-1', organizationId: 'org-1' });
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue(client);
  mocks.markNotificationsRead.mockResolvedValue({ updated: 1 });
});

describe('POST /api/notifications/read', () => {
  it('retains same-origin enforcement before authentication', async () => {
    mocks.assertSameOrigin.mockReturnValueOnce(new Response(null, { status: 403 }));

    expect((await POST(request())).status).toBe(403);
    expect(mocks.getSession).not.toHaveBeenCalled();
  });

  it('passes only authenticated scope and validated ids to the shared command', async () => {
    const response = await POST(request());

    expect(response.status).toBe(200);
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

  it('rejects invalid bodies and returns the standard failure envelope', async () => {
    const response = await POST(request({ ids: [], extra: true }));

    expect(response.status).toBe(422);
    expect(mocks.markNotificationsRead).not.toHaveBeenCalled();
  });
});
