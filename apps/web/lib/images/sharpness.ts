/**
 * Client-side sharpness check for shelf photos, run BEFORE upload (PM-420).
 *
 * Scoring the scan against labelled data showed failures cluster hard on bad
 * input — blurry, oblique, shot into a half-open drawer — and the models do
 * not degrade gracefully: a blurry drawer of burs came back, confidently, as a
 * "wrist blood pressure monitor". Catching that photo here costs milliseconds
 * and zero inference spend; catching it after costs a wrong row someone has to
 * notice and fix.
 *
 * The measure is the variance of a 4-neighbour Laplacian over luma, NORMALIZED
 * by the luma variance itself — i.e. "how much of this photo's contrast is
 * sharp detail". The normalization matters: some rooms are genuinely dim, and
 * a dim-but-sharp photo scales both variances together, so dimness alone never
 * reads as blur. Featureless frames (a wall, a lens cap) score 0.
 *
 * This is a NUDGE, not a gate. The threshold errs heavily toward calling
 * photos usable — only the obviously hopeless ones should trip it — and every
 * caller must offer "use it anyway". A photo the check cannot measure at all
 * scores null and is treated as fine (fail open, mirroring downscale.ts).
 *
 * The server scores camera clip frames with the same measure, for the
 * recognize route's log line only (`lib/vision/clip-quality.ts`).
 */

export interface RgbaImage {
  /** RGBA bytes, 4 per pixel, row-major — the shape of canvas ImageData. */
  data: Uint8ClampedArray;
  width: number;
  height: number;
}

/**
 * Scores below this are "likely too blurry to read". Deliberately conservative:
 * sharp structure scores around 1.0 on this scale, smooth gradients around
 * 0.0001 — 0.02 means less than 2% of the photo's contrast is sharp detail.
 */
export const BLURRY_SCORE_THRESHOLD = 0.02;

/**
 * Long-edge cap for measurement. Scoring doesn't need vision-model resolution,
 * and a bounded canvas keeps the check in the low milliseconds on a phone.
 */
export const SHARPNESS_MEASURE_DIM = 512;

/**
 * Ratio of Laplacian variance to luma variance — scale-invariant sharpness.
 * 0 for featureless or degenerate (< 3×3) images. Pure; exported for unit
 * testing (the canvas path around it can't run in jsdom).
 */
export function sharpnessScore(img: RgbaImage): number {
  return measureLuma(img).sharpness;
}

/** One image's luma: its brightness, its contrast and `sharpnessScore`'s measure. */
export interface LumaMeasure {
  /** Pixels measured: the image's, less any excluded. */
  pixels: number;
  /** Mean Rec. 601 luma, 0-255; 0 when no pixel was measured. */
  mean: number;
  /** Standard deviation of that luma: the image's contrast. */
  stdev: number;
  /** Laplacian variance over luma variance, exactly as `sharpnessScore`. */
  sharpness: number;
}

/**
 * `sharpnessScore` with the brightness and contrast it is normalized by, so a
 * caller reads all three from one pass. `exclude` (one byte per pixel, nonzero
 * to leave it out) drops pixels that are not the picture, such as an overlay
 * drawn on it: from the mean and the spread, and from every Laplacian sample
 * that touches one.
 */
export function measureLuma(img: RgbaImage, exclude?: Uint8Array): LumaMeasure {
  const { data, width, height } = img;
  const count = width * height;
  if (exclude && exclude.length !== count) {
    throw new RangeError(`exclude covers ${exclude.length} pixels, the image ${count}`);
  }
  const kept = (p: number) => !exclude || exclude[p] === 0;
  const sampled = (p: number) =>
    kept(p) && kept(p - 1) && kept(p + 1) && kept(p - width) && kept(p + width);

  // Rec. 601 luma. Float32Array keeps the two variance passes allocation-cheap.
  const luma = new Float32Array(count);
  for (let p = 0, i = 0; p < count; p++, i += 4) {
    luma[p] = 0.299 * data[i]! + 0.587 * data[i + 1]! + 0.114 * data[i + 2]!;
  }

  let sum = 0;
  let pixels = 0;
  for (let p = 0; p < count; p++) {
    if (!kept(p)) continue;
    sum += luma[p]!;
    pixels++;
  }
  if (pixels === 0) return { pixels: 0, mean: 0, stdev: 0, sharpness: 0 };
  const mean = sum / pixels;
  let lumaVar = 0;
  for (let p = 0; p < count; p++) {
    if (!kept(p)) continue;
    const d = luma[p]! - mean;
    lumaVar += d * d;
  }
  lumaVar /= pixels;
  const measure = { pixels, mean, stdev: Math.sqrt(lumaVar), sharpness: 0 };
  // No contrast at all → nothing readable in the frame, sharp or not.
  if (width < 3 || height < 3 || lumaVar < 1) return measure;

  // 4-neighbour Laplacian over interior pixels. Its mean is ~0 by construction,
  // so E[L²] is the variance.
  let lapSq = 0;
  let n = 0;
  for (let y = 1; y < height - 1; y++) {
    const row = y * width;
    for (let x = 1; x < width - 1; x++) {
      const p = row + x;
      if (exclude && !sampled(p)) continue;
      const l = 4 * luma[p]! - luma[p - 1]! - luma[p + 1]! - luma[p - width]! - luma[p + width]!;
      lapSq += l * l;
      n++;
    }
  }
  if (n > 0) measure.sharpness = lapSq / n / lumaVar;
  return measure;
}

/**
 * Is this score bad enough to suggest a retake? `null` (couldn't measure)
 * is never blurry — the check must not block what it cannot judge.
 */
export function isLikelyBlurry(score: number | null): boolean {
  return score !== null && score < BLURRY_SCORE_THRESHOLD;
}

/**
 * Decode `file` at a bounded size and score it. Resolves null when the
 * environment can't measure (SSR, undecodable image, no 2d context) — callers
 * treat null as "fine" per isLikelyBlurry.
 */
export async function measureFileSharpness(file: File): Promise<number | null> {
  if (typeof document === 'undefined') return null;
  if (!file.type.startsWith('image/')) return null;

  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return null;
  }

  try {
    const longest = Math.max(bitmap.width, bitmap.height);
    if (longest === 0) return null;
    const scale = Math.min(1, SHARPNESS_MEASURE_DIM / longest);
    const w = Math.max(3, Math.round(bitmap.width * scale));
    const h = Math.max(3, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return null;
    ctx.drawImage(bitmap, 0, 0, w, h);
    return sharpnessScore(ctx.getImageData(0, 0, w, h));
  } catch {
    return null;
  } finally {
    bitmap.close?.();
  }
}
