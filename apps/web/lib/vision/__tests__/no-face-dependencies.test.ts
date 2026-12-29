import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * PM-396 guard: no workspace declares a face detection or recognition library.
 * The Helper side is pinned by agent/tests/test_no_biometric_models.py. Adding
 * one re-opens the biometric audit.
 */
const REPO = join(__dirname, '..', '..', '..', '..', '..');
const WORKSPACES = [
  'package.json',
  'apps/web/package.json',
  'apps/desktop/package.json',
  'apps/mobile/package.json',
  'packages/shared-types/package.json',
];
const DEPENDENCY_FIELDS = [
  'dependencies',
  'devDependencies',
  'optionalDependencies',
  'peerDependencies',
] as const;
/**
 * A deny-list of known face, body and pose libraries, not a complete guarantee: a
 * library under a name not listed here would pass. Body and pose models are on it
 * because they locate people, which the biometric audit treats the same way.
 */
const FACE_PACKAGE =
  /face-?(?:api|detection|landmarks?|recognition|mesh|id)|facemesh|blazeface|insightface|deepface|facenet|arcface|retina-?face|@vladmandic\/human|pose-detection|body-pix|mediapipe|dlib/i;
const GUARD = 'PM-396: a face library re-opens the biometric audit (§5)';

function declaredPackages(file: string): string[] {
  const manifest = JSON.parse(readFileSync(join(REPO, file), 'utf8')) as Record<string, unknown>;
  return DEPENDENCY_FIELDS.flatMap((field) => {
    const block = manifest[field];
    return block && typeof block === 'object' ? Object.keys(block) : [];
  });
}

describe('no face library in any workspace (PM-396)', () => {
  it.each(WORKSPACES)('%s declares none', (file) => {
    const names = declaredPackages(file);
    expect(names.length, `${file} lists no dependencies to check`).toBeGreaterThan(0);
    expect(
      names.filter((name) => FACE_PACKAGE.test(name)),
      GUARD,
    ).toEqual([]);
  });

  it('recognizes the libraries it forbids, and not ordinary names', () => {
    for (const name of [
      'face-api.js',
      '@vladmandic/face-api',
      '@tensorflow-models/face-detection',
      '@tensorflow-models/face-landmarks-detection',
      '@tensorflow-models/blazeface',
      '@tensorflow-models/pose-detection',
      '@tensorflow-models/body-pix',
      '@vladmandic/human',
      '@mediapipe/tasks-vision',
    ]) {
      expect(FACE_PACKAGE.test(name), name).toBe(true);
    }
    for (const name of ['@radix-ui/react-dialog', 'typeface-inter', 'zod', 'onnxruntime-web']) {
      expect(FACE_PACKAGE.test(name), name).toBe(false);
    }
  });
});
