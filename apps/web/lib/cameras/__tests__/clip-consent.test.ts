import { expect, it } from 'vitest';
import { CAMERA_CLIP_CONSENT_VERSION } from '@/lib/camera/camera-privacy-copy';
import { hasCurrentClipConsent } from '../clip-consent';

const consent = {
  frame_egress_acknowledged_at: '2026-10-19T12:00:00Z',
  frame_egress_acknowledged_by: 'person',
  frame_egress_consent_version: CAMERA_CLIP_CONSENT_VERSION,
};
it('accepts only a current notice with both acknowledgement stamps', () => {
  expect(hasCurrentClipConsent(consent)).toBe(true);
});
it.each([
  { frame_egress_consent_version: null },
  { frame_egress_consent_version: 'clips-cloud-2026-09' },
  { frame_egress_acknowledged_at: null },
  { frame_egress_acknowledged_by: null },
])('refuses incomplete or old consent: %o', (change) => {
  expect(hasCurrentClipConsent({ ...consent, ...change })).toBe(false);
});
