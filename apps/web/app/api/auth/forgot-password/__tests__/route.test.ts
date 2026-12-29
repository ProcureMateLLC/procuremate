import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const resetMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());
const loggerErrorMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() => Promise.resolve({ auth: { resetPasswordForEmail: resetMock } })),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { login: {} },
  checkRateLimit: checkRateLimitMock,
}));

vi.mock('@/lib/logger', () => ({ logger: { error: loggerErrorMock, warn: vi.fn() } }));

import { POST } from '../route';

function makeReq(body: unknown): NextRequest {
  return new Request('http://test/api/auth/forgot-password', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }) as unknown as NextRequest;
}

beforeEach(() => {
  vi.clearAllMocks();
  checkRateLimitMock.mockResolvedValue(null);
});

describe('POST /api/auth/forgot-password', () => {
  it('returns a neutral sent:true on success', async () => {
    resetMock.mockResolvedValue({ error: null });
    const res = await POST(makeReq({ email: 'a@b.com' }));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { sent: true } });
    expect(resetMock).toHaveBeenCalled();
  });

  it('sends the reset link through /auth/callback so the recovery code is exchanged', async () => {
    resetMock.mockResolvedValue({ error: null });
    await POST(makeReq({ email: 'a@b.com' }));
    expect(resetMock).toHaveBeenCalledOnce();
    const [, options] = resetMock.mock.calls[0] as [string, { redirectTo: string }];
    const url = new URL(options.redirectTo);
    // Must land on the code-exchange route (not /auth/reset directly, which
    // establishes no session) and hand off to the new-password form afterward.
    expect(url.pathname).toBe('/auth/callback');
    expect(url.searchParams.get('next')).toBe('/auth/reset');
  });

  it('logs a returned reset error server-side but stays neutral to the caller', async () => {
    resetMock.mockResolvedValue({ error: new Error('redirectTo not in allowlist') });
    const res = await POST(makeReq({ email: 'a@b.com' }));
    // Neutral success is preserved (no account enumeration)...
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, data: { sent: true } });
    // ...but the failure is visible in logs instead of vanishing.
    expect(loggerErrorMock).toHaveBeenCalled();
  });

  it('rejects an invalid email with 422', async () => {
    const res = await POST(makeReq({ email: 'nope' }));
    expect(res.status).toBe(422);
    expect(resetMock).not.toHaveBeenCalled();
  });

  it('stays generic (502) on a Supabase failure — no enumeration', async () => {
    resetMock.mockRejectedValue(new Error('smtp exploded for known-user@x.com'));
    const res = await POST(makeReq({ email: 'a@b.com' }));
    expect(res.status).toBe(502);
    const body = (await res.json()) as { error: { message: string } };
    expect(body.error.message).not.toContain('known-user');
  });

  it('short-circuits with the limiter response (429)', async () => {
    const { NextResponse } = await import('next/server');
    checkRateLimitMock.mockResolvedValue(
      NextResponse.json({ ok: false, error: { code: 'rate_limited' } }, { status: 429 }),
    );
    const res = await POST(makeReq({ email: 'a@b.com' }));
    expect(res.status).toBe(429);
    expect(resetMock).not.toHaveBeenCalled();
  });
});
