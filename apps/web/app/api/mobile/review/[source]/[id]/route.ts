import type { NextRequest } from 'next/server';
import { z } from 'zod';
import type { MobileReviewSource } from '@procuremate/shared-types';
import { isUuid } from '@/lib/api/is-uuid';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { scheduleReviewNoticeRefresh } from '@/lib/notifications/review-alert';
import { ReviewDecisionError, decideReview, reviewDecisionSchema } from '@/lib/review/decide';
import { loadMobileReviewItem } from '@/lib/review/load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

// The same bound the web review route uses, for the same 500-item cap: a full
// 500-item decision is roughly 50 KB, so a legal body always fits and a runaway
// client is refused before anything is parsed.
const MAX_DECISION_BODY_BYTES = 64 * 1024;

const reviewSourceSchema = z.enum(['camera_event', 'inference_result']);

/**
 * The two path segments, validated together. An unknown source or a non-uuid id
 * is a 404, never a 500: a stale deep link must read as "that record is gone",
 * and `id = 'nope'` would otherwise reach Postgres as an invalid uuid (PM-280).
 */
function parseTarget(params: {
  source: string;
  id: string;
}): { source: MobileReviewSource; id: string } | null {
  const source = reviewSourceSchema.safeParse(params.source);
  if (!source.success || !isUuid(params.id)) return null;
  return { source: source.data, id: params.id };
}

/**
 * Reads are unguarded by billing on purpose — the house split is reads open,
 * writes guarded (`requireUnlockedWorkspace`), which the decision POST below
 * follows.
 */
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ source: string; id: string }> },
) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const target = parseTarget(await params);
    if (!target) return fail('Review record not found', 404, 'not_found');

    const sb = await createClient();
    const item = await loadMobileReviewItem(sb, session.organizationId, target.source, target.id);
    if (!item) return fail('Review record not found', 404, 'not_found');
    return ok(item);
  } catch (error) {
    return fromError(error);
  }
}

/**
 * Decide one queued review from the handheld.
 *
 * The guard order is the house order for a mobile write: session, then the app
 * version (an incompatible build is told to update before it can spend a rate
 * limit token), then the rate limit, then the `review_decision` capability —
 * ON today (`MOBILE_SERVER_CAPABILITIES`), and still the release valve:
 * flipping it in `bootstrap.ts` turns this route off without touching the
 * phone build — then billing, then the target, then the body.
 *
 * Nothing is decided here: `decideReview` runs the web's own RPCs and
 * wrappers, and its refusals arrive already named.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ source: string; id: string }> },
) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.review_decision) {
      return fail('Deciding reviews is not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const target = parseTarget(await params);
    if (!target) return fail('Review record not found', 404, 'not_found');

    const decision = reviewDecisionSchema.parse(
      await readBoundedJson(request, MAX_DECISION_BODY_BYTES),
    );
    const sb = await createClient();
    const receipt = await decideReview(sb, {
      organizationId: session.organizationId,
      userId: session.userId,
      source: target.source,
      id: target.id,
      decision,
    });
    // Keep the bell and the Desktop's review notice true to what still waits.
    scheduleReviewNoticeRefresh(session.organizationId);
    return ok(receipt);
  } catch (error) {
    if (error instanceof ReviewDecisionError) return decisionFailure(error);
    return fromError(error);
  }
}

/**
 * `rpc` is the deliberate fall-through: the seam kept the RPC's raw prefixed
 * message so `fromRpcError`'s single prefix table decides the status, rather
 * than this route growing a second copy of it.
 */
function decisionFailure(error: ReviewDecisionError) {
  switch (error.kind) {
    case 'already_reviewed':
      return fail('Already reviewed', 409, 'already_reviewed');
    case 'forbidden':
      return fail(error.message, 403, 'forbidden');
    case 'not_found':
      return fail(error.message, 404, 'not_found');
    case 'invalid':
      return fail(error.message, 422, 'invalid');
    case 'rpc':
      return fromRpcError(error);
  }
}
