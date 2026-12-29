import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { audit } from '@/lib/audit/log';

export const dynamic = 'force-dynamic';

/**
 * POST /api/agent/[id]/revoke — stop trusting a Camera Helper's credentials.
 *
 * Pairing mints a long-lived bearer token into one facility PC's OS keychain,
 * and until now nothing could take it back. A helper machine that was replaced,
 * repurposed, or walked out of the building kept a working identity for the
 * organization forever, with the only remedy being a hand-written DELETE that
 * would also destroy the camera history hanging off the row.
 *
 * Called through the cookie-bound RLS client so `auth.uid()` inside
 * `revoke_agent` is the real admin — a service-role client would make the
 * function's own admin check meaningless.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) {
      return fail('Only an admin can disconnect a camera runtime.', 403, 'forbidden');
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { id } = await params;
    // p_agent_id is a uuid column; a non-uuid path segment would reach Postgres and
    // come back as 22P02 -> a 500 for what is really a bad URL.
    if (!z.string().uuid().safeParse(id).success) {
      return fail('Camera runtime not found', 404, 'not_found');
    }

    const supabase = await createClient();
    const { error } = await supabase.rpc('revoke_agent', { p_agent_id: id });
    if (error) return fromRpcError(error);
    await audit(session, 'camera_agent_revoked', { target_type: 'agent', target_id: id });
    return ok({ revoked: true });
  } catch (e) {
    return fromError(e);
  }
}
