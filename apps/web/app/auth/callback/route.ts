import { NextResponse, type NextRequest } from 'next/server';
import { createClient } from '@/lib/supabase/server';
import { safeRedirectPath } from '@/lib/url/safe-redirect';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { redirectAfterAuth } from '@/lib/auth/post-auth-redirect';
import { desktopOAuthReturnUrl } from '@/lib/auth/desktop-oauth';
import { signInLimitMessage } from '@/lib/auth/error-messages';

export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url);
  // One same-origin target for successful login and retry after OAuth errors.
  const next = safeRedirectPath(searchParams.get('next'), origin);
  const loginError = (message: string) => {
    const login = new URL('/login', origin);
    login.searchParams.set('error', message);
    if (searchParams.has('next') && !searchParams.has('desktop_state')) {
      login.searchParams.set('redirect', next);
    }
    return NextResponse.redirect(login);
  };
  // Burst guard on the OAuth/magic-link code exchange. This is a sign-in SUCCESS
  // step (single-use Supabase-issued code), not a password attempt, so it uses
  // the looser `auth` tier (10/min/IP) — keying it at 5/15min like the password
  // routes would lock out a shared-NAT office doing Google sign-in.
  const limited = await checkRateLimit(rateLimiters.auth, getClientIp(request));
  if (limited) {
    return loginError(signInLimitMessage(limited.status));
  }
  const code = searchParams.get('code');
  const errorParam = searchParams.get('error_description') ?? searchParams.get('error');
  if (searchParams.has('desktop_state')) {
    // This request arrives in the system browser, which does not hold the
    // desktop's PKCE verifier. Return the single-use code without exchanging it.
    const appReturn = desktopOAuthReturnUrl(searchParams);
    if (!appReturn) {
      return NextResponse.redirect(`${origin}/login?error=Invalid+desktop+sign-in+response`);
    }
    const relay = new URL('/auth/desktop', origin);
    for (const [key, value] of new URL(appReturn).searchParams) {
      relay.searchParams.set(key === 'state' ? 'desktop_state' : key, value);
    }
    const response = NextResponse.redirect(relay);
    response.headers.set('Cache-Control', 'no-store');
    response.headers.set('Referrer-Policy', 'no-referrer');
    return response;
  }

  if (errorParam) {
    return loginError(errorParam);
  }

  if (!code) {
    return loginError('Missing auth code');
  }

  const supabase = await createClient();
  const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);
  if (exchangeError) {
    return loginError(exchangeError.message);
  }

  // Session is established; the post-auth gate (recovery handoff, org routing) is
  // shared with /auth/confirm so the two entry points can't drift.
  return redirectAfterAuth(supabase, origin, next);
}
