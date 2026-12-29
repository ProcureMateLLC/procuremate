import { describe, expect, it } from 'vitest';
import { placementCameraIds, placementEvents } from '../camera-trigger';

const cameraA = 'aaaaaaaa-aaaa-4aaa-aaaa-aaaaaaaaaaaa';
const cameraB = 'bbbbbbbb-bbbb-4bbb-bbbb-bbbbbbbbbbbb';

describe('placementEvents', () => {
  it('turns scene moves and still palms above zero into events', () => {
    expect(placementEvents({ [cameraA]: { scene_moves: 1, static_palms: 2, frames: 40 } })).toEqual(
      {
        viewMoved: [{ cameraId: cameraA, count: 1 }],
        stillPalms: [{ cameraId: cameraA, count: 2 }],
      },
    );
  });

  it('reports nothing for zero or absent keys', () => {
    expect(
      placementEvents({
        [cameraA]: { scene_moves: 0, static_palms: 0, frames: 12 },
        [cameraB]: { windows_inside_palm: 3 },
      }),
    ).toEqual({ viewMoved: [], stillPalms: [] });
    expect(placementEvents({})).toEqual({ viewMoved: [], stillPalms: [] });
  });

  it('keeps each camera’s own counts', () => {
    expect(
      placementEvents({
        [cameraA]: { scene_moves: 2 },
        [cameraB]: { scene_moves: 1, static_palms: 4 },
      }),
    ).toEqual({
      viewMoved: [
        { cameraId: cameraA, count: 2 },
        { cameraId: cameraB, count: 1 },
      ],
      stillPalms: [{ cameraId: cameraB, count: 4 }],
    });
  });

  it('ignores counts that are not positive whole numbers', () => {
    expect(
      placementEvents({
        [cameraA]: { scene_moves: Number.NaN, static_palms: -1 },
        [cameraB]: { scene_moves: 1.5 },
      }),
    ).toEqual({ viewMoved: [], stillPalms: [] });
  });
});

describe('placementCameraIds', () => {
  it('lists each camera named by an event once', () => {
    expect(
      placementCameraIds({
        viewMoved: [
          { cameraId: cameraA, count: 1 },
          { cameraId: cameraB, count: 1 },
        ],
        stillPalms: [{ cameraId: cameraA, count: 3 }],
      }),
    ).toEqual([cameraA, cameraB]);
    expect(placementCameraIds({ viewMoved: [], stillPalms: [] })).toEqual([]);
  });
});
