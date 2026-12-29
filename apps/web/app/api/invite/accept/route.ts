import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { readVerifiedUser } from '@/lib/auth/verified-user';

const schema = z.object({ token: z.string().uuid() });

/**
 * Accept a teammate invitation. The caller must be signed in as the invited email
 * (verified inside accept_invitation, migration 0044). On success the caller's
 * single org becomes the inviting org.
 */
export async function POST(req: NextRequest) {
  // 5/15min/IP on invitation-token submissions (defense in depth on the UUID).
  const limited = await checkRateLimit(rateLimiters.login, `invite-accept:${getClientIp(req)}`);
  if (limited) return limited;

  try {
    const { token } = schema.parse(await req.json());
    const supabase = await createClient();

    const user = await readVerifiedUser(supabase);
    if (!user) return fail('Sign in to accept this invitation', 401);

    const { data: orgId, error } = await supabase.rpc('accept_invitation', { p_token: token });
    if (error || !orgId) {
      return fail(error?.message ?? 'Could not accept invitation', 400);
    }
    return ok({ organizationId: orgId });
  } catch (err) {
    return fromError(err);
  }
}
