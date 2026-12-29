import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  CAMERA_CLIP_ANALYSIS_DETAIL,
  CAMERA_CLIP_CONSENT_VERSION,
  CAMERA_CONTINUOUS_VIDEO_NOTE,
  CAMERA_PRIVACY_HEADING,
} from '@/lib/camera/camera-privacy-copy';

describe('Helper clip notice', () => {
  it('uses an issued notice and agrees with shared copy for the current version', () => {
    const source = readFileSync(
      new URL('../../../../../agent/procuremate_agent/bridge/server.py', import.meta.url),
      'utf8',
    );
    const match = /var FALLBACK_CLIP_CONSENT = (\{[\s\S]*?\});/.exec(source);
    expect(match, 'Helper must carry an issued fallback clip notice').not.toBeNull();
    const fallback = JSON.parse(match![1]!) as {
      version: string;
      detail: string;
      video_note: string;
    };
    const history = JSON.parse(
      readFileSync(
        new URL('../../../../../fixtures/camera/clip-consent-history.json', import.meta.url),
        'utf8',
      ),
    ) as Record<string, { detail_sha256: string; video_note_sha256: string }>;
    const issued = history[fallback.version];
    expect(issued).toBeDefined();
    expect(createHash('sha256').update(fallback.detail).digest('hex')).toBe(issued?.detail_sha256);
    expect(createHash('sha256').update(fallback.video_note).digest('hex')).toBe(
      issued?.video_note_sha256,
    );
    if (fallback.version === CAMERA_CLIP_CONSENT_VERSION) {
      expect(fallback.detail).toBe(CAMERA_CLIP_ANALYSIS_DETAIL);
      expect(fallback.video_note).toBe(CAMERA_CONTINUOUS_VIDEO_NOTE);
    }
  });

  it('names cloud clips in both Python and browser setup notes', () => {
    const source = readFileSync(
      new URL('../../../../../agent/procuremate_agent/bridge/server.py', import.meta.url),
      'utf8',
    );
    expect(source.split(CAMERA_PRIVACY_HEADING + '.').length - 1).toBeGreaterThanOrEqual(2);
    expect(source).not.toContain('live previews stay on this computer');
  });
});
