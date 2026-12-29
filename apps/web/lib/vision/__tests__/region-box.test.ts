import { describe, expect, it } from 'vitest';
import { normalizeRegionBox } from '../region-box';

describe('normalizeRegionBox', () => {
  it('accepts floats and clamps a small model overshoot into the 0..1000 contract', () => {
    expect(normalizeRegionBox([-2.5, '20', 1004, 800.5])).toEqual([0, 20, 1000, 800.5]);
  });

  it.each([null, [0, 0, 10], [0, 0, Number.NaN, 10], [100, 0, 100, 10], [0, 20, 10, 10]])(
    'strips malformed or empty rectangles: %j',
    (value) => {
      expect(normalizeRegionBox(value)).toBeNull();
    },
  );
});
