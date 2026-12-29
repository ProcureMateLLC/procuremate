import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// A chat message cannot verify that the lens moved. Room assignment belongs
// on the Cameras page so readings are not silently filed against another room.
const FORBIDDEN = [
  '/api/ui/cameras/room',
  'set_room_camera',
  'setLocationCamera',
  'assignCameraToRoom',
  'record_camera_clip_consent',
  // The browser helpers that record a person's OK (and resume after it).
  'recordClipConsent',
  'resumeCameraMonitoring',
  '@/lib/cameras/monitoring-request',
  '/api/ui/cameras/clip-consent',
];

function actionSources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === '__tests__') return [];
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return actionSources(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

describe('the Argus camera hard line', () => {
  const files = actionSources(join(__dirname, '..'));

  it('reads every action source', () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it.each(FORBIDDEN)('no Argus action reaches %s', (name) => {
    const reaching = files.filter((file) => readFileSync(file, 'utf8').includes(name));
    expect(reaching).toEqual([]);
  });
});
