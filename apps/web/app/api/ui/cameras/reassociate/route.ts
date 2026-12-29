import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { PayloadTooLargeError, readBoundedJson } from '@/lib/api/read-bounded-body';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { reconnectRequestSchema } from '@/lib/cameras/reassociation';

export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role))
      return fail('Only an admin can reconnect cameras.', 403, 'forbidden');
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = reconnectRequestSchema.parse(await readBoundedJson(req, 16 * 1024));
    const sb = await createClient();
    const { data, error } = await sb.rpc('reassociate_saved_camera', {
      p_request_id: body.request_id,
      p_agent_id: body.agent_id,
      p_saved_camera_id: body.saved_camera_id,
      p_candidate_camera_id: body.candidate_camera_id,
      p_expected_saved: body.expected_saved,
      p_expected_candidate: body.expected_candidate,
      p_local_connection: body.local_connection,
    });
    if (error?.code === 'PGRST202')
      return fail(
        'Reconnect is not available yet. Update Desktop and try again.',
        503,
        'reconnect_unavailable',
      );
    if (error) return fromRpcError(error);
    return ok(data);
  } catch (error) {
    if (error instanceof PayloadTooLargeError)
      return fail('Request body too large', 413, 'payload_too_large');
    return fromError(error);
  }
}
