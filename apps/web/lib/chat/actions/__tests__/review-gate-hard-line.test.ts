import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// CLAUDE.md, "Argus and the review gate — the hard line": Argus may discard a
// camera reading, never apply one, and never write a count from one. A person
// judges the evidence; a chat card carries none. These are every way a reading
// becomes a count: the review RPCs, their TypeScript wrappers, the
// add-from-reading seam (migration 20261012180000), which writes a shelf count,
// and the review count seam (`countFromReview`, POST
// /api/inference-results/[id]/count), which writes a person's count of the item.
// Chat reaches the review seam only through lib/review/dismiss.ts.
const FORBIDDEN = [
  'accept_vision_detection',
  'acceptVisionDetection',
  'apply_inference_result',
  'approve_inference_result',
  'add_camera_reading_to_room',
  'addCameraReadingToRoom',
  'addReadingToRoom',
  'add-to-room',
  'countFromReview',
  'CountFromReview',
  'count-from-review',
  '/count',
  // Autonomous mode (PM-497): Argus may read whether it is on, never switch it.
  'set_camera_autonomous_mode',
  'setCameraAutonomousMode',
  'autonomous-mode',
  // Releasing held readings re-runs the gate (PM-497 A2): only the server does it,
  // after a person's decision or in the sweep.
  'release_held_camera_readings',
  'releaseHeldReadings',
  'release-held',
  // The drift switch and its duplicate check (PM-497 A3) belong to the database
  // owner and the gate alone.
  'autonomy_drift',
  'drift_writes_enabled',
  'autonomous_drift_on',
  'stamp_autonomy_drift',
  'recorded_change_near',
];

const FORBIDDEN_IMPORTS = [/\bdecideReview\b/, /lib\/review\/decide\b/];

function chatSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return chatSources(path);
    return /\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name) ? [path] : [];
  });
}

describe('the Argus review-gate hard line', () => {
  const roots = [join(__dirname, '../..'), join(__dirname, '../../../../app/api/chat')];
  const sources = roots.map(chatSources);
  const files = sources.flat();

  it('reads every action source', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(roots)('reads sources under %s', (root) => {
    expect(chatSources(root).length).toBeGreaterThan(0);
  });

  it.each(FORBIDDEN)('no chat source reaches %s', (name) => {
    const reaching = files.filter((file) => readFileSync(file, 'utf8').includes(name));
    expect(reaching).toEqual([]);
  });

  it.each(FORBIDDEN_IMPORTS)(
    'no chat source imports the general review decision: %s',
    (pattern) => {
      const reaching = files.filter((file) => pattern.test(readFileSync(file, 'utf8')));
      expect(reaching).toEqual([]);
    },
  );
});
