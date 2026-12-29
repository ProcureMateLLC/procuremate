import type { NextRequest } from 'next/server';
import type { MobileReviewAddInput } from '@procuremate/shared-types';
import { isUuid } from '@/lib/api/is-uuid';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { toMobileAddResult } from '@/lib/mobile/review-extras';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { scheduleReviewNoticeRefresh } from '@/lib/notifications/review-alert';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { addToRoomBodySchema } from '@/lib/review/add-to-room';
import { AddToRoomError, addReadingToRoom } from '@/lib/review/add-to-room-command';
import { ReviewDecisionError } from '@/lib/review/decide';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

/** The web route's bound: a name and a count. */
const MAX_ADD_BODY_BYTES = 8 * 1024;

/**
 * The phone's "Add to <room>" on a camera card: the web's own add
 * (`addReadingToRoom` → `add_camera_reading_to_room`), with the count the person
 * confirmed and the reading closed without its change. Nothing is decided here.
 *
 * House order for a mobile write: session, app version, rate limit, the
 * `review_decision` release valve (the add closes a review), then billing, the
 * target and the body. No role check: the command and the RPC check the
 * capabilities the web card's add checks, which staff hold, so the phone lets
 * the same people add as the web does.
 *
 * Safe to retry with no `mobile_write_commits` key: the reading's own
 * `needs_review` → `rejected` transition is the guard, and a retry by the same
 * person is answered with the row the first one made (`replayed`).
 * `already_on_list` is a 200 that wrote nothing; a camera count the server will
 * not vouch for is 409 `count_needed`; a web ahead of its migration is 503
 * `not_available`.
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

    const { source, id } = await params;
    if (source !== 'inference_result' || !isUuid(id)) {
      return fail('Detection not found', 404, 'not_found');
    }

    const body: MobileReviewAddInput = addToRoomBodySchema.parse(
      await readBoundedJson(request, MAX_ADD_BODY_BYTES),
    );
    const sb = await createClient();
    const result = await addReadingToRoom(sb, createServiceRoleClient(), {
      organizationId: session.organizationId,
      vertical: session.vertical,
      userId: session.userId,
      resultId: id,
      displayName: body.display_name,
      quantityOnShelf: body.quantity_on_shelf,
      countFromCamera: body.count_from_camera === true,
    });
    // `already_on_list` wrote nothing and the card still waits.
    if (result.outcome === 'added') scheduleReviewNoticeRefresh(session.organizationId);
    return ok(toMobileAddResult(result));
  } catch (error) {
    if (error instanceof AddToRoomError) return fail(error.message, error.status, error.code);
    if (error instanceof ReviewDecisionError) {
      return error.kind === 'already_reviewed'
        ? fail('Already reviewed', 409, 'already_reviewed')
        : fromRpcError(error);
    }
    return fromError(error);
  }
}
