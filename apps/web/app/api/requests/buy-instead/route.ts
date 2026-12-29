import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { failDecisionRpc } from '@/lib/requests/decision-error';
import { buyInsteadOfRequest, RequestDecisionError } from '@/lib/requests/commands';

export const dynamic = 'force-dynamic';

const schema = z.object({
  requestId: z.string().uuid(),
  canonicalItemId: z.string().uuid(),
  quantity: z.number().int().min(1).max(1_000_000),
});

/**
 * "Buy instead" (PM-341/PM-346/PM-349): the hub can't cover the move, so the correct next
 * action is a purchase, not a dead end. This closes the ask (a denial carrying that reason,
 * so the asker sees *why*) — the requesting room is short, which the reorder engine surfaces
 * as a buy on the Buy board WHENEVER that building is net short (its whole reason for the
 * buy verdict), so no separate write is needed. `canonicalItemId`/`quantity` are recorded on
 * the audit trail; the buy itself is the engine's, not this route's (per "buy is the last
 * resort, moving is the first"). Signed-in only; deny_request re-checks org/scope/status
 * under a lock, so this 409s on an already-decided request rather than double-closing it.
 * Goes through the shared `denyRequest` so the asker gets the same "answered" notification
 * a plain denial sends.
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

    const { requestId, canonicalItemId, quantity } = schema.parse(await req.json());
    const supabase = await createClient();
    await buyInsteadOfRequest(supabase, session, { requestId, canonicalItemId, quantity });
    return ok({ buyInstead: true });
  } catch (err) {
    if (err instanceof RequestDecisionError) return failDecisionRpc(err.message);
    return fromError(err);
  }
}
