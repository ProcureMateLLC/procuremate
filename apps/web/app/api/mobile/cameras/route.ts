import type { NextRequest } from 'next/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { z } from 'zod';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { getSession } from '@/lib/auth/session';
import { isCameraPreviewer } from '@/lib/camera/availability';
import { BROWSER_CAMERA_RETIRED_REASON } from '@/lib/cameras/connection-type';
import { assignCameraToRoom } from '@/lib/cameras/room-assignment';
import { ROOM_HAS_CAMERA_CODE, roomHasCameraRefusal } from '@/lib/cameras/room-camera-guard';
import { getEnv } from '@/lib/env';
import { loadMobileCameraStatus } from '@/lib/mobile/cameras-load';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

const assignmentSchema = z
  .object({ cameraId: z.string().uuid(), roomId: z.string().uuid() })
  .strict();

/**
 * Absolute assignment is safe to retry; the shared RPC checks both tenant IDs.
 *
 * A legacy webcam or phone camera is refused before the write. Browser capture
 * was retired, so placing one in a room makes nothing watch. These rows hold no
 * plan camera slot. The web offers no room control for them; the phone's payload carries
 * no connection type, so the server says no in words the phone shows.
 */
export async function PATCH(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');
    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    if (session.role === 'staff') return fail('Only a manager can place cameras', 403, 'forbidden');
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    try {
      const body = assignmentSchema.parse(await request.json());
      const sb = await createClient();
      const result = await assignCameraToRoom(
        sb,
        session.organizationId,
        body.cameraId,
        body.roomId,
      );
      if (result.kind === 'retired') {
        return fail(
          `${BROWSER_CAMERA_RETIRED_REASON}, so this camera can’t be placed in a room. Remove it from Cameras on the web.`,
          409,
          'camera_retired',
        );
      }
      return ok({ cameraId: body.cameraId, roomId: body.roomId });
    } catch (error) {
      if (error instanceof z.ZodError || error instanceof SyntaxError) return fromError(error);
      if (!(error instanceof Error)) return fromError(error);
      // The phone shows any 409's message as the conflict it is.
      const occupied = roomHasCameraRefusal(error.message);
      return occupied ? fail(occupied, 409, ROOM_HAS_CAMERA_CODE) : fromRpcError(error);
    }
  } catch (error) {
    return fromError(error);
  }
}

/**
 * The handheld's camera status: the web camera hub, read-only. The web shows
 * the hub to every signed-in user (staff included), so no role gate and no
 * billing guard — the same guard order as every other mobile read: session →
 * version → rate limit. Nothing here can change a count or reach a camera.
 *
 * The runtime line rides the same rollout gate the web `/camera` page puts
 * its runtime card behind (`cameraAccessForSession`, PM-284): the master
 * switch, widened by the tester allowlist, decided for this session's email.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const sb = await createClient();
    const helperSetupEnabled = isCameraPreviewer(session.email, getEnv().CAMERA_PREVIEW_EMAILS);
    return ok(
      await loadMobileCameraStatus(sb, session.organizationId, new Date().toISOString(), {
        helperSetupEnabled,
      }),
    );
  } catch (error) {
    return fromError(error);
  }
}
