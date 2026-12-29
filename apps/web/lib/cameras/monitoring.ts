/**
 * Pausing and resuming ONE camera's monitoring: the single seam behind
 * `PATCH /api/cameras/[id] { status }` and Argus's `pause-camera` /
 * `resume-camera` actions, so the Manage menu and the chat card can never
 * drift about what either does.
 *
 * The asymmetry between the two directions is the database's, not ours.
 * Resuming goes through `resume_camera_monitoring`, which re-checks the admin
 * role, the frame-egress acknowledgement, the paired helper and the monitoring
 * room before it sets `active` — `guard_camera_activation` refuses a direct
 * write to that status outright. Pausing is a plain org-scoped update: a camera
 * that stops watching has nothing to prove.
 *
 * Neither direction touches a count. Pausing only stops the helper being handed
 * this camera's configuration on its next sync (`GET /api/agent/cameras`
 * returns `active` cameras only); detections already waiting in the review
 * queue are left exactly where they are.
 *
 * No audit row here on purpose: the route writes none either. The
 * `monitoring_paused` / `monitoring_resumed` audit actions belong to the
 * org-wide toggle in `/api/org`, and an Argus action must leave the same trail
 * as the button it mirrors — no more.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { hasCurrentClipConsent } from '@/lib/cameras/clip-consent';
import { cameraDisplayName } from '@/lib/cameras/display-name';

/** The two states a person chooses. `discovered` and the rest are the system's. */
export type CameraMonitoringState = 'active' | 'paused';

export interface CameraMonitoringResult {
  id: string;
  /** The row's status AFTER the write — what the receipt may claim happened. */
  status: string;
  /** Room-derived display name, re-read with the status; never the stored label. */
  label: string;
}

/**
 * A controlled refusal from `resume_camera_monitoring`, carrying the database's
 * own prefixed sentence ("forbidden: …", "conflict: …"). Typed so the route can
 * map it to a 4xx through `fromRpcError` while an unexpected driver fault still
 * falls through to a 500, and so the Argus confirm can relay the sentence.
 */
export class CameraMonitoringError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CameraMonitoringError';
  }
}

/** The resume refused because the camera's clip OK is missing or out of date. */
export class ClipConsentRequiredError extends CameraMonitoringError {
  constructor() {
    super(
      'conflict: confirm how camera clips are used before resuming this camera. Open Cameras and press Resume monitoring.',
    );
    this.name = 'ClipConsentRequiredError';
  }
}

// The room and its sibling cameras: `cameraDisplayName` numbers a camera only
// when its room holds more than one, so the name cannot be read without them.
const CAMERA_SELECT =
  'id, status, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))';

/**
 * Put one camera into `state`, and report the row as it then stands.
 *
 * Throws `CameraMonitoringError` for a refusal the database authored, and the
 * raw driver error for anything else — the two are different kinds of failure
 * and their callers answer them differently.
 */
export async function setCameraMonitoring(
  sb: SupabaseClient<Database>,
  organizationId: string,
  cameraId: string,
  state: CameraMonitoringState,
): Promise<CameraMonitoringResult> {
  if (state === 'active') {
    const { data: consent, error: consentReadError } = await sb
      .from('cameras')
      .select(
        'connection_type, frame_egress_acknowledged_at, frame_egress_acknowledged_by, frame_egress_consent_version',
      )
      .eq('id', cameraId)
      .eq('organization_id', organizationId)
      .maybeSingle();
    if (consentReadError) throw consentReadError;
    if (!consent) throw new CameraMonitoringError('not found: camera');
    if (consent.connection_type === 'rtsp' && !hasCurrentClipConsent(consent)) {
      throw new ClipConsentRequiredError();
    }
    // Untyped RPC: `resume_camera_monitoring` is not in the generated types.
    const resume = (args: { p_camera_id: string }) =>
      sb.rpc('resume_camera_monitoring' as never, args as never) as unknown as PromiseLike<{
        data: unknown;
        error: { message?: string | null } | null;
      }>;
    const { error } = await resume({ p_camera_id: cameraId });
    if (error) {
      const sentence = error.message?.trim();
      throw new CameraMonitoringError(
        sentence === undefined || sentence === '' ? 'camera could not be resumed' : sentence,
      );
    }
    const { data, error: readError } = await sb
      .from('cameras')
      .select(CAMERA_SELECT)
      .eq('id', cameraId)
      .eq('organization_id', organizationId)
      .single();
    if (readError) throw readError;
    return toResult(data);
  }

  const { data, error } = await sb
    .from('cameras')
    .update({ status: 'paused' })
    .eq('id', cameraId)
    .eq('organization_id', organizationId)
    .select(CAMERA_SELECT)
    .single();
  if (error) throw error;
  return toResult(data);
}

function toResult(camera: {
  id: string;
  status: string;
  rooms: { name: string; cameras: { id: string; created_at: string }[] } | null;
}): CameraMonitoringResult {
  return {
    id: camera.id,
    status: camera.status,
    label: cameraDisplayName(camera.rooms, camera.id),
  };
}
