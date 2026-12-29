import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { getRequestOrigin } from '@/lib/url/origin';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

const schema = z.object({ email: z.string().email() });

/**
 * Server-side password-reset request, behind the login rate limiter
 * (5 / 15 min / IP) so reset-email sends can't be used to bomb a mailbox or
 * probe for accounts. Always returns a neutral success — the caller shows
 * "if an account exists, a link is on its way" regardless.
 */
export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;
  try {
    const { email } = schema.parse(await req.json());
    // Key by email (not IP): caps reset-email sends per mailbox even from
    // rotating IPs (anti-bombing), and never locks out a shared-NAT office.
    const limited = await checkRateLimit(rateLimiters.login, `forgot:${email.toLowerCase()}`);
    if (limited) return limited;
    const supabase = await createClient();
    // Send the recovery link through /auth/callback — the route that runs
    // exchangeCodeForSession — so a session exists before the user reaches
    // /auth/reset and calls updateUser(). Pointing straight at /auth/reset (the
    // old behavior) established no session, so the new-password save always
    // failed. /auth/callback is the redirect path allowlisted locally in
    // config.toml; the prod allowlist is Supabase-dashboard-managed and must
    // include it too (OAuth relies on the same route).
    const callback = new URL(`${getRequestOrigin(req)}/auth/callback`);
    callback.searchParams.set('next', '/auth/reset');
    // resetPasswordForEmail only *throws* on transport errors; recoverable
    // server-side failures (SMTP, quota, a redirectTo outside the allowlist)
    // resolve as a { error } object that would bypass the catch below. Log it
    // server-side so those aren't invisible, while still returning neutral
    // success so the response never reveals whether the account exists.
    const { error: resetError } = await supabase.auth.resetPasswordForEmail(email, {
      redirectTo: callback.toString(),
    });
    if (resetError) logger.error('resetPasswordForEmail returned error', { error: resetError });
    return ok({ sent: true });
  } catch (err) {
    // A malformed body is a 422; anything else stays generic so the response
    // never reveals whether the address is registered. Log it server-side so a
    // real infra failure (SMTP/Supabase outage) is visible, not silently 502'd.
    if (err instanceof z.ZodError) return fromError(err);
    logger.error('forgot-password failed', { error: err });
    return fail('Could not send a reset link. Please try again.', 502, 'reset_failed');
  }
}
