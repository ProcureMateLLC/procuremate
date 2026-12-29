import { describe, expect, it } from 'vitest';
import {
  BLURRY_SCORE_THRESHOLD,
  isLikelyBlurry,
  measureLuma,
  sharpnessScore,
  type RgbaImage,
} from '../sharpness';

/** Uniform gray RGBA image. */
function flat(width: number, height: number, value = 128): RgbaImage {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = value;
    data[i + 1] = value;
    data[i + 2] = value;
    data[i + 3] = 255;
  }
  return { data, width, height };
}

/** Vertical bars every `period` px — hard edges, like shelf labels/box seams. */
function bars(width: number, height: number, period = 8, lo = 20, hi = 235): RgbaImage {
  const img = flat(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = Math.floor(x / period) % 2 === 0 ? lo : hi;
      const i = (y * width + x) * 4;
      img.data[i] = v;
      img.data[i + 1] = v;
      img.data[i + 2] = v;
    }
  }
  return img;
}

/** Smooth horizontal luminance ramp — plenty of contrast, no sharp detail. */
function ramp(width: number, height: number): RgbaImage {
  const img = flat(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const v = Math.round((x / (width - 1)) * 255);
      const i = (y * width + x) * 4;
      img.data[i] = v;
      img.data[i + 1] = v;
      img.data[i + 2] = v;
    }
  }
  return img;
}

/** Box blur with the given radius — the test's stand-in for camera shake. */
function boxBlur(img: RgbaImage, radius: number): RgbaImage {
  const { width, height } = img;
  const out = flat(width, height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let sum = 0;
      let n = 0;
      for (let dy = -radius; dy <= radius; dy++) {
        for (let dx = -radius; dx <= radius; dx++) {
          const yy = y + dy;
          const xx = x + dx;
          if (yy < 0 || yy >= height || xx < 0 || xx >= width) continue;
          sum += img.data[(yy * width + xx) * 4]!;
          n++;
        }
      }
      const v = Math.round(sum / n);
      const i = (y * width + x) * 4;
      out.data[i] = v;
      out.data[i + 1] = v;
      out.data[i + 2] = v;
    }
  }
  return out;
}

/** Scale every channel toward mid-gray — a dim, low-contrast version. */
function dimmed(img: RgbaImage, factor: number): RgbaImage {
  const out = flat(img.width, img.height);
  for (let i = 0; i < img.data.length; i += 4) {
    for (let c = 0; c < 3; c++) {
      out.data[i + c] = Math.round(128 + (img.data[i + c]! - 128) * factor);
    }
  }
  return out;
}

describe('sharpnessScore', () => {
  it('scores sharp structure far above the blurry threshold', () => {
    expect(sharpnessScore(bars(96, 96))).toBeGreaterThan(BLURRY_SCORE_THRESHOLD * 5);
  });

  it('scores a featureless frame as 0 — nothing readable', () => {
    expect(sharpnessScore(flat(96, 96))).toBe(0);
  });

  it('scores smooth contrast (no detail) below the threshold', () => {
    // A ramp has plenty of contrast but no sharp detail anywhere — the
    // pathological "confident but unreadable" input.
    expect(sharpnessScore(ramp(96, 96))).toBeLessThan(BLURRY_SCORE_THRESHOLD);
  });

  it('drops hard when the same content is blurred', () => {
    const sharp = sharpnessScore(bars(96, 96));
    const blurred = sharpnessScore(boxBlur(bars(96, 96), 3));
    expect(blurred).toBeLessThan(sharp / 5);
  });

  it('is contrast-invariant: a dim sharp photo is NOT blurry', () => {
    // Some rooms are genuinely dim (the ticket calls this out) — dimness must
    // not masquerade as blur, or the nudge fights people it shouldn't.
    const bright = sharpnessScore(bars(96, 96));
    const dim = sharpnessScore(dimmed(bars(96, 96), 0.25));
    expect(dim).toBeGreaterThan(bright * 0.5);
    expect(isLikelyBlurry(dim)).toBe(false);
  });

  it('survives degenerate inputs without NaN', () => {
    expect(sharpnessScore(flat(1, 1))).toBe(0);
    expect(sharpnessScore(flat(2, 2))).toBe(0);
    expect(Number.isNaN(sharpnessScore(bars(3, 3)))).toBe(false);
  });
});

describe('measureLuma', () => {
  it('reports mean luma and its spread beside the same sharpness score', () => {
    const img = bars(96, 96, 8, 20, 220);
    const measure = measureLuma(img);
    expect(measure.pixels).toBe(96 * 96);
    // Half the columns at 20, half at 220: mean 120, standard deviation 100.
    expect(measure.mean).toBeCloseTo(120, 3);
    expect(measure.stdev).toBeCloseTo(100, 3);
    expect(measure.sharpness).toBe(sharpnessScore(img));
  });

  it('weights the channels as Rec. 601 luma', () => {
    const img = flat(4, 4);
    for (let i = 0; i < img.data.length; i += 4) {
      img.data[i] = 0;
      img.data[i + 1] = 255;
      img.data[i + 2] = 0;
    }
    expect(measureLuma(img).mean).toBeCloseTo(0.587 * 255, 3);
  });

  it('leaves excluded pixels out of the mean, the spread and the sharpness', () => {
    // A blurred scene with one crisp bright line drawn over it, like an overlay.
    const img = boxBlur(bars(96, 96), 3);
    const exclude = new Uint8Array(96 * 96);
    for (let y = 0; y < 96; y++) {
      for (let x = 46; x <= 49; x++) {
        const i = (y * 96 + x) * 4;
        img.data[i] = 255;
        img.data[i + 1] = 255;
        img.data[i + 2] = 255;
        exclude[y * 96 + x] = 1;
      }
    }
    for (let y = 0; y < 96; y++) {
      // A margin either side, so no Laplacian sample reaches the line.
      exclude[y * 96 + 45] = 1;
      exclude[y * 96 + 50] = 1;
    }
    const withLine = measureLuma(img);
    const masked = measureLuma(img, exclude);
    expect(masked.pixels).toBe(96 * 96 - 96 * 6);
    expect(masked.mean).toBeLessThan(withLine.mean);
    expect(masked.sharpness).toBeLessThan(withLine.sharpness / 3);
  });

  it('measures nothing when every pixel is excluded', () => {
    const measure = measureLuma(bars(8, 8), new Uint8Array(64).fill(1));
    expect(measure).toEqual({ pixels: 0, mean: 0, stdev: 0, sharpness: 0 });
  });

  it('refuses a mask that does not cover the image', () => {
    expect(() => measureLuma(flat(4, 4), new Uint8Array(15))).toThrow(RangeError);
  });
});

describe('isLikelyBlurry', () => {
  it('flags only scores clearly under the threshold', () => {
    expect(isLikelyBlurry(0)).toBe(true);
    expect(isLikelyBlurry(BLURRY_SCORE_THRESHOLD / 2)).toBe(true);
    expect(isLikelyBlurry(BLURRY_SCORE_THRESHOLD * 2)).toBe(false);
  });

  it('fails open when measurement was impossible', () => {
    // null = "could not measure" (undecodable file, no canvas). Never block
    // an upload because the CHECK failed — the check is a nudge, not a gate.
    expect(isLikelyBlurry(null)).toBe(false);
  });
});
