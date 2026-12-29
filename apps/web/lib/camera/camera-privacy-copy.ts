import { CAMERA_CLIP_ANALYSIS_DETAIL } from '@procuremate/shared-types';

export {
  CAMERA_CLIP_ANALYSIS_DETAIL,
  CAMERA_CLIP_NOTICE_SENTENCE,
  CAMERA_LIVE_VIEW_DETAIL,
  CAMERA_PRIVACY_DETAIL,
  CAMERA_PRIVACY_HEADING,
} from '@procuremate/shared-types';

/**
 * Bump whenever CAMERA_CLIP_ANALYSIS_DETAIL or CAMERA_CONTINUOUS_VIDEO_NOTE changes
 * meaning, and add the new hashes to fixtures/camera/clip-consent-history.json.
 * Consent recorded under any other version stops clip reading for that camera
 * until an owner or manager confirms the new text.
 */
export const CAMERA_CLIP_CONSENT_VERSION = 'clips-gemini-2026-10';

export const CAMERA_CONTINUOUS_VIDEO_NOTE = 'Continuous video stays on the facility computer.';

export function clipConsentDialog(confirmLabel: string) {
  return {
    title: 'Send camera clips to identify products?',
    description: `${CAMERA_CLIP_ANALYSIS_DETAIL} ${CAMERA_CONTINUOUS_VIDEO_NOTE}`,
    confirmLabel,
  };
}
