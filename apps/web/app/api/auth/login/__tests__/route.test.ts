import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const signInMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => Promise.resolve({ auth: { signInWithPassword: signInMock } })),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { login: {} },
  getClientIp: () => 'test-ip',
  checkRateLimit: checkRateLimitMock,
}));

import { POST } from '../route';

function makeReq(body: unknown): NextRequest {
  return new Request('http://test/api/auth/login', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  checkRateLimitMock.mockResolvedValue(null);
});

describe('POST /api/auth/login', () => {
  it('signs in with valid credentials and returns 200 + signedIn', async () => {
    signInMock.mockResolvedValue({ error: null });
    const res = await POST(makeReq({ email: 'a@b.com', password: 'pw' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { signedIn: true } });
    expect(signInMock).toHaveBeenCalledWith({ email: 'a@b.com', password: 'pw' });
    // Limiter is keyed by IP + account (not IP alone) so one user's failures
    // can't lock out coworkers behind the same NAT.
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('a@b.com'),
    );
  });

  it('lowercases the email in the limiter key (case-variation cannot dodge the limit)', async () => {
    signInMock.mockResolvedValue({ error: null });
    await POST(makeReq({ email: 'MixedCase@B.com', password: 'pw' }));
    expect(checkRateLimitMock).toHaveBeenCalledWith(
      expect.anything(),
      expect.stringContaining('mixedcase@b.com'),
    );
  });

  it('returns 401 invalid_credentials on a bad password', async () => {
    signInMock.mockResolvedValue({ error: { message: 'Invalid login credentials' } });
    const res = await POST(makeReq({ email: 'a@b.com', password: 'wrong' }));
    expect(res.status).toBe(401);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe('invalid_credentials');
  });

  it('returns 422 on an invalid email and never calls Supabase', async () => {
    const res = await POST(makeReq({ email: 'not-an-email', password: 'pw' }));
    expect(res.status).toBe(422);
    expect(signInMock).not.toHaveBeenCalled();
  });

  it('rejects a cross-origin POST (CSRF) with 403 before authenticating', async () => {
    const r = new Request('http://app.test/api/auth/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'https://evil.com',
        'x-forwarded-host': 'app.test',
      },
      body: JSON.stringify({ email: 'a@b.com', password: 'pw' }),
    }) as unknown as NextRequest;
    const res = await POST(r);
    expect(res.status).toBe(403);
    expect(signInMock).not.toHaveBeenCalled();
    expect(checkRateLimitMock).not.toHaveBeenCalled();
  });

  it('short-circuits with the limiter response (429) before authenticating', async () => {
    const { NextResponse } = await import('next/server');
    checkRateLimitMock.mockResolvedValue(
      NextResponse.json(
        { ok: false, error: { message: 'Too many requests', code: 'rate_limited' } },
        { status: 429 },
      ),
    );
    const res = await POST(makeReq({ email: 'a@b.com', password: 'pw' }));
    expect(res.status).toBe(429);
    expect(signInMock).not.toHaveBeenCalled();
  });
});
