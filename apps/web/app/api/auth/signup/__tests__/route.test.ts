import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const signUpMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => Promise.resolve({ auth: { signUp: signUpMock } })),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { login: {} },
  getClientIp: () => 'test-ip',
  checkRateLimit: checkRateLimitMock,
}));

import { POST } from '../route';

function makeReq(body: unknown): NextRequest {
  return new Request('https://app.example.com/api/auth/signup', {
    method: 'POST',
    headers: { 'content-type': 'application/json', host: 'app.example.com' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  checkRateLimitMock.mockResolvedValue(null);
});

describe('POST /api/auth/signup', () => {
  it.each(['starter', 'pro'])(
    'stores %s only as signup interest for email confirmation',
    async (plan) => {
      signUpMock.mockResolvedValue({ data: { user: { id: 'u-1' }, session: null }, error: null });
      const res = await POST(makeReq({ email: 'a@b.com', password: 'password1', plan }));
      expect(res.status).toBe(200);
      expect(signUpMock).toHaveBeenCalledWith({
        email: 'a@b.com',
        password: 'password1',
        options: {
          emailRedirectTo: 'https://app.example.com/auth/callback',
          data: { signup_plan: plan },
        },
      });
    },
  );

  it.each(['enterprise', 'https://evil.example', ['pro']])(
    'rejects invalid plan interest %j',
    async (plan) => {
      const res = await POST(makeReq({ email: 'a@b.com', password: 'password1', plan }));
      expect(res.status).toBe(422);
      expect(signUpMock).not.toHaveBeenCalled();
    },
  );

  it('returns signed_in + userId when a session is established', async () => {
    signUpMock.mockResolvedValue({ data: { user: { id: 'u-1' }, session: { x: 1 } }, error: null });
    const res = await POST(makeReq({ email: 'a@b.com', password: 'password1' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { status: 'signed_in', userId: 'u-1' } });
  });

  it('returns confirm_email when no session (verification required)', async () => {
    signUpMock.mockResolvedValue({ data: { user: { id: 'u-1' }, session: null }, error: null });
    const res = await POST(makeReq({ email: 'a@b.com', password: 'password1' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { status: 'confirm_email' } });
  });

  it('neutralizes a duplicate signup as confirm_email (no enumeration)', async () => {
    signUpMock.mockResolvedValue({ data: {}, error: { message: 'User already registered' } });
    const res = await POST(makeReq({ email: 'a@b.com', password: 'password1' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { status: 'confirm_email' } });
  });

  it('rejects a short password with 422 and never calls Supabase', async () => {
    const res = await POST(makeReq({ email: 'a@b.com', password: 'short' }));
    expect(res.status).toBe(422);
    expect(signUpMock).not.toHaveBeenCalled();
  });

  it('short-circuits with the limiter response (429)', async () => {
    const { NextResponse } = await import('next/server');
    checkRateLimitMock.mockResolvedValue(
      NextResponse.json({ ok: false, error: { code: 'rate_limited' } }, { status: 429 }),
    );
    const res = await POST(makeReq({ email: 'a@b.com', password: 'password1' }));
    expect(res.status).toBe(429);
    expect(signUpMock).not.toHaveBeenCalled();
  });
});
