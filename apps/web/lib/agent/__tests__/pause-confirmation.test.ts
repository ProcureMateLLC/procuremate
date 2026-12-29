import { describe, expect, it } from 'vitest';
import { PAUSE_CONFIRM_MIN_DELAY_MS, pausedCamerasToConfirm } from '../pause-confirmation';

const heartbeatAt = new Date('2026-10-19T19:00:00Z');
const paused = (age: number | null) => [
  {
    id: 'camera',
    pausedAt: age === null ? null : new Date(heartbeatAt.getTime() - age).toISOString(),
  },
];

describe('pausedCamerasToConfirm', () => {
  it('requires an explicit active list', () => {
    expect(pausedCamerasToConfirm(paused(null), undefined, [], heartbeatAt)).toEqual([]);
  });
  it.each([
    [['camera'], []],
    [[], ['camera']],
  ])('excludes cameras that are active or failed', (active, failed) => {
    expect(pausedCamerasToConfirm(paused(46_000), active, failed, heartbeatAt)).toEqual([]);
  });
  it.each([45_000, 46_000, null])(
    'confirms an absent camera after the boundary or a legacy pause: %s',
    (age) => {
      expect(PAUSE_CONFIRM_MIN_DELAY_MS).toBe(45_000);
      expect(pausedCamerasToConfirm(paused(age), [], undefined, heartbeatAt)).toEqual(['camera']);
    },
  );
  it.each([30_000, 44_999, -10_000])('refuses an early or future pause: %s', (age) => {
    expect(pausedCamerasToConfirm(paused(age), [], [], heartbeatAt)).toEqual([]);
  });
  it('does not turn an invalid pause timestamp into evidence', () => {
    expect(
      pausedCamerasToConfirm([{ id: 'camera', pausedAt: 'invalid' }], [], [], heartbeatAt),
    ).toEqual([]);
  });
});
