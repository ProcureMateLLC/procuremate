import { legalConsentMetadata, LEGAL_CONSENT_VERSION } from '@procuremate/shared-types';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { NextRequest } from 'next/server';
import { AuthRetryableFetchError } from '@supabase/supabase-js';

const exchangeMock = vi.hoisted(() => vi.fn());
const getUserMock = vi.hoisted(() => vi.fn());
const maybeSingleMock = vi.hoisted(() => vi.fn());
const checkRateLimitMock = vi.hoisted(() => vi.fn());

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(() =>
    Promise.resolve({
      auth: { exchangeCodeForSession: exchangeMock, getUser: getUserMock },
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
  return new Request(`${ORIGIN}/auth/callback${query}`) as unknown as NextRequest;
}

function location(res: Response): string {
  return res.headers.get('location') ?? '';
}

beforeEach(() => {
  vi.clearAllMocks();
  checkRateLimitMock.mockResolvedValue(null);
  exchangeMock.mockResolvedValue({ error: null });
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

describe('GET /auth/callback', () => {
  it('recovers a temporary user lookup failure without replaying the consumed sign-in code', async () => {
    getUserMock.mockResolvedValue({
      data: { user: null },
      error: new AuthRetryableFetchError('Service unavailable', 503),
    });
    const response = await GET(makeReq('?code=single-use&next=%2Finventory%3Froom%3Done'));
    const destination = new URL(location(response));
    expect(destination.pathname).toBe('/auth/unavailable');
    expect(destination.searchParams.get('next')).toBe('/inventory?room=one');
    expect(location(response)).not.toContain('single-use');
    expect(exchangeMock).toHaveBeenCalledTimes(1);
  });

  it('recovers a failed workspace lookup instead of starting onboarding for an existing account', async () => {
    maybeSingleMock.mockResolvedValue({ data: null, error: { message: 'Database unavailable' } });
    const response = await GET(makeReq('?code=single-use&next=%2Finventory'));
    const destination = new URL(location(response));
    expect(destination.pathname).toBe('/auth/unavailable');
    expect(destination.searchParams.get('next')).toBe('/inventory');
  });

  it('sends first-time OAuth accounts through saved consent while preserving plan interest', async () => {
    getUserMock.mockResolvedValue({
      data: { user: { id: 'new-user', user_metadata: { signup_plan: 'pro' } } },
    });
    maybeSingleMock.mockResolvedValue({ data: null });
    const target = new URL(location(await GET(makeReq('?code=abc'))));
    expect(target.pathname).toBe('/auth/consent');
    expect(target.searchParams.get('next')).toBe('/onboarding?plan=pro');
  });
  it.each(['provider_error', 'exchange_error', 'missing_code', 'limited', 'missing_user'])(
    'retains the selected plan after %s so login can retry it',
    async (failure) => {
      if (failure === 'exchange_error')
        exchangeMock.mockResolvedValue({ error: { message: 'Expired code' } });
      if (failure === 'limited')
        checkRateLimitMock.mockResolvedValue(new Response(null, { status: 429 }));
      if (failure === 'missing_user') getUserMock.mockResolvedValue({ data: { user: null } });
      const query = new URLSearchParams({ next: '/onboarding?plan=pro' });
      if (failure !== 'missing_code') query.set('code', 'abc');
      if (failure === 'provider_error') query.set('error', 'access_denied');
      const destination = new URL(location(await GET(makeReq(`?${query}`))));
      expect(destination.pathname).toBe('/login');
      expect(destination.searchParams.get('redirect')).toBe('/onboarding?plan=pro');
      expect(destination.searchParams.get('error')).toBeTruthy();
    },
  );

  it('tells a limiter outage apart from the person trying too often', async () => {
    checkRateLimitMock.mockResolvedValue(new Response(null, { status: 503 }));
    const outage = new URL(location(await GET(makeReq('?code=abc'))));
    expect(outage.pathname).toBe('/login');
    expect(outage.searchParams.get('error')).toMatch(/temporarily unavailable/i);

    checkRateLimitMock.mockResolvedValue(new Response(null, { status: 429 }));
    const denied = new URL(location(await GET(makeReq('?code=abc'))));
    expect(denied.searchParams.get('error')).toMatch(/too many attempts/i);
  });

  it('sanitizes an external target even on an OAuth error', async () => {
    const query = new URLSearchParams({
      error: 'access_denied',
      next: '//evil.example/onboarding?plan=pro',
    });
    const destination = new URL(location(await GET(makeReq(`?${query}`))));
    expect(destination.origin).toBe(ORIGIN);
    expect(destination.searchParams.get('redirect')).toBe('/dashboard');
  });

  it('preserves the selected onboarding plan ahead of stale signup metadata', async () => {
    maybeSingleMock.mockResolvedValue({ data: null });
    getUserMock.mockResolvedValue({
      data: {
        user: {
          id: 'u1',
          user_metadata: {
            ...legalConsentMetadata(LEGAL_CONSENT_VERSION, '2026-09-27T00:00:00Z'),
            signup_plan: 'starter',
          },
        },
      },
    });
    const res = await GET(makeReq('?code=abc&next=%2Fonboarding%3Fplan%3Dpro'));
    expect(location(res)).toBe(`${ORIGIN}/onboarding?plan=pro`);
  });

  it('does not carry arbitrary onboarding query values through auth', async () => {
    maybeSingleMock.mockResolvedValue({ data: null });
    const res = await GET(
      makeReq('?code=abc&next=%2Fonboarding%3Fplan%3Denterprise%26charge%3Dtrue'),
    );
    expect(location(res)).toBe(`${ORIGIN}/onboarding`);
  });

  it('returns desktop OAuth to the app without exchanging its PKCE code in the browser', async () => {
    const res = await GET(
      makeReq(`?code=desktop-code&desktop_state=${'a'.repeat(64)}&next=/inventory`),
    );
    expect(new URL(location(res)).pathname).toBe('/auth/desktop');
    expect(new URL(location(res)).searchParams.get('code')).toBe('desktop-code');
    expect(exchangeMock).not.toHaveBeenCalled();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('returns Google cancellation to desktop and rejects an invalid state', async () => {
    const res = await GET(makeReq(`?error=access_denied&desktop_state=${'a'.repeat(64)}`));
    expect(new URL(location(res)).pathname).toBe('/auth/desktop');
    const invalid = await GET(makeReq('?code=abc&desktop_state=bad'));
    expect(new URL(location(invalid)).pathname).toBe('/login');
    expect(exchangeMock).not.toHaveBeenCalled();
  });
  it('exchanges the code and redirects to next when the user has an org', async () => {
    const res = await GET(makeReq('?code=abc&next=/inventory'));
    expect(exchangeMock).toHaveBeenCalledWith('abc');
    expect(location(res)).toBe(`${ORIGIN}/inventory`);
  });

  it('redirects a user with no org to /onboarding', async () => {
    maybeSingleMock.mockResolvedValue({ data: null });
    const res = await GET(makeReq('?code=abc&next=/inventory'));
    expect(location(res)).toBe(`${ORIGIN}/onboarding`);
  });

  it('honors next=/auth/reset even for a user with no org (password recovery)', async () => {
    // A recovery handoff must always reach the new-password form; the org gate
    // must not divert it to /onboarding or the reset silently never happens.
    maybeSingleMock.mockResolvedValue({ data: null });
    const res = await GET(makeReq('?code=abc&next=/auth/reset'));
    expect(location(res)).toBe(`${ORIGIN}/auth/reset`);
  });

  it('redirects to /login when exchangeCodeForSession fails', async () => {
    exchangeMock.mockResolvedValue({ error: { message: 'bad code' } });
    const res = await GET(makeReq('?code=abc&next=/auth/reset'));
    expect(location(res)).toContain('/login?error=');
  });

  it('redirects to /login when the code is missing', async () => {
    const res = await GET(makeReq('?next=/auth/reset'));
    expect(exchangeMock).not.toHaveBeenCalled();
    expect(location(res)).toContain('/login?error=');
  });
});
