import { describe, it, expect, vi, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { legalConsentMetadata, LEGAL_CONSENT_VERSION } from '@procuremate/shared-types';
import { AuthApiError, AuthRetryableFetchError } from '@supabase/supabase-js';

const getUserMock = vi.hoisted(() => vi.fn());

vi.mock('@supabase/ssr', () => ({
  createServerClient: vi.fn(() => ({ auth: { getUser: getUserMock } })),
}));

import { updateSession } from '../middleware';

function reqFor(path: string): NextRequest {
  return new NextRequest(`http://test${path}`);
}

const locationOf = (res: Response): string | null => res.headers.get('location');

beforeEach(() => {
  vi.clearAllMocks();
});

describe('temporary authentication failures', () => {
  it.each(['/inventory?room=one', '/login?redirect=%2Finventory', '/'])(
    'offers recovery instead of a signed-out page at %s',
    async (path) => {
      getUserMock.mockResolvedValue({
        data: { user: null },
        error: new AuthRetryableFetchError('Service unavailable', 503),
      });

      const response = await updateSession(reqFor(path));

      expect(response.status).toBe(503);
      expect(locationOf(response)).toBeNull();
      const recovery = new URL(response.headers.get('x-middleware-rewrite')!);
      expect(recovery.pathname).toBe('/auth/unavailable');
      expect(recovery.searchParams.get('next')).toBe(path);
      expect(response.headers.get('cache-control')).toContain('no-store');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(getUserMock).toHaveBeenCalledTimes(1);
    },
  );

  it('preserves freshly rotated cookies if the subsequent user check fails', async () => {
    getUserMock.mockImplementation(async () => {
      const options = vi.mocked(createServerClient).mock.calls.at(-1)![2];
      if (!('setAll' in options.cookies)) throw new Error('Missing cookie writer');
      await options.cookies.setAll!(
        [
          {
            name: 'sb-test-auth-token',
            value: 'rotated-session',
            options: { path: '/', maxAge: 3600 },
          },
        ],
        {},
      );
      return {
        data: { user: null },
        error: new AuthRetryableFetchError('Service unavailable', 503),
      };
    });

    const response = await updateSession(reqFor('/dashboard'));

    expect(response.status).toBe(503);
    expect(response.cookies.get('sb-test-auth-token')?.value).toBe('rotated-session');
  });

  it('keeps the recovery screen reachable while auth is unavailable', async () => {
    getUserMock.mockRejectedValue(new TypeError('fetch failed'));
    const response = await updateSession(reqFor('/auth/unavailable?next=%2Finventory'));
    expect(response.headers.get('x-middleware-rewrite')).toBeNull();
    expect(locationOf(response)).toBeNull();
    expect(getUserMock).not.toHaveBeenCalled();
  });

  it('does not extend the recovery bypass to other auth paths', async () => {
    getUserMock.mockRejectedValue(new TypeError('fetch failed'));
    expect((await updateSession(reqFor('/auth/unavailable-other'))).status).toBe(503);
    expect(getUserMock).toHaveBeenCalledTimes(1);
  });

  it('forwards the request id to the recovery page', async () => {
    getUserMock.mockResolvedValue({
      data: { user: null },
      error: new AuthRetryableFetchError('Service unavailable', 503),
    });
    const response = await updateSession(reqFor('/dashboard'), 'recovery-request-id');
    expect(response.headers.get('x-middleware-request-x-request-id')).toBe('recovery-request-id');
  });

  it('still sends a revoked session to login', async () => {
    getUserMock.mockResolvedValue({
      data: { user: null },
      error: new AuthApiError('Invalid refresh token', 400, 'refresh_token_not_found'),
    });
    const response = await updateSession(reqFor('/inventory?room=one'));
    expect(new URL(locationOf(response)!).pathname).toBe('/login');
  });
});

describe('account consent', () => {
  it('keeps returning accepted users on their protected destination', async () => {
    getUserMock.mockResolvedValue({
      data: {
        user: {
          id: 'u1',
          user_metadata: legalConsentMetadata(LEGAL_CONSENT_VERSION, '2026-09-27T00:00:00Z'),
        },
      },
    });
    expect(locationOf(await updateSession(reqFor('/inventory?room=one')))).toBeNull();
  });
  it.each([{}, legalConsentMetadata('old', '2026-01-01T00:00:00Z')])(
    'preserves the full destination when acceptance is absent or outdated',
    async (user_metadata) => {
      getUserMock.mockResolvedValue({ data: { user: { id: 'u2', user_metadata } } });
      const response = await updateSession(reqFor('/inventory?room=one'));
      const destination = new URL(locationOf(response)!);
      expect(destination.pathname).toBe('/auth/consent');
      expect(destination.searchParams.get('next')).toBe('/inventory?room=one');
    },
  );
  it.each([
    '/auth/consent?next=%2Finventory',
    '/auth/reset',
    '/terms',
    '/billing-terms',
    '/privacy',
    '/account-deletion',
  ])('leaves %s reachable without creating a redirect loop', async (path) => {
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1', user_metadata: {} } } });
    expect(locationOf(await updateSession(reqFor(path)))).toBeNull();
  });
});

describe('updateSession — auth gating', () => {
  it.each(['/login', '/signup', '/forgot-password'])(
    'retains persistent refreshed cookies when redirecting from %s',
    async (path) => {
      const expires = new Date('2030-01-01T00:00:00Z');
      getUserMock.mockImplementation(async () => {
        const options = vi.mocked(createServerClient).mock.calls.at(-1)![2];
        if (!('setAll' in options.cookies)) throw new Error('Missing cookie writer');
        await options.cookies.setAll!(
          [
            {
              name: 'sb-test-auth-token',
              value: 'refreshed-session',
              options: { path: '/', maxAge: 3600, expires, sameSite: 'lax', secure: true },
            },
          ],
          {},
        );
        return { data: { user: { id: 'u1' } } };
      });

      const response = await updateSession(reqFor(path));

      expect(locationOf(response)).toBe('http://test/dashboard');
      expect(response.cookies.get('sb-test-auth-token')).toMatchObject({
        value: 'refreshed-session',
        path: '/',
        maxAge: 3600,
        sameSite: 'lax',
        secure: true,
      });
      expect(response.headers.get('set-cookie')).toContain('Expires=');
    },
  );

  it('preserves cookie deletion when an expired session redirects to login', async () => {
    getUserMock.mockImplementation(async () => {
      const options = vi.mocked(createServerClient).mock.calls.at(-1)![2];
      if (!('setAll' in options.cookies)) throw new Error('Missing cookie writer');
      await options.cookies.setAll!(
        [{ name: 'sb-test-auth-token', value: '', options: { path: '/', maxAge: 0 } }],
        {},
      );
      return { data: { user: null } };
    });

    const response = await updateSession(reqFor('/dashboard'));

    expect(new URL(locationOf(response)!).pathname).toBe('/login');
    expect(response.cookies.get('sb-test-auth-token')).toMatchObject({ value: '', maxAge: 0 });
  });

  it.each(['/signup?plan=pro', '/login?plan=pro'])(
    'keeps selected plan for an already signed-in visitor to %s',
    async (path) => {
      getUserMock.mockResolvedValue({ data: { user: { id: 'u1' } } });
      const res = await updateSession(reqFor(path));
      expect(locationOf(res)).toBe('http://test/onboarding?plan=pro');
    },
  );

  it('ignores invalid plan interest and preserves explicit safe redirects', async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1' } } });
    expect(locationOf(await updateSession(reqFor('/signup?plan=enterprise')))).toBe(
      'http://test/dashboard',
    );
    expect(
      locationOf(
        await updateSession(reqFor('/login?plan=pro&redirect=%2Finvite%2Faccept%3Ftoken%3Dabc')),
      ),
    ).toBe('http://test/invite/accept?token=abc');
  });

  it('lets an unauthenticated invitee reach /invite/accept without bouncing to /login', async () => {
    // An invitee clicking the email link has no account yet, so getUser() is null.
    // The accept page itself handles account creation (OTP), so middleware must
    // not redirect it to /login (which strips the token and dead-ends them).
    getUserMock.mockResolvedValue({ data: { user: null } });
    const res = await updateSession(reqFor('/invite/accept?token=abc-123'));
    expect(locationOf(res)).toBeNull();
  });

  it('lets Apple fetch the public app-site association without bouncing to /login', async () => {
    getUserMock.mockResolvedValue({ data: { user: null } });
    const res = await updateSession(reqFor('/.well-known/apple-app-site-association'));
    expect(locationOf(res)).toBeNull();
  });

  it('lets the public mobile continuation page preserve its complete signed return token', async () => {
    getUserMock.mockResolvedValue({ data: { user: null } });
    const res = await updateSession(reqFor('/mobile-continue?token=header.payload.signature'));

    expect(locationOf(res)).toBeNull();
  });

  it('lets an unauthenticated visitor reach the desktop download page', async () => {
    getUserMock.mockResolvedValue({ data: { user: null } });

    const res = await updateSession(reqFor('/desktop'));

    expect(locationOf(res)).toBeNull();
  });

  it('lets a signed-out customer reach the app support page', async () => {
    getUserMock.mockResolvedValue({ data: { user: null } });

    const res = await updateSession(reqFor('/support'));

    expect(locationOf(res)).toBeNull();
  });

  it('does not make similarly named support routes public', async () => {
    getUserMock.mockResolvedValue({ data: { user: null } });

    const res = await updateSession(reqFor('/support-admin'));

    expect(new URL(locationOf(res)!).pathname).toBe('/login');
  });

  it('still bounces an unauthenticated visitor from a protected page to /login', async () => {
    getUserMock.mockResolvedValue({ data: { user: null } });
    const res = await updateSession(reqFor('/dashboard'));
    const loc = locationOf(res);
    expect(loc).not.toBeNull();
    expect(new URL(loc!).pathname).toBe('/login');
  });

  it('lets an authenticated user reach /invite/accept', async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1' } } });
    const res = await updateSession(reqFor('/invite/accept?token=abc-123'));
    expect(locationOf(res)).toBeNull();
  });

  it('preserves a signed mobile continuation token when login redirects an authenticated user', async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1' } } });
    const redirect = encodeURIComponent('/mobile-continue?token=header.payload.signature');
    const res = await updateSession(reqFor(`/login?redirect=${redirect}`));

    expect(locationOf(res)).toBe('http://test/mobile-continue?token=header.payload.signature');
  });

  it('rejects an external authenticated return URL', async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1' } } });
    const redirect = encodeURIComponent('//attacker.example/steal');
    const res = await updateSession(reqFor(`/login?redirect=${redirect}`));

    expect(locationOf(res)).toBe('http://test/dashboard');
  });

  it('rejects a backslash-normalized external authenticated return URL', async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1' } } });
    const redirect = encodeURIComponent('/\\attacker.example/steal');
    const res = await updateSession(reqFor(`/login?redirect=${redirect}`));

    expect(locationOf(res)).toBe('http://test/dashboard');
  });
});

