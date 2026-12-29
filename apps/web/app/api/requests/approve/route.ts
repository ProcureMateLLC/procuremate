import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { ok, fail, fromError } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { failDecisionRpc } from '@/lib/requests/decision-error';
import { approveRequests, RequestDecisionError } from '@/lib/requests/commands';

export const dynamic = 'force-dynamic';

// The approver ledger sends one id per row, or the whole approvable set for "Approve all".
const schema = z.object({ requestIds: z.array(z.string().uuid()).min(1).max(500) });

/**
 * Approve one or more stock requests (PM-341/PM-346) — the backend the merged approver
 * inbox (#397) was built to call. Signed-in only; a guest can ask but never approve. Each
 * id goes through the session-scoped approve_request RPC, which re-checks org, building
 * scope, and current status under a row lock, so a replay or an already-decided row can't
 * approve twice. Approving does NOT move stock — counts settle on receipt.
 *
 * "Approve all" is deliberately lenient: an already-decided row in the batch must not fail
 * the whole action (the inbox refetch reconciles what really changed). So a partial batch
 * still returns 200 — but any UNEXPECTED failure is logged (a curated "already decided"
 * isn't a fault; a deadlock is), and the response reports requested/approved/failed so the
 * caller can say "2 of 5 approved" rather than assume success. We only 4xx when the whole
 * batch failed.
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

    const receipt = await approveRequests(supabase, session, requestIds);
    return ok({
      approved: receipt.applied,
      requested: receipt.requested,
      failed: receipt.failed,
    });
  } catch (err) {
    if (err instanceof RequestDecisionError) return failDecisionRpc(err.message);
    return fromError(err);
  }
}
