import type { NextRequest } from 'next/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mocks = vi.hoisted(() => ({
  checkRateLimit: vi.fn(),
  createClient: vi.fn(),
  getSession: vi.fn(),
  rpc: vi.fn(),
}));
const limiter = vi.hoisted(() => ({}));

vi.mock('@/lib/auth/session', () => ({ getSession: mocks.getSession }));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: mocks.checkRateLimit,
  rateLimiters: { standard: limiter },
}));
vi.mock('@/lib/supabase/server', () => ({ createClient: mocks.createClient }));

import { DELETE, POST } from '../route';

const session = { userId: 'user-1', organizationId: 'org-from-session' };
const token = 'apns-device-token-1234567890';

function request(
  body: unknown = { platform: 'ios', token },
  version = String(MOBILE_API_VERSION),
  method = 'POST',
): NextRequest {
  return new Request('http://test/api/mobile/device-token', {
    method,
    headers: {
      'content-type': 'application/json',
      'X-ProcureMate-Mobile-Version': version,
    },
    body: JSON.stringify(body),
  }) as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getSession.mockResolvedValue(session);
  mocks.checkRateLimit.mockResolvedValue(null);
  mocks.createClient.mockResolvedValue({ rpc: mocks.rpc });
  mocks.rpc.mockResolvedValue({ error: null });
});

describe('/api/mobile/device-token', () => {
  it('rejects auth, version, and rate limits before parsing or database access', async () => {
    mocks.getSession.mockResolvedValueOnce(null);
    expect((await POST(request(undefined, '0'))).status).toBe(401);

    expect((await POST(request(undefined, '0'))).status).toBe(409);
    expect(mocks.checkRateLimit).not.toHaveBeenCalled();

    mocks.checkRateLimit.mockResolvedValueOnce(new Response(null, { status: 429 }));
    expect((await POST(request())).status).toBe(429);
    expect(mocks.createClient).not.toHaveBeenCalled();
  });

  it('registers under server-authenticated scope without accepting tenant fields', async () => {
    const response = await POST(request());

    expect(mocks.rpc).toHaveBeenCalledWith('register_device_token', {
      p_platform: 'ios',
      p_token: token,
    });
    await expect(response.json()).resolves.toEqual({ ok: true, data: { registered: true } });
  });

  it('unregisters the exact token while the current user is still authenticated', async () => {
    const response = await DELETE(request(undefined, String(MOBILE_API_VERSION), 'DELETE'));

    expect(mocks.rpc).toHaveBeenCalledWith('unregister_device_token', {
      p_platform: 'ios',
      p_token: token,
    });
    await expect(response.json()).resolves.toEqual({ ok: true, data: { unregistered: true } });
  });

  it('strictly rejects unsupported platforms, attacker scope, and malformed tokens', async () => {
    for (const body of [
      { platform: 'android', token },
      { platform: 'ios', token: 'short' },
      { platform: 'ios', token, organizationId: 'attacker-org' },
      { platform: 'ios', token, userId: 'attacker-user' },
    ]) {
      expect((await POST(request(body))).status).toBe(422);
    }
    expect(mocks.rpc).not.toHaveBeenCalled();
  });

  it('returns the API error envelope when the database contract rejects the mutation', async () => {
    mocks.rpc.mockResolvedValueOnce({ error: { message: 'database unavailable' } });

    const response = await POST(request());

    expect(response.status).toBe(500);
    await expect(response.json()).resolves.toEqual({
      ok: false,
      error: { message: 'Something went wrong on our end. Please try again.', code: 'internal' },
    });
  });
});
