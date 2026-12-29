import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { MAX_INFERENCE_DELTA_QUANTITY } from '@/lib/agent/limits';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { scheduleReviewNoticeRefresh } from '@/lib/notifications/review-alert';
import { decideReview, ReviewDecisionError } from '@/lib/review/decide';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory
const MAX_REVIEW_BODY_BYTES = 64 * 1024;

/**
 * Reviewer decision on one agent inference result.
 *
 * Two explicit paths:
 *   - reject                    -> reject_inference_result, via lib/review/decide
 *   - approve with chosen items -> approve_inference_result_items
 *
 * The reject path goes through `decideReview` — the same seam the handheld and
 * Argus's `dismiss-camera-review` call — so discarding a question means one
 * thing everywhere, including the plain-language rewrites of the RPC's
 * refusals. Both approve and reject use that seam, so the web and phone share
 * the same refusal messages and database gates.
 *
 * Both are SECURITY DEFINER, gated on the `vision.accept` capability and
 * on `organization_id = current_organization_id()`, and are idempotent via
 * their `status = 'needs_review'` guard. We call them through the cookie-bound
 * RLS client so `auth.uid()` inside the function is the real reviewer — a
 * service-role client would make the capability check meaningless.
 *
 * The whole-result `approve_inference_result` shortcut was never reachable
 * here and was dropped in 20261024061000; the route rejects that shape (see
 * the 422 assertion in review-route.test.ts) so every approval names its items.
 */

// `quantity` is SIGNED here (negative = stock leaving), matching what the RPC
// hands to apply_inventory_change. The UI shows a magnitude + direction and
// re-signs before posting.
const itemSchema = z.object({
  // null means the reviewer added a room item the camera missed. Existing
  // detections keep their immutable source index so the database can validate
  // their item and direction; omitted indexes are hallucinations.
  source_index: z.number().int().nonnegative().max(499).nullable(),
  inventory_item_id: z.string().uuid(),
  quantity: z
    .number()
    .int()
    .min(-MAX_INFERENCE_DELTA_QUANTITY)
    .max(MAX_INFERENCE_DELTA_QUANTITY)
    .refine((n) => n !== 0, 'quantity must be non-zero'),
});

const schema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('reject') }),
  z.object({
    action: z.literal('approve_items'),
    items: z.array(itemSchema).min(1).max(500),
  }),
]);

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const { id } = await params;
    // p_result is a uuid column; a non-uuid path segment would reach Postgres and
    // come back as 22P02 -> failInternal -> a 500 for what is really a bad URL.
    if (!z.string().uuid().safeParse(id).success) {
      return fail('Detection not found', 404, 'not_found');
    }

    const body = schema.parse(await readBoundedJson(req, MAX_REVIEW_BODY_BYTES));
    const supabase = await createClient();

    const receipt = await decideReview(supabase, {
      organizationId: session.organizationId,
      userId: session.userId,
      source: 'inference_result',
      id,
      decision: body,
    });
    // Keep the bell and the Desktop's review notice true to what still waits.
    scheduleReviewNoticeRefresh(session.organizationId);
    return ok(receipt);
  } catch (e) {
    // The seam names its refusals, so the reject path no longer matches the
    // double-submit message itself. Every other kind still carries the RPC's
    // prefixed message and goes through the same `fromRpcError` table as the
    // approve branch above — the mobile route maps the remaining kinds to its
    // own codes, but those belong to the webcam and approve shapes and cannot
    // reach an inference reject.
    if (e instanceof ReviewDecisionError) {
      return e.kind === 'already_reviewed' ? alreadyReviewed() : fromRpcError(e);
    }
    return fromError(e);
  }
}

/** The one friendlier double-submit response, shared by both branches. */
function alreadyReviewed() {
  return fail('Already reviewed', 409, 'already_reviewed');
}
