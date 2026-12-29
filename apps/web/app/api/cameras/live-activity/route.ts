import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { fail, fromError, ok } from '@/lib/api/respond';
import { loadCreditState } from '@/lib/ai-credit/balance-load';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { LIVE_ACTIVITY_CAMERA_LIMIT } from '@/lib/cameras/live-activity';
import { loadCameraLiveActivity } from '@/lib/cameras/live-activity-load';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
const cameraIdsSchema = z.array(z.string().uuid()).min(1).max(LIVE_ACTIVITY_CAMERA_LIMIT);
function privateResponse(response: Response): Response {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/** Camera activity is readable by staff. This endpoint neither runs vision nor changes stock. */
export async function GET(request: Request) {
  try {
    const session = await getSession();
    if (!session) return privateResponse(fail('Unauthorized', 401, 'unauthorized'));
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return privateResponse(limited);
    const cameraIds = cameraIdsSchema.parse(new URL(request.url).searchParams.getAll('cameraId'));
    const sb = await createClient();
    // The hub's own credit read, so the two never disagree about "watching".
    const credit = await loadCreditState(sb, session.organizationId);
    const data = await loadCameraLiveActivity(
      sb,
      session.organizationId,
      cameraIds,
      {
        minimumVersion: cameraAgentServerPolicy.minimumVersion,
        hostedInferenceEnabled: cameraAgentServerPolicy.hostedInferenceFor(session.organizationId)
          .enabled,
        aiCreditExhausted: credit.blocked,
      },
      request.signal,
    );
    return privateResponse(data ? ok(data) : fail('Camera not found', 404, 'not_found'));
  } catch (error) {
    return privateResponse(fromError(error));
  }
}
