import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';

/** Consent proves both who saw the notice and which notice they confirmed. */
export function hasCurrentClipConsent(row: {
  frame_egress_acknowledged_at: string | null;
  frame_egress_acknowledged_by: string | null;
  frame_egress_consent_version: string | null;
}): boolean {
  return (
    row.frame_egress_acknowledged_at !== null &&
    row.frame_egress_acknowledged_by !== null &&
    row.frame_egress_consent_version === CAMERA_CLIP_CONSENT_VERSION
  );
}
