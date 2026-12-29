import { describe, expect, it } from 'vitest';
import { scaledDimensions, VISION_MAX_DIM } from '../downscale';

describe('scaledDimensions', () => {
  it('caps the long edge at the vision model max resolution', () => {
    expect(VISION_MAX_DIM).toBe(2560);
    // 4032x3024 phone photo → long edge clamped to 2560, aspect preserved.
    expect(scaledDimensions(4032, 3024)).toEqual({ width: 2560, height: 1920 });
  });

  it('caps by the taller edge in portrait', () => {
    expect(scaledDimensions(3024, 4032)).toEqual({ width: 1920, height: 2560 });
  });

  it('never upscales a photo already under the cap', () => {
    expect(scaledDimensions(1200, 800)).toEqual({ width: 1200, height: 800 });
  });

  it('respects a custom maxDim', () => {
    expect(scaledDimensions(4000, 2000, 1000)).toEqual({ width: 1000, height: 500 });
  });

  it('keeps dimensions at least 1 and tolerates a zero edge', () => {
    expect(scaledDimensions(0, 0)).toEqual({ width: 1, height: 1 });
    expect(scaledDimensions(10000, 1)).toEqual({ width: 2560, height: 1 });
  });
});
