import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { canAdminister } from '@/lib/auth/permissions';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { PayloadTooLargeError, readBoundedJson } from '@/lib/api/read-bounded-body';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { logger } from '@/lib/logger';
import { ROOM_HAS_CAMERA_CODE, roomHasCameraRefusal } from '@/lib/cameras/room-camera-guard';
import {
  CAMERA_ALLOWANCE_REACHED_CODE,
  CAMERA_ALLOWANCE_REACHED_MESSAGE,
  isCameraAllowanceRefusal,
} from '@/lib/billing/camera-allowance-copy';

export const dynamic = 'force-dynamic';

/** Short scalar fields; anything larger is not a real activation request. */
const MAX_ACTIVATE_BODY_BYTES = 8 * 1024;

const activateCameraSchema = z.object({
  camera_id: z.string().uuid(),
  room_id: z.string().uuid(),
  frame_egress_acknowledged: z.literal(true),
  replace_camera_id: z.string().uuid().optional(),
  clip_consent_version: z.string().max(64).optional(),
});

export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (!canAdminister(session.role)) {
      return fail('Only an admin can connect cameras.', 403, 'forbidden');
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = activateCameraSchema.parse(await readBoundedJson(req, MAX_ACTIVATE_BODY_BYTES));
    if (
      body.clip_consent_version !== undefined &&
      body.clip_consent_version !== CAMERA_CLIP_CONSENT_VERSION
    ) {
      return fail(
        'The camera clip notice changed. Reload camera setup, read it, and press Start watching again.',
        409,
        'clip_consent_outdated',
      );
    }
    const supabase = await createClient();
    // Typed against the generated signature on purpose: this argument list
    // carries the frame-egress consent, so a future parameter rename must be a
    // compile error rather than a silently mis-bound argument at runtime.
    const args = {
      p_camera_id: body.camera_id,
      p_room_id: body.room_id,
      // The legacy RPC requires a nonempty value; display names always read the room.
      p_label: 'Unassigned camera',
      p_frame_egress_acknowledged: body.frame_egress_acknowledged,
    };
    const { data, error } = body.replace_camera_id
      ? await supabase.rpc('replace_camera_for_room', {
          ...args,
          p_expected_camera_id: body.replace_camera_id,
        })
      : await supabase.rpc('activate_camera_for_room', args);
    if (body.replace_camera_id && error?.code === 'PGRST202') {
      return fail(
        'Camera replacement is not available yet. Keep the current camera connected.',
        503,
        'replacement_unavailable',
      );
    }
    if (error) {
      const occupied = roomHasCameraRefusal(error.message);
      if (occupied) return fail(occupied, 409, ROOM_HAS_CAMERA_CODE);
      // The capacity guard's own words name a settings path; the wizard links Billing.
      if (isCameraAllowanceRefusal(error.message)) {
        return fail(CAMERA_ALLOWANCE_REACHED_MESSAGE, 409, CAMERA_ALLOWANCE_REACHED_CODE);
      }
      return fromRpcError(error);
    }
    if (body.clip_consent_version !== undefined) {
      try {
        const { error: consentError } = await supabase.rpc('record_camera_clip_consent', {
          p_camera_id: body.camera_id,
          p_consent_version: body.clip_consent_version,
        });
        if (consentError) throw consentError;
      } catch (consentError) {
        const message =
          consentError && typeof consentError === 'object' && 'message' in consentError
            ? String(consentError.message)
            : 'Consent recording failed';
        logger.warn('camera clip consent not recorded', { camera_id: body.camera_id, message });
        return fail(
          'The camera is set up. Open the Cameras page and confirm its camera notice to start watching.',
          409,
          'clip_consent_not_recorded',
        );
      }
    }
    return ok(data ?? null);
  } catch (error) {
    if (error instanceof PayloadTooLargeError) {
      return fail('Request body too large', 413, 'payload_too_large');
    }
    return fromError(error);
  }
}
