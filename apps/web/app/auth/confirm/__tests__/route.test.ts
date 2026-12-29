import { legalConsentMetadata, LEGAL_CONSENT_VERSION } from '@procuremate/shared-types';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';

const verifyOtpMock = vi.hoisted(() => vi.fn());
const getUserMock = vi.hoisted(() => vi.fn());
const maybeSingleMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() =>
    Promise.resolve({
      auth: { verifyOtp: verifyOtpMock, getUser: getUserMock },
      // Mirrors the .from('users').select().eq().is().maybeSingle() chain.
      from: () => ({
        select: () => ({ eq: () => ({ is: () => ({ maybeSingle: maybeSingleMock }) }) }),
      }),
    }),
  ),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimiters: { auth: {} },
  getClientIp: () => 'test-ip',
  checkRateLimit: checkRateLimitMock,
}));

import { GET } from '../route';

const ORIGIN = 'http://localhost:3000';

function makeReq(query: string): NextRequest {
  return new Request(`${ORIGIN}/auth/confirm${query}`) as unknown as NextRequest;
}

function location(res: Response): string {
  return res.headers.get('location') ?? '';
}

beforeEach(() => {
  vi.clearAllMocks();
  checkRateLimitMock.mockResolvedValue(null);
  verifyOtpMock.mockResolvedValue({ error: null });
  getUserMock.mockResolvedValue({
    data: {
      user: {
        id: 'u1',
        user_metadata: legalConsentMetadata(LEGAL_CONSENT_VERSION, '2026-09-27T00:00:00Z'),
      },
    },
  });
  maybeSingleMock.mockResolvedValue({ data: { organization_id: 'org1' } });
});

describe('GET /auth/confirm', () => {
  it('sends an unaccepted magic-link account to consent and leaves password reset reachable', async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1', user_metadata: {} } } });
    const target = new URL(
      location(await GET(makeReq('?token_hash=hh&type=magiclink&next=/inventory?room=one'))),
    );
    expect(target.pathname).toBe('/auth/consent');
    expect(target.searchParams.get('next')).toBe('/inventory?room=one');
    expect(location(await GET(makeReq('?token_hash=hh&type=recovery&next=/auth/reset')))).toBe(
      `${ORIGIN}/auth/reset`,
    );
  });
  it('tells a limiter outage apart from the person trying too often', async () => {
    checkRateLimitMock.mockResolvedValue(new Response(null, { status: 503 }));
    const outage = new URL(location(await GET(makeReq('?token_hash=hh&type=email'))));
    expect(outage.pathname).toBe('/login');
    expect(outage.searchParams.get('error')).toMatch(/temporarily unavailable/i);

    checkRateLimitMock.mockResolvedValue(new Response(null, { status: 429 }));
    const denied = new URL(location(await GET(makeReq('?token_hash=hh&type=email'))));
    expect(denied.searchParams.get('error')).toMatch(/too many attempts/i);
  });

  it('recovers selected plan from metadata when the confirmation email omits a redirect', async () => {
    maybeSingleMock.mockResolvedValue({ data: null });
    getUserMock.mockResolvedValue({
      data: {
        user: {
          id: 'u1',
          user_metadata: {
            ...legalConsentMetadata(LEGAL_CONSENT_VERSION, '2026-09-27T00:00:00Z'),
            signup_plan: 'pro',
          },
        },
      },
    });
    const res = await GET(makeReq('?token_hash=hh&type=email'));
    expect(location(res)).toBe(`${ORIGIN}/onboarding?plan=pro`);
  });

  it('ignores invalid metadata and never lets a plan preference override password recovery', async () => {
    maybeSingleMock.mockResolvedValue({ data: null });
    getUserMock.mockResolvedValue({
      data: {
        user: {
          id: 'u1',
          user_metadata: {
            ...legalConsentMetadata(LEGAL_CONSENT_VERSION, '2026-09-27T00:00:00Z'),
            signup_plan: 'https://evil.example',
          },
        },
      },
    });
    expect(location(await GET(makeReq('?token_hash=hh&type=email')))).toBe(`${ORIGIN}/onboarding`);
    getUserMock.mockResolvedValue({
      data: {
        user: {
          id: 'u1',
          user_metadata: {
            ...legalConsentMetadata(LEGAL_CONSENT_VERSION, '2026-09-27T00:00:00Z'),
            signup_plan: 'pro',
          },
        },
      },
    });
    expect(location(await GET(makeReq('?token_hash=hh&type=recovery&next=/auth/reset')))).toBe(
      `${ORIGIN}/auth/reset`,
    );
  });

  it('verifies the OTP with token_hash + type and redirects to next when the user has an org', async () => {
    const res = await GET(makeReq('?token_hash=hh&type=recovery&next=/auth/reset'));
    expect(verifyOtpMock).toHaveBeenCalledWith({ type: 'recovery', token_hash: 'hh' });
    expect(location(res)).toBe(`${ORIGIN}/auth/reset`);
  });

  it('honors next=/auth/reset even for a user with no org (cross-device recovery)', async () => {
    // The recovery handoff must reach the new-password form; the org gate must
    // not divert it to /onboarding or the reset silently never happens.
    maybeSingleMock.mockResolvedValue({ data: null });
    const res = await GET(makeReq('?token_hash=hh&type=recovery&next=/auth/reset'));
    expect(location(res)).toBe(`${ORIGIN}/auth/reset`);
  });

  it('sends a confirmed user with no org to /onboarding for a non-reset next', async () => {
    maybeSingleMock.mockResolvedValue({ data: null });
    const res = await GET(makeReq('?token_hash=hh&type=email&next=/dashboard'));
    expect(location(res)).toBe(`${ORIGIN}/onboarding`);
  });

  it('returns a magic-link user to the same-origin invite URL from the template', async () => {
    const target = encodeURIComponent(`${ORIGIN}/invite/accept?token=invite-1`);
    const res = await GET(makeReq(`?token_hash=hh&type=magiclink&redirect_to=${target}`));
    expect(verifyOtpMock).toHaveBeenCalledWith({ type: 'magiclink', token_hash: 'hh' });
    expect(location(res)).toBe(`${ORIGIN}/invite/accept?token=invite-1`);
  });

  it('rejects an off-origin magic-link redirect target', async () => {
    const target = encodeURIComponent('https://evil.example/phish');
    const res = await GET(makeReq(`?token_hash=hh&type=magiclink&redirect_to=${target}`));
    expect(location(res)).toBe(`${ORIGIN}/dashboard`);
  });

  it('redirects to /login when verifyOtp fails', async () => {
    verifyOtpMock.mockResolvedValue({ error: { message: 'expired token' } });
    const res = await GET(makeReq('?token_hash=hh&type=recovery&next=/auth/reset'));
    expect(location(res)).toContain('/login?error=');
  });

  it('rejects a missing token_hash without calling verifyOtp', async () => {
    const res = await GET(makeReq('?type=recovery&next=/auth/reset'));
    expect(verifyOtpMock).not.toHaveBeenCalled();
    expect(location(res)).toContain('/login?error=');
  });

  it('rejects an unknown OTP type without calling verifyOtp', async () => {
    const res = await GET(makeReq('?token_hash=hh&type=bogus&next=/auth/reset'));
    expect(verifyOtpMock).not.toHaveBeenCalled();
    expect(location(res)).toContain('/login?error=');
  });
});
