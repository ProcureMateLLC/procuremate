import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CAMERA_CLIP_ANALYSIS_DETAIL,
  CAMERA_CLIP_CONSENT_VERSION,
  CAMERA_CONTINUOUS_VIDEO_NOTE,
  clipConsentDialog,
} from '@/lib/camera/camera-privacy-copy';

const copyChanged =
  'Clip consent copy changed: bump CAMERA_CLIP_CONSENT_VERSION and add the new hashes to clip-consent-history.json';

function consentHistory() {
  return JSON.parse(
    readFileSync(
      new URL('../../../../../fixtures/camera/clip-consent-history.json', import.meta.url),
      'utf8',
    ),
  ) as Record<string, { detail_sha256: string; video_note_sha256: string }>;
}

describe('versioned camera clip consent copy', () => {
  it('pins both disclosures to the current consent version', () => {
    const current = consentHistory()[CAMERA_CLIP_CONSENT_VERSION];
    expect(current, copyChanged).toBeDefined();
    expect(
      createHash('sha256').update(CAMERA_CLIP_ANALYSIS_DETAIL).digest('hex'),
      copyChanged,
    ).toBe(current?.detail_sha256);
    expect(
      createHash('sha256').update(CAMERA_CONTINUOUS_VIDEO_NOTE).digest('hex'),
      copyChanged,
    ).toBe(current?.video_note_sha256);
  });

  it('keeps every recorded consent version within the supported tag format', () => {
    const versions = Object.keys(consentHistory());
    expect(versions).toContain(CAMERA_CLIP_CONSENT_VERSION);
    for (const version of versions) expect(version).toMatch(/^[a-z0-9][a-z0-9-]{2,63}$/);
  });

  it('names the cloud provider, people in clips and the continuous-video boundary', () => {
    const dialog = clipConsentDialog('x');
    expect(dialog).toEqual({
      title: 'Send camera clips to identify products?',
      description: `${CAMERA_CLIP_ANALYSIS_DETAIL} ${CAMERA_CONTINUOUS_VIDEO_NOTE}`,
      confirmLabel: 'x',
    });
    expect(dialog.description).toContain('Google Gemini');
    expect(dialog.description).toContain('hands or people');
    expect(dialog.description).toContain('Continuous video stays on the facility computer.');
  });
});
