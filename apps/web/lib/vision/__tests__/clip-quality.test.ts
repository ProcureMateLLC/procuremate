import { describe, expect, it } from 'vitest';
import { measureLuma, type RgbaImage } from '@/lib/images/sharpness';
import {
  OUTLINE_MARGIN_PX,
  frameQuality,
  overlayMask,
  percentile,
  sampleEvenly,
  summarizeClipQuality,
} from '../clip-quality';

function image(width: number, height: number, rgb: readonly number[]): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = rgb[0]!;
    data[i + 1] = rgb[1]!;
    data[i + 2] = rgb[2]!;
    data[i + 3] = 255;
  }
  return { data, width, height };
}

function paint(img: RgbaImage, x0: number, x1: number, rgb: readonly number[]): void {
  for (let y = 0; y < img.height; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = (y * img.width + x) * 4;
      img.data[i] = rgb[0]!;
      img.data[i + 1] = rgb[1]!;
      img.data[i + 2] = rgb[2]!;
    }
  }
}

/** Soft vertical bars: a scene with contrast and only gentle edges. */
function softBars(width: number, height: number): RgbaImage {
  const img = image(width, height, [0, 0, 0]);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = Math.round(110 + 60 * Math.sin((2 * Math.PI * x) / 24));
      const i = (y * width + x) * 4;
      img.data[i] = v;
      img.data[i + 1] = v;
      img.data[i + 2] = v;
    }
  }
  return img;
}

describe('percentile', () => {
  it('interpolates between ranks as numpy.percentile does by default', () => {
    const sorted = [1, 2, 3, 4];
    expect(percentile(sorted, 10)).toBeCloseTo(1.3, 10);
    expect(percentile(sorted, 50)).toBeCloseTo(2.5, 10);
    expect(percentile(sorted, 90)).toBeCloseTo(3.7, 10);
    expect(percentile(sorted, 0)).toBe(1);
    expect(percentile(sorted, 100)).toBe(4);
  });

  it('answers the only value of a single-frame list', () => {
    expect(percentile([42], 10)).toBe(42);
    expect(percentile([42], 90)).toBe(42);
  });

  it('refuses an empty list or a rank outside 0-100', () => {
    expect(() => percentile([], 50)).toThrow(RangeError);
    expect(() => percentile([1], 101)).toThrow(RangeError);
  });
});

describe('sampleEvenly', () => {
  const positions = (count: number) => Array.from({ length: count }, (_, i) => i);

  it('keeps every item of a list no longer than the sample', () => {
    expect(sampleEvenly(positions(5), 12)).toEqual([0, 1, 2, 3, 4]);
    expect(sampleEvenly(positions(12), 12)).toEqual(positions(12));
    expect(sampleEvenly([], 12)).toEqual([]);
  });

  it("spreads a long clip's sample from its first frame to its last", () => {
    // The Helper's largest clip: 32 frames, about 8 s at 4 Hz.
    expect(sampleEvenly(positions(32), 12)).toEqual([0, 3, 6, 8, 11, 14, 17, 20, 23, 25, 28, 31]);
  });

  it('keeps the gaps within one position of each other, up to the schema limit', () => {
    for (let count = 13; count <= 48; count++) {
      const picked = sampleEvenly(positions(count), 12);
      expect(picked).toHaveLength(12);
      expect(picked[0]).toBe(0);
      expect(picked.at(-1)).toBe(count - 1);
      const gaps = picked.slice(1).map((position, i) => position - picked[i]!);
      expect(Math.min(...gaps)).toBeGreaterThanOrEqual(1);
      expect(Math.max(...gaps) - Math.min(...gaps)).toBeLessThanOrEqual(1);
    }
  });

  it('refuses a sample too small to hold both ends', () => {
    expect(() => sampleEvenly(positions(5), 1)).toThrow(RangeError);
    expect(() => sampleEvenly(positions(5), 2.5)).toThrow(RangeError);
  });
});

describe('summarizeClipQuality', () => {
  it('summarizes each measure across the clip as p10, p50 and p90', () => {
    const frames = [50, 10, 40, 20, 30].map((v) => ({
      luma: v,
      contrast: v / 10,
      sharpness: v / 1000,
    }));
    expect(summarizeClipQuality(frames)).toEqual({
      luma_p10: 14,
      luma_p50: 30,
      luma_p90: 46,
      contrast_p10: 1.4,
      contrast_p50: 3,
      contrast_p90: 4.6,
      sharpness_p10: 0.014,
      sharpness_p50: 0.03,
      sharpness_p90: 0.046,
    });
  });

  it('rounds luma and contrast to 0.1 and sharpness to 0.0001', () => {
    const summary = summarizeClipQuality([
      { luma: 12.3456, contrast: 7.8912, sharpness: 0.0123456 },
    ]);
    expect(summary.luma_p50).toBe(12.3);
    expect(summary.contrast_p50).toBe(7.9);
    expect(summary.sharpness_p50).toBe(0.0123);
  });

  it('says nothing about a clip with no measured frame', () => {
    expect(summarizeClipQuality([])).toEqual({});
  });
});

describe('overlayMask', () => {
  it("marks the Helper's green outline and a margin around it", () => {
    const img = image(64, 8, [120, 120, 120]);
    paint(img, 30, 31, [0, 255, 0]);
    const mask = overlayMask(img);
    const row = (y: number) => Array.from(mask.subarray(y * 64, (y + 1) * 64));
    for (const y of [0, 4, 7]) {
      const marked = row(y)
        .map((v, x) => (v ? x : -1))
        .filter((x) => x >= 0);
      expect(marked).toEqual(
        Array.from({ length: 2 + 2 * OUTLINE_MARGIN_PX }, (_, k) => 30 - OUTLINE_MARGIN_PX + k),
      );
    }
  });

  it('leaves ordinary colours alone, muted greens included', () => {
    const img = image(48, 4, [120, 120, 120]);
    paint(img, 0, 15, [90, 140, 90]); // a muted green box
    paint(img, 16, 31, [200, 160, 40]); // a yellow label
    paint(img, 32, 47, [40, 60, 200]); // a blue carton
    expect(overlayMask(img).some((v) => v !== 0)).toBe(false);
  });
});

describe('frameQuality', () => {
  it('measures the picture, not the outline drawn over it', () => {
    const plain = softBars(96, 64);
    const outlined = softBars(96, 64);
    paint(outlined, 47, 48, [0, 255, 0]);
    const before = frameQuality(plain)!;
    const after = frameQuality(outlined)!;
    // Unmasked, the crisp line would dominate a soft picture's sharpness.
    expect(measureLuma(outlined).sharpness).toBeGreaterThan(before.sharpness * 4);
    expect(after.sharpness).toBeGreaterThan(before.sharpness * 0.8);
    expect(after.sharpness).toBeLessThan(before.sharpness * 1.25);
    // The margin takes a band of the bars with it, so the mean moves a little.
    expect(Math.abs(after.luma - before.luma)).toBeLessThan(2);
    expect(Math.abs(after.contrast - before.contrast)).toBeLessThan(2);
  });

  it('has nothing to measure in a frame that is all outline green', () => {
    expect(frameQuality(image(32, 32, [0, 255, 0]))).toBeNull();
  });

  it('reads a uniform frame as no contrast and no detail', () => {
    expect(frameQuality(image(32, 32, [12, 12, 12]))).toEqual({
      luma: 12,
      contrast: 0,
      sharpness: 0,
    });
  });
});
