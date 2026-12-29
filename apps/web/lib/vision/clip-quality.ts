import { measureLuma, type RgbaImage } from '@/lib/images/sharpness';

/**
 * Image-quality numbers for one camera clip: how bright, how contrasty and how
 * sharp its frames were. On 2026-10-12 one camera sent about 30 clips and the
 * cloud read 29 as empty; nobody may look at the footage, so the
 * `camera clip read` log line carries these numbers instead, to tell a dark or
 * blurry clip from a clear one. Numbers only: no frame, crop or text leaves
 * this module. Pure; `clip-quality-measure.ts` decodes the frames and bounds
 * the work. This is logging, never request framing: nothing here reaches the
 * model or enters `clipPolicyId`.
 *
 * The meaning of each number and the rules of thumb for reading them are in
 * fixtures/camera/production-monitoring.md ("Clip image quality").
 */

/**
 * How much greener than both red and blue a pixel must be to be taken for the
 * Helper's outline of the watched area, pure (0, 255, 0) when drawn
 * (`_OUTLINE` in agent/procuremate_agent/inference/clip.py). After JPEG's
 * halved colour resolution the outline reads near (75, 200, 75); a muted green
 * box, (90, 140, 90), stays in the picture.
 */
const OUTLINE_GREENNESS = 60;

/**
 * Pixels this close to the outline are left out too. JPEG codes 8 x 8 pixel
 * blocks, so a crisp bright line rings through the block it crosses, and that
 * ringing reads as fine detail in a frame that has none of its own.
 */
export const OUTLINE_MARGIN_PX = 8;

/** One frame's numbers, before any rounding. */
export interface FrameQuality {
  /** Mean Rec. 601 luma, 0 (black) to 255 (white). */
  luma: number;
  /** Standard deviation of that luma. */
  contrast: number;
  /** `sharpnessScore`: Laplacian variance over luma variance. */
  sharpness: number;
}

/** Each measure across one clip's frames: the 10th, 50th and 90th percentiles. */
export interface ClipQualitySummary {
  luma_p10: number;
  luma_p50: number;
  luma_p90: number;
  contrast_p10: number;
  contrast_p50: number;
  contrast_p90: number;
  sharpness_p10: number;
  sharpness_p50: number;
  sharpness_p90: number;
}

/**
 * Whether `src` marks anything within `radius` along one axis, for every
 * pixel: `lines` runs of `length` pixels, `step` apart inside a run and
 * `stride` apart between runs. Two scans per run, so the cost does not grow
 * with the radius.
 */
function dilateAlong(
  src: Uint8Array,
  length: number,
  lines: number,
  step: number,
  stride: number,
  radius: number,
): Uint8Array {
  const out = new Uint8Array(src.length);
  for (let line = 0; line < lines; line++) {
    const base = line * stride;
    let last = -Infinity;
    for (let k = 0; k < length; k++) {
      if (src[base + k * step]) last = k;
      if (k - last <= radius) out[base + k * step] = 1;
    }
    let next = Infinity;
    for (let k = length - 1; k >= 0; k--) {
      if (src[base + k * step]) next = k;
      if (next - k <= radius) out[base + k * step] = 1;
    }
  }
  return out;
}

/**
 * The pixels that are the Helper's outline rather than the camera's picture,
 * with an `OUTLINE_MARGIN_PX` square margin around them: one byte per pixel,
 * 1 to leave it out. A strongly green product is left out with it, which costs
 * a little of the frame and never adds detail.
 */
export function overlayMask(img: RgbaImage): Uint8Array {
  const { data, width, height } = img;
  const core = new Uint8Array(width * height);
  for (let p = 0, i = 0; p < core.length; p++, i += 4) {
    if (data[i + 1]! - Math.max(data[i]!, data[i + 2]!) >= OUTLINE_GREENNESS) core[p] = 1;
  }
  const rows = dilateAlong(core, width, height, 1, width, OUTLINE_MARGIN_PX);
  return dilateAlong(rows, height, width, width, 1, OUTLINE_MARGIN_PX);
}

/**
 * One frame's brightness, contrast and sharpness, the Helper's outline left
 * out. Null when the outline mask leaves nothing of the picture to measure.
 */
export function frameQuality(img: RgbaImage): FrameQuality | null {
  const measure = measureLuma(img, overlayMask(img));
  if (measure.pixels === 0) return null;
  return { luma: measure.mean, contrast: measure.stdev, sharpness: measure.sharpness };
}

/**
 * At most `max` of `items`, spread evenly from the first to the last: all of
 * them when there are no more than `max`. Positions are rounded to whole
 * items, so the gaps between picks differ by at most one. A clip's frames are
 * about evenly spaced in time, so an evenly spaced sample of them covers the
 * whole clip, the reach and the stretches before and after it.
 */
export function sampleEvenly<T>(items: readonly T[], max: number): T[] {
  if (!Number.isInteger(max) || max < 2) {
    throw new RangeError(`a sample of ${max} cannot hold both the first item and the last`);
  }
  if (items.length <= max) return items.slice();
  const step = (items.length - 1) / (max - 1);
  return Array.from({ length: max }, (_, i) => items[Math.round(i * step)]!);
}

/**
 * The `p`th percentile (0-100) of ascending values, interpolated between
 * ranks as `numpy.percentile` does by default, so a replay in Python agrees.
 */
export function percentile(sortedAscending: readonly number[], p: number): number {
  const n = sortedAscending.length;
  if (n === 0) throw new RangeError('a percentile needs at least one value');
  if (!(p >= 0 && p <= 100)) throw new RangeError(`percentile rank ${p} is outside 0-100`);
  const rank = (p / 100) * (n - 1);
  const below = Math.floor(rank);
  const above = Math.ceil(rank);
  const low = sortedAscending[below]!;
  return low + (sortedAscending[above]! - low) * (rank - below);
}

function spread(values: number[], decimals: number): [number, number, number] {
  const sorted = values.slice().sort((a, b) => a - b);
  const scale = 10 ** decimals;
  const at = (p: number) => Math.round(percentile(sorted, p) * scale) / scale;
  return [at(10), at(50), at(90)];
}

/**
 * The clip's percentiles, luma and contrast to 0.1 and sharpness to 0.0001.
 * Nothing at all for a clip with no measured frame: absent, never zero.
 */
export function summarizeClipQuality(frames: readonly FrameQuality[]): Partial<ClipQualitySummary> {
  if (frames.length === 0) return {};
  const [luma_p10, luma_p50, luma_p90] = spread(
    frames.map((frame) => frame.luma),
    1,
  );
  const [contrast_p10, contrast_p50, contrast_p90] = spread(
    frames.map((frame) => frame.contrast),
    1,
  );
  const [sharpness_p10, sharpness_p50, sharpness_p90] = spread(
    frames.map((frame) => frame.sharpness),
    4,
  );
  return {
    luma_p10,
    luma_p50,
    luma_p90,
    contrast_p10,
    contrast_p50,
    contrast_p90,
    sharpness_p10,
    sharpness_p50,
    sharpness_p90,
  };
}
