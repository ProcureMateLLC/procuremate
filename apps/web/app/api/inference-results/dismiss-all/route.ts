import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, isRpcUserError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { rejectAllInferenceResults } from '@/lib/inventory/writes';
import { scheduleReviewNoticeRefresh } from '@/lib/notifications/review-alert';

export const dynamic = 'force-dynamic';

/** A body carrying one optional uuid fits comfortably inside 1 KiB. */
const MAX_DISMISS_ALL_BODY_BYTES = 1024;

/** One optional camera id; nothing else belongs in this body. */
const schema = z.object({
  camera_id: z.string().uuid().optional(),
});

/**
 * Dismiss every camera decision awaiting review, in one action (PM-456).
 *
 * The queue reached 743 identical "Action unclear" rows in a day — far past
 * what the per-card flow or the 50-id batch endpoint could clear. This route
 * exists so emptying it is ONE set-based RPC (`reject_all_inference_results`),
 * not hundreds of per-row round trips racing a serverless timeout.
 *
 * It is honest about what it does: dismissing DISCARDS. It runs the same
 * rejection the per-card Dismiss button runs — `status = 'rejected'`,
 * `pending_deltas` cleared — and can never apply a delta to inventory. The RPC
 * is SECURITY DEFINER, gated on the `vision.accept` capability and the caller's
 * own organization, called on the cookie-bound RLS client so `auth.uid()` is
 * the real reviewer. Rows reviewed concurrently in another tab fall out of the
 * RPC's `status = 'needs_review'` predicate rather than raising a conflict.
 *
 * `camera_id` scopes the sweep to one camera, because in practice one
 * badly-aimed camera generates nearly all of the noise and the other cameras'
 * decisions may be worth keeping.
 */
export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const body = schema.parse(await readBoundedJson(req, MAX_DISMISS_ALL_BODY_BYTES));
    const supabase = await createClient();
    const dismissed = await rejectAllInferenceResults(supabase, {
      cameraId: body.camera_id ?? null,
    });
    if (dismissed > 0) scheduleReviewNoticeRefresh(session.organizationId);
    return ok({ dismissed });
  } catch (e) {
    // isRpcUserError owns the prefix table — a local regex here would be a
    // second copy of the mapping that could drift from fromRpcError's.
    if (e instanceof Error && isRpcUserError(e.message)) {
      return fromRpcError({ message: e.message });
    }
    return fromError(e);
  }
}
