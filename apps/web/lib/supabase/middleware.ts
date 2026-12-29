import { createServerClient, type CookieOptions } from '@supabase/ssr';
import { NextResponse, type NextRequest } from 'next/server';
import { REQUEST_ID_HEADER } from '@/lib/observability/request-id';
import { safeRedirectPath } from '@/lib/url/safe-redirect';
import type { Database } from '@procuremate/shared-types/database.types';
import { isBillingPlan } from '@/lib/billing/pricing';
import { hasCurrentLegalConsent } from '@procuremate/shared-types';
import { legalConsentPath } from '@/lib/auth/legal-consent';
import { readVerifiedUser } from '@/lib/auth/verified-user';
import {
  AUTH_UNAVAILABLE_PATH,
  SessionUnavailableError,
  sessionUnavailablePath,
} from '@/lib/auth/session-unavailable';

const PUBLIC_PATHS = [
  '/',
  '/login',
  '/signup',
  '/forgot-password',
  '/pricing',
  '/desktop',
  '/security',
  '/privacy',
  '/support',
  '/account-deletion',
  '/terms',
  '/billing-terms',
  '/auth',
  // Mobile opens authenticated web-only destinations through a short-lived,
  // signed assertion. This page must run while logged out so it can preserve
  // the complete token through the login redirect.
  '/mobile-continue',
  // Apple fetches this file without a ProcureMate session to verify the
  // universal-link domain. Redirecting it to /login silently disables links.
  '/.well-known/apple-app-site-association',
  // Google's counterpart for Android App Links verification — same rule:
  // the verifier has no session, and a login redirect silently kills links.
  '/.well-known/assetlinks.json',
  // Teammate-invite accept page: the invitee has no account yet, so it must be
  // reachable while logged out — it creates the account (OTP) before they join.
  // Bouncing it to /login strips the token and dead-ends the invite.
  '/invite',
  // Permanent supply-room QR landing page. Scanned by staff with no account, so
  // it must be reachable logged out. The predicate below matches exactly '/r' or
  // any '/r/<token>' — never '/reports' etc. The /api/room-qr/* endpoints already
  // bypass updateSession because middleware.ts short-circuits all /api/* paths.
  '/r',
  // PWA / static assets — must not redirect to /login or the browser fails
  // to load them and surfaces noisy SW + manifest errors in the console.
  '/manifest.json',
  '/sw.js',
  '/favicon.ico',
  '/icon.png',
  '/apple-icon.png',
];

// Paths an authenticated user should never see — bounce them to the app instead
// of letting them stare at a login form they're already past.
const AUTH_PATHS = ['/login', '/signup', '/forgot-password'];

export async function updateSession(request: NextRequest, requestId?: string) {
  // Rebuild the forwarded headers on every `next()`: `setAll` below mutates
  // `request.cookies` (and therefore the cookie header) before rebuilding the
  // response, so a headers object captured once would go stale. Mutating
  // `request.headers` in place is not an option — header guards make that
  // unreliable across runtimes.
  const nextWithRequestId = () => {
    if (!requestId) return NextResponse.next({ request });
    const forwarded = new Headers(request.headers);
    forwarded.set(REQUEST_ID_HEADER, requestId);
    return NextResponse.next({ request: { headers: forwarded } });
  };
  let response = nextWithRequestId();
  const path = request.nextUrl.pathname;
  // The recovery screen must render even while Supabase cannot answer.
  if (path === AUTH_UNAVAILABLE_PATH) {
    response.headers.set('Cache-Control', 'private, no-store');
    return response;
  }

  const supabase = createServerClient<Database>(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet: { name: string; value: string; options: CookieOptions }[]) {
          cookiesToSet.forEach(({ name, value }) => request.cookies.set(name, value));
          response = nextWithRequestId();
          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  let user;
  try {
    user = await readVerifiedUser(supabase);
  } catch (error) {
    if (!(error instanceof SessionUnavailableError)) throw error;
    const recovery = new URL(
      sessionUnavailablePath(`${path}${request.nextUrl.search}`, request.nextUrl.origin),
      request.nextUrl.origin,
    );
    const forwarded = new Headers(request.headers);
    if (requestId) forwarded.set(REQUEST_ID_HEADER, requestId);
    const unavailable = NextResponse.rewrite(recovery, {
      status: 503,
      request: { headers: forwarded },
      headers: { 'Cache-Control': 'private, no-store', 'Retry-After': '3' },
    });
    // Refresh may have succeeded before the verified /user request failed.
    response.cookies.getAll().forEach((cookie) => unavailable.cookies.set(cookie));
    return unavailable;
  }

  const isPublic = PUBLIC_PATHS.some((p) => p === path || path.startsWith(p + '/'));
  const isAuthPath = AUTH_PATHS.some((p) => p === path || path.startsWith(p + '/'));

  // Helper: redirect WITHOUT dropping the refreshed Supabase auth cookies that
  // getUser() may have just written to `response`. NextResponse.redirect() makes
  // a fresh response, so we must copy the cookies over or the browser keeps
  // sending the expired access token and gets bounced back to /login.
  const redirectKeepingCookies = (url: URL) => {
    const redirect = NextResponse.redirect(url);
    response.cookies.getAll().forEach((c) => {
      redirect.cookies.set(c);
    });
    return redirect;
  };

  if (user && isAuthPath) {
    // safeRedirectPath resolves the stored value and rejects anything that
    // lands off-origin. It is load-bearing here: the value below carries a full
    // relative URL, so using it unparsed would be an open redirect at the exact
    // moment a user has just entered their password. (The same helper guards
    // the OAuth callback and the login form — this was the last consumer that
    // rolled its own.)
    const plan = request.nextUrl.searchParams.get('plan');
    const target = safeRedirectPath(
      request.nextUrl.searchParams.get('redirect') ??
        (isBillingPlan(plan) && path !== '/forgot-password'
          ? `/onboarding?plan=${plan}`
          : undefined),
      request.nextUrl.origin,
    );
    return redirectKeepingCookies(new URL(target, request.nextUrl.origin));
  }

  if (!user && !isPublic) {
    const url = request.nextUrl.clone();
    url.pathname = '/login';
    // Carry the query string too, not just the path. A customer bounced off
    // /settings/ai-usage?credit_session=cs_x loses the Stripe session id
    // otherwise, and with it the fast-path credit grant they already paid for.
    // Clear the search first: clone() copies the source query, which would
    // otherwise smear those same params across /login itself.
    const target = `${path}${request.nextUrl.search}`;
    url.search = '';
    url.searchParams.set('redirect', target);
    return redirectKeepingCookies(url);
  }

  if (user && !isPublic && !hasCurrentLegalConsent(user.user_metadata)) {
    return redirectKeepingCookies(
      new URL(legalConsentPath(`${path}${request.nextUrl.search}`), request.nextUrl.origin),
    );
  }

  return response;
}
