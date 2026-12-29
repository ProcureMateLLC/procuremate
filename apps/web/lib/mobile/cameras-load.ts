/**
 * IO shell for the handheld's camera status (sub-project E1): the same
 * `loadCameraHub` read the web `/camera` page makes, called with the same
 * server policy, handed to the pure mapper together with the same rollout
 * gate the page passes its runtime card. No second query, no second rule.
 */
import type { MobileCameraStatus } from '@procuremate/shared-types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { loadCameraHub } from '@/lib/cameras/camera-hub-load';
import { cameraHubToMobile, type MobileCameraStatusOptions } from './cameras';

export async function loadMobileCameraStatus(
  sb: SupabaseClient,
  organizationId: string,
  now: string,
  options: MobileCameraStatusOptions,
): Promise<MobileCameraStatus> {
  const hub = await loadCameraHub(
    sb,
    organizationId,
    cameraAgentServerPolicy.minimumVersion,
    cameraAgentServerPolicy.hostedInferenceFor(organizationId),
    new Date(now),
  );
  return cameraHubToMobile(hub, now, options);
}
