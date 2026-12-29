import { CAMERA_CLIP_CONSENT_VERSION, clipConsentDialog } from '@/lib/camera/camera-privacy-copy';

/**
 * The error code a resume answers when the camera's clip OK is missing or out of
 * date. A control that did not ask first can ask now and try again.
 */
export const CLIP_CONSENT_REQUIRED_CODE = 'clip_consent_required';

/**
 * The one request that pauses or resumes a camera's monitoring. The Cameras list and a
 * paused camera's live tile both send it, so the two controls cannot drift apart.
 */
export function requestCameraMonitoring(cameraId: string, paused: boolean): Promise<Response> {
  return fetch(`/api/cameras/${cameraId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: paused ? 'paused' : 'active' }),
  });
}

/** The one request that records a person's OK for reading a camera's clips. */
export function recordClipConsent(cameraId: string): Promise<Response> {
  return fetch('/api/ui/cameras/clip-consent', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      camera_id: cameraId,
      clip_consent_version: CAMERA_CLIP_CONSENT_VERSION,
    }),
  });
}

/**
 * Show the clip notice and wait for the person's OK. The Cameras list and a paused
 * camera's tile both ask through here, so neither control resumes past the notice.
 */
export function askClipConsent(
  confirm: (options: ReturnType<typeof clipConsentDialog>) => Promise<boolean>,
  confirmLabel: string,
): Promise<boolean> {
  return confirm(clipConsentDialog(confirmLabel));
}

/**
 * Resume one camera, recording the clip OK first when it needs one (ask with
 * `askClipConsent` before calling). Answers the first refusal, else the resume.
 */
export async function resumeCameraMonitoring(
  cameraId: string,
  clipConsentNeeded: boolean,
): Promise<Response> {
  if (clipConsentNeeded) {
    const consent = await recordClipConsent(cameraId);
    if (!consent.ok) return consent;
  }
  return requestCameraMonitoring(cameraId, false);
}
