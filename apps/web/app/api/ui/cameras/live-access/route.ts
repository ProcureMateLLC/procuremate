import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { fail, failInternal, fromError, ok } from '@/lib/api/respond';
import { deviceInfoText, isSetupDismissed } from '@/lib/cameras/device-info';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const agentIdSchema = z.string().uuid();
const CAMERA_LIMIT = 250;

function privateResponse(response: Response): Response {
  response.headers.set('Cache-Control', 'private, no-store');
  return response;
}

/** Authorize local monitoring pictures; staff may read without setup access. */
export async function GET(request: Request) {
  try {
    const session = await getSession();
    if (!session) return privateResponse(fail('Unauthorized', 401, 'unauthorized'));
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return privateResponse(limited);
    const agentId = agentIdSchema.parse(new URL(request.url).searchParams.get('agentId'));

    const supabase = await createClient();
    const { data, error } = await supabase
      .from('cameras')
      .select('id,device_info')
      .eq('organization_id', session.organizationId)
      .eq('agent_ref', agentId)
      .eq('connection_type', 'rtsp')
      .eq('status', 'active')
      .limit(CAMERA_LIMIT + 1);
    if (error) return privateResponse(failInternal(error));
    if ((data?.length ?? 0) > CAMERA_LIMIT)
      return privateResponse(
        fail('There are too many cameras to load live access safely.', 422, 'page_limit_exceeded'),
      );

    return privateResponse(
      ok({
        agentId,
        cameraIds: (data ?? [])
          .filter(
            (camera) =>
              !isSetupDismissed(camera.device_info) &&
              !deviceInfoText(camera.device_info, 'removed_at') &&
              !deviceInfoText(camera.device_info, 'reassociated_to'),
          )
          .map((camera) => camera.id),
      }),
    );
  } catch (error) {
    return privateResponse(fromError(error));
  }
}
