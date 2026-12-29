import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { failDecisionRpc } from '@/lib/requests/decision-error';
import { RequestDecisionError, sendRequests } from '@/lib/requests/commands';

export const dynamic = 'force-dynamic';

// The pick list marks one row sent, or a whole destination's rows at once.
const schema = z.object({ requestIds: z.array(z.string().uuid()).min(1).max(500) });

/**
 * Mark approved requests as sent (PM-347) — the pick-list action. Signed-in only, and
 * the `mark_request_sent` RPC re-checks org, building scope, and that the row is still
 * `approved` under a lock, so a double-tap or a stale list can't advance it twice.
 *
 * Sending moves NO counts — it only flips the row to in_transit so the asker sees
 * "on its way". Counts settle when the asker confirms arrival (receive_request). This
 * is deliberately lenient like "Approve all": an already-sent row in the batch doesn't
 * fail the whole action, and the response reports sent/failed so the UI can be honest.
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

    const { requestIds } = schema.parse(await req.json());
    const supabase = await createClient();

    const receipt = await sendRequests(supabase, session, requestIds);
    return ok({ sent: receipt.applied, requested: receipt.requested, failed: receipt.failed });
  } catch (err) {
    if (err instanceof RequestDecisionError) return failDecisionRpc(err.message);
    return fromError(err);
  }
}
