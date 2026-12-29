import { NextResponse, type NextRequest } from 'next/server';
import type { EmailOtpType } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/server';
import { safeRedirectPath } from '@/lib/url/safe-redirect';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { redirectAfterAuth } from '@/lib/auth/post-auth-redirect';
import { signInLimitMessage } from '@/lib/auth/error-messages';

/**
 * Cross-device email-confirmation / password-recovery landing (PM-380).
 *
 * Unlike /auth/callback (PKCE `exchangeCodeForSession`, which needs the
 * `code_verifier` cookie that only exists on the device that requested the
 * link), `verifyOtp({ type, token_hash })` establishes the session from the
 * emailed token alone — so a reset link requested on a desktop still works when
 * opened on a phone.
 *
 * The recovery email template (Supabase → Auth → Email Templates) points here:
 *   {{ .SiteURL }}/auth/confirm?token_hash={{ .TokenHash }}&type=recovery&next=/auth/reset
 * /auth/callback stays the PKCE path for OAuth. Auth emails use this route so
 * the visible link remains on the ProcureMate domain and works cross-device.
 */

// EmailOtpType values Supabase can hand us via a confirmation link. Validated so
// an attacker can't drive verifyOtp with an arbitrary `type` string.
const ALLOWED_OTP_TYPES = [
  'recovery',
  'email',
  'signup',
  'invite',
  'magiclink',
  'email_change',
] as const satisfies readonly EmailOtpType[];

function isEmailOtpType(v: string | null): v is EmailOtpType {
  return v !== null && (ALLOWED_OTP_TYPES as readonly string[]).includes(v);
}

export async function GET(request: NextRequest) {
  const { searchParams, origin } = new URL(request.url);
  // Same looser `auth` tier as /auth/callback: this is a single-use token
  // confirmation, not a password guess, so keying it like the password routes
  // would lock out a shared-NAT office.
  const limited = await checkRateLimit(rateLimiters.auth, getClientIp(request));
  if (limited) {
    return NextResponse.redirect(
      `${origin}/login?error=${encodeURIComponent(signInLimitMessage(limited.status))}`,
    );
  }

  const tokenHash = searchParams.get('token_hash');
  const type = searchParams.get('type');
  const errorParam = searchParams.get('error_description') ?? searchParams.get('error');
  // Same-origin relative path, parsed against the real request origin (immune to
  // `//evil.com` smuggling) — see lib/url/safe-redirect.
  // Magic-link templates pass Supabase's same-origin RedirectTo so an invited
  // teammate returns to the exact invite page. Recovery uses the simpler `next`.
  // Both flow through the same parsed-origin guard; an off-site RedirectTo is
  // discarded rather than becoming a post-login open redirect.
  const next = safeRedirectPath(
    searchParams.get('redirect_to') ?? searchParams.get('next'),
    origin,
  );

  if (errorParam) {
    return NextResponse.redirect(`${origin}/login?error=${encodeURIComponent(errorParam)}`);
  }
  if (!tokenHash || !isEmailOtpType(type)) {
    return NextResponse.redirect(
      `${origin}/login?error=${encodeURIComponent('Invalid or expired confirmation link')}`,
    );
  }

  const supabase = await createClient();
  const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash });
  if (error) {
    return NextResponse.redirect(`${origin}/login?error=${encodeURIComponent(error.message)}`);
  }

  // Session established; the post-auth gate (recovery handoff, org routing) is
  // shared with /auth/callback so the two entry points can't drift.
  return redirectAfterAuth(supabase, origin, next);
}
