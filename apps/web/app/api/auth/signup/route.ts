import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { getRequestOrigin } from '@/lib/url/origin';
import { friendlyAuthError } from '@/lib/auth/error-messages';
import { PLAN_IDS } from '@/lib/billing/pricing';

export const dynamic = 'force-dynamic';

const schema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
  plan: z.enum(PLAN_IDS).optional(),
});

/**
 * Server-side account creation, behind the login rate limiter (5 / 15 min / IP)
 * so signup can't be hammered from the browser. Returns a status the client
 * acts on:
 *   - `confirm_email` — verification required (also returned for a duplicate
 *     signup, so the response can't be used to enumerate existing accounts).
 *   - `signed_in`     — session established; cookies are written on the response.
 */
export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;
  try {
    const { email, password, plan } = schema.parse(await req.json());
    // 5/15min keyed by IP + account (see login route). Cloudflare's edge limiter
    // backstops cross-account abuse from a single IP.
    const limited = await checkRateLimit(
      rateLimiters.login,
      `signup:${getClientIp(req)}:${email.toLowerCase()}`,
    );
    if (limited) return limited;
    const supabase = await createClient();
    const { data, error } = await supabase.auth.signUp({
      email,
      password,
      options: {
        emailRedirectTo: `${getRequestOrigin(req)}/auth/callback`,
        // Email templates may omit RedirectTo. Confirmation can recover this
        // preference from auth metadata; it never changes paid entitlements.
        ...(plan ? { data: { signup_plan: plan } } : {}),
      },
    });

    if (error) {
      // No email enumeration: a duplicate-signup attempt gets the SAME neutral
      // response as a brand-new signup.
      if (/already registered|already exists|already in use/i.test(error.message)) {
        return ok({ status: 'confirm_email' });
      }
      return fail(friendlyAuthError(error.message, 'Signup failed'), 400, 'signup_failed');
    }
    if (!data.user) return fail('Signup failed', 400, 'signup_failed');
    if (!data.session) return ok({ status: 'confirm_email' });
    return ok({ status: 'signed_in', userId: data.user.id });
  } catch (err) {
    return fromError(err);
  }
}
