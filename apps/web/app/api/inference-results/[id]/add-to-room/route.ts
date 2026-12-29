import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { isUuid } from '@/lib/api/is-uuid';
import { scheduleReviewNoticeRefresh } from '@/lib/notifications/review-alert';
import { addToRoomBodySchema } from '@/lib/review/add-to-room';
import { AddToRoomError, addReadingToRoom } from '@/lib/review/add-to-room-command';
import { ReviewDecisionError } from '@/lib/review/decide';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory
const MAX_ADD_BODY_BYTES = 8 * 1024;

/**
 * Add the product a camera reading saw to the reading's room, with the count on
 * the shelf now, and close the reading without its change
 * (`lib/review/add-to-room-command.ts`, `add_camera_reading_to_room`).
 *
 * An inventory write like `POST /api/inventory`, so a locked workspace cannot
 * use it. The cookie-bound RLS client carries every tenant read and the RPC,
 * which checks `auth.uid()` itself; the service client only registers a new
 * product in the shared catalog, as `POST /api/inventory` does. Safe to retry:
 * the reading's own state change is the guard, and a retry by the same person
 * is answered with the row it made (`replayed`).
 *
 * `outcome: 'already_on_list'` is a 200: nothing was written, and the answer
 * names the row already on the list so the card can lead the person to it.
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

    const body = addToRoomBodySchema.parse(await readBoundedJson(req, MAX_ADD_BODY_BYTES));
    const supabase = await createClient();

    const result = await addReadingToRoom(supabase, createServiceRoleClient(), {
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
    return ok(result);
  } catch (e) {
    if (e instanceof AddToRoomError) return fail(e.message, e.status, e.code);
    if (e instanceof ReviewDecisionError) {
      return e.kind === 'already_reviewed'
        ? fail('Already reviewed', 409, 'already_reviewed')
        : fromRpcError(e);
    }
    return fromError(e);
  }
}