describe('updateSession — the login bounce round-trip', () => {
  // The bounce has to carry the QUERY STRING, not just the path. A customer
  // returning from Stripe Checkout lands on
  // /settings/ai-usage?credit_session=cs_x with an expired cookie; if the
  // bounce keeps only the pathname, the session id is gone by the time they
  // log back in and the fast-path grant never runs. They have paid, and the
  // credit only appears if the webhook happens to arrive.

  it('preserves the query string of the page it bounced away from', async () => {
    getUserMock.mockResolvedValue({ data: { user: null } });
    const res = await updateSession(reqFor('/settings/ai-usage?credit_session=cs_test_123'));
    const url = new URL(locationOf(res)!);
    expect(url.pathname).toBe('/login');
    expect(url.searchParams.get('redirect')).toBe('/settings/ai-usage?credit_session=cs_test_123');
  });

  it('does not copy the original query params onto /login itself', async () => {
    // nextUrl.clone() carries the source query, so without clearing it the
    // session id is smeared across the login URL as well as the redirect param.
    getUserMock.mockResolvedValue({ data: { user: null } });
    const res = await updateSession(reqFor('/settings/ai-usage?credit_session=cs_test_123'));
    const url = new URL(locationOf(res)!);
    expect(url.searchParams.get('credit_session')).toBeNull();
    expect([...url.searchParams.keys()]).toEqual(['redirect']);
  });

  it('sends the user back to the full path AND query after logging in', async () => {
    // The other half of the round-trip. Assigning the stored value to
    // url.pathname percent-encodes the '?', producing a 404 path that literally
    // contains "%3Fcredit_session".
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1' } } });
    const res = await updateSession(
      reqFor('/login?redirect=%2Fsettings%2Fai-usage%3Fcredit_session%3Dcs_test_123'),
    );
    const url = new URL(locationOf(res)!);
    expect(url.pathname).toBe('/settings/ai-usage');
    expect(url.searchParams.get('credit_session')).toBe('cs_test_123');
  });

  it('still defaults to /dashboard when there is no redirect param', async () => {
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1' } } });
    const res = await updateSession(reqFor('/login'));
    expect(new URL(locationOf(res)!).pathname).toBe('/dashboard');
  });

  it.each([
    ['an absolute off-origin URL', 'https://evil.example/steal'],
    ['a protocol-relative URL', '//evil.example/steal'],
    ['a tab-smuggled protocol-relative URL', '/\t/evil.example'],
  ])('refuses to follow %s after login', async (_label, target) => {
    // Widening the bounce to carry a full relative URL is exactly the change
    // that turns this into an open redirect if the value is used unparsed:
    // assigning to url.pathname could never leave the origin, but resolving the
    // stored string can. Post-login is the highest-value moment to phish.
    getUserMock.mockResolvedValue({ data: { user: { id: 'u1' } } });
    const res = await updateSession(reqFor(`/login?redirect=${encodeURIComponent(target)}`));
    const url = new URL(locationOf(res)!);
    expect(url.origin).toBe('http://test');
    expect(url.pathname).toBe('/dashboard');
  });
});
