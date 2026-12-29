import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { PayloadTooLargeError, readBoundedJson } from '@/lib/api/read-bounded-body';
import { audit } from '@/lib/audit/log';
import { BROWSER_CAMERA_RETIRED_REASON } from '@/lib/cameras/connection-type';
import { assignCameraToRoom } from '@/lib/cameras/room-assignment';
import { ROOM_HAS_CAMERA_CODE, roomHasCameraRefusal } from '@/lib/cameras/room-camera-guard';

export const dynamic = 'force-dynamic';

const assignmentSchema = z
  .object({ camera_id: z.string().uuid(), room_id: z.string().uuid() })
  .strict();

export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) {
      return fail('Only an admin can move cameras.', 403, 'forbidden');
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = assignmentSchema.parse(await readBoundedJson(req, 1024));
    const sb = await createClient();
    let result;
    try {
      result = await assignCameraToRoom(sb, session.organizationId, body.camera_id, body.room_id);
    } catch (error) {
      if (!(error instanceof Error)) return fromError(error);
      const occupied = roomHasCameraRefusal(error.message);
      return occupied ? fail(occupied, 409, ROOM_HAS_CAMERA_CODE) : fromRpcError(error);
    }
    if (result.kind === 'retired') {
      return fail(
        `${BROWSER_CAMERA_RETIRED_REASON}, so this camera can’t be placed in a room. Remove it instead.`,
        409,
        'camera_retired',
      );
    }
    await audit(session, 'room_camera_set', {
      target_type: 'room',
      target_id: body.room_id,
      metadata: { camera_id: body.camera_id, source: 'camera_hub' },
    });
    return ok({ camera_id: body.camera_id, room_id: body.room_id });
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return fail('Request body too large', 413, 'payload_too_large');
    }
    return fromError(error);
  }
}
