import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { isUuid } from '@/lib/api/is-uuid';
import { ScanCommitError } from '@/lib/inventory/scan-commit-command';
import { scheduleReviewNoticeRefresh } from '@/lib/notifications/review-alert';
import {
  CountFromReviewError,
  countFromReview,
  countFromReviewBodySchema,
} from '@/lib/review/count-from-review';
import { ReviewDecisionError } from '@/lib/review/decide';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory
const MAX_COUNT_BODY_BYTES = 8 * 1024;

/**
 * Count an item from a camera card and close the reading
 * (`lib/review/count-from-review.ts`): the way out of a refusal no retry can
 * clear. The count goes through `commit_scan_count`, the same seam as a shelf
 * scan, and the reading is closed without its change, so a person's number is
 * the only thing written. Web only; Argus never reaches it (CLAUDE.md, the
 * review-gate hard line).
 *
 * An inventory write, so a locked workspace cannot use it. The cookie-bound RLS
 * client carries every read and both RPCs, which check `auth.uid()` themselves.
 * Safe to retry: the request id names the reading, the item and the number, so
 * a replay answers `replayed: true` and writes nothing.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    // p_result is a uuid column; a malformed id is a missing detection, not a 500.
    if (!isUuid(id)) return fail('Detection not found', 404, 'not_found');

    const body = countFromReviewBodySchema.parse(await readBoundedJson(req, MAX_COUNT_BODY_BYTES));
    const supabase = await createClient();

    const result = await countFromReview(supabase, {
      organizationId: session.organizationId,
      userId: session.userId,
      resultId: id,
      inventoryItemId: body.inventory_item_id,
      countedQuantity: body.counted_quantity,
    });
    // The reading is closed (or this person's earlier copy closed it), so the
    // review notice is brought up to date, as after any other decision.
    scheduleReviewNoticeRefresh(session.organizationId);
    return ok({
      status: result.status,
      quantity_on_hand: result.quantityOnHand,
      replayed: result.replayed,
    });
  } catch (e) {
    if (e instanceof CountFromReviewError) return fail(e.message, e.status, e.code);
    if (e instanceof ScanCommitError) return fromRpcError(e);
    if (e instanceof ReviewDecisionError) {
      return e.kind === 'already_reviewed'
        ? fail('Already reviewed', 409, 'already_reviewed')
        : fromRpcError(e);
    }
    return fromError(e);
  }
}
