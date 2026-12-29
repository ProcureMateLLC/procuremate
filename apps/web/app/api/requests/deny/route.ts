import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { failDecisionRpc } from '@/lib/requests/decision-error';
import { denyRequest, RequestDecisionError } from '@/lib/requests/commands';

export const dynamic = 'force-dynamic';

// The deny dialog blocks submit until a non-empty reason is typed; enforce it here too.
const schema = z.object({
  requestId: z.string().uuid(),
  reason: z.string().trim().min(1).max(500),
});

/**
 * Deny a stock request with a reason (PM-341/PM-346) — the backend the merged deny dialog
 * (#397) calls. Signed-in only. The reason is mandatory here and at the database level (a
 * bare "no" sends people back to WhatsApp to ask why). deny_request re-checks org, building
 * scope, and status under a lock.
 */
export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    // Requests are billing-guarded on every surface (mirrored on the mobile
    // request commands): a locked workspace can look, not advance.
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const { requestId, reason } = schema.parse(await req.json());
    const supabase = await createClient();
    return ok(await denyRequest(supabase, session, { requestId, reason }));
  } catch (err) {
    if (err instanceof RequestDecisionError) return failDecisionRpc(err.message);
    return fromError(err);
  }
}
