import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';

export const dynamic = 'force-dynamic';

const schema = z.object({
  email: z.string().email(),
  password: z.string().min(1),
});

/**
 * Server-side password sign-in. Exists so the credential check sits behind our
 * app-layer rate limiter (5 attempts / 15 min / IP) instead of the browser
 * calling Supabase Auth directly, where we can't throttle it. On success the
 * Supabase server client writes the session cookies onto this response, so the
 * client just needs a full-page navigation to land authenticated.
 */
export async function POST(req: NextRequest) {
  const csrf = assertSameOrigin(req);
  if (csrf) return csrf;
  try {
    const { email, password } = schema.parse(await req.json());
    // Key the 5/15min limit by IP + account so one user's typos can't lock out
    // coworkers behind the same NAT. Cloudflare's edge limiter (100/min/IP)
    // backstops distributed stuffing across many accounts.
    const limited = await checkRateLimit(
      rateLimiters.login,
      `login:${getClientIp(req)}:${email.toLowerCase()}`,
    );
    if (limited) return limited;
    const supabase = await createClient();
    const { error } = await supabase.auth.signInWithPassword({ email, password });
    if (error) {
      // Pass Supabase's message through (matches the prior client-side UX:
      // "Invalid login credentials", "Email not confirmed", …). The 401 +
      // generic code keeps callers from branching on copy.
      return fail(error.message, 401, 'invalid_credentials');
    }
    return ok({ signedIn: true });
  } catch (err) {
    return fromError(err);
  }
}
