import { describe, expect, it } from 'vitest';
import type { CameraHubCamera } from '../camera-hub';
import { homeCameraLayout, homeCameraRowIsWide, homeCameraViews } from '../home-camera-grid';

type Candidate = Pick<CameraHubCamera, 'state' | 'connectionType'>;

const watching: Candidate = { state: 'monitoring', connectionType: 'rtsp' };

describe('homeCameraLayout', () => {
  it.each([
    [0, null],
    [1, 'single'],
    [2, 'two'],
    [3, 'three'],
    [4, 'two'],
    [5, 'three'],
    [6, 'three'],
    [9, 'three'],
    [10, 'three'],
  ] as const)('lays out %i cameras as %s', (count, layout) => {
    expect(homeCameraLayout(count)).toBe(layout);
  });
});

describe('homeCameraViews', () => {
  it('keeps only cameras Home shows a live tile for', () => {
    const cameras: (Candidate & { id: string })[] = [
      { id: 'a', ...watching },
      { id: 'b', state: 'needs_setup', connectionType: 'rtsp' },
      { id: 'c', state: 'paused', connectionType: 'rtsp' },
      { id: 'd', state: 'error', connectionType: 'webcam' },
      { id: 'e', state: 'error', connectionType: 'phone' },
      { id: 'f', state: 'error', connectionType: 'rtsp' },
    ];
    expect(homeCameraViews(cameras).map((camera) => camera.id)).toEqual(['a', 'c', 'f']);
  });
});

describe('homeCameraRowIsWide', () => {
  const cameras = (count: number): Candidate[] =>
    Array.from({ length: count }, () => ({ ...watching }));

  it.each([
    [0, false],
    [1, false],
    [2, false],
    [3, true],
    // Four stay a 2×2 inside the column: those tiles are already the size of a 3×2
    // in the wide row, and the wider 2×2 would push Argus a screen further down.
    [4, false],
    [5, true],
    [6, true],
    [9, true],
    [10, true],
  ])('widens the camera row for %i cameras: %s', (count, wide) => {
    expect(homeCameraRowIsWide({ cameras: cameras(count), monitoringBlocked: false })).toBe(wide);
  });

  it('counts only cameras with a live tile', () => {
    const fourViews: Candidate[] = [
      ...cameras(4),
      { state: 'needs_setup', connectionType: 'rtsp' },
      { state: 'error', connectionType: 'webcam' },
    ];
    expect(homeCameraRowIsWide({ cameras: fourViews, monitoringBlocked: false })).toBe(false);
    expect(
      homeCameraRowIsWide({ cameras: [...fourViews, { ...watching }], monitoringBlocked: false }),
    ).toBe(true);
  });

  it('stays in the column when the plan pauses monitoring (Home shows no tiles then)', () => {
    expect(homeCameraRowIsWide({ cameras: cameras(6), monitoringBlocked: true })).toBe(false);
  });
});
