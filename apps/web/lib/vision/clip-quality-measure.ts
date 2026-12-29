import type { RgbaImage } from '@/lib/images/sharpness';
import {
  frameQuality,
  sampleEvenly,
  summarizeClipQuality,
  type ClipQualitySummary,
  type FrameQuality,
} from '@/lib/vision/clip-quality';

/**
 * Decodes an evenly spaced sample of a clip's frames and measures them
 * (`clip-quality.ts`) for the `camera clip read` log line, inside a time
 * budget, while the model reads the whole clip. It never rejects and never
 * throws: whatever goes wrong becomes a `quality_error` code beside whatever it
 * did measure, so the reading it sits beside is never failed, delayed past the
 * budget or changed. Frames are decoded one at a time and dropped as soon as
 * they are measured; nothing is stored or sent.
 */

/**
 * The longest the read line waits for these numbers, from the start of the
 * measurement. A model read takes 10-40 s (PR #795); a sample of
 * `QUALITY_SAMPLE_FRAMES` takes about 0.1 s on a development laptop and, at the
 * production rate below, about 0.7 s, so this is spent only when something is
 * wrong.
 */
export const CLIP_QUALITY_BUDGET_MS = 1_500;

/**
 * The most frames measured from one clip, spread evenly from its first frame to
 * its last. Production measured about 60 ms a frame (52-66 ms, 2026-10-13/14
 * logs) against 8 ms on a development laptop, so a 32-frame clip ran past the
 * budget on 75 of 92 reads. Every frame is still measured at full size: the
 * documented thresholds keep their meaning.
 */
export const QUALITY_SAMPLE_FRAMES = 12;

/**
 * The longest edge measured. The Helper sends 768 px frames by default, which
 * are measured as they are; a larger frame is scaled down to this first, so
 * the work stays bounded whatever `max_edge` a clip carries.
 */
export const QUALITY_MEASURE_EDGE = 768;

/** The request schema's largest frame (`max_edge` 2048, square): a bigger claim is refused. */
const MAX_FRAME_PIXELS = 2048 * 2048;

/** Why some or all of a clip went unmeasured. */
export type ClipQualityError = 'timeout' | 'decode_failed' | 'unavailable' | 'failed';

/** What the log line carries: numbers, and at most one fixed code. */
export interface ClipQualityLog extends Partial<ClipQualitySummary> {
  /**
   * Frames chosen to be measured: the clip's, up to `QUALITY_SAMPLE_FRAMES`,
   * spread evenly across it. What the numbers below cover.
   */
  quality_sampled_frames: number;
  /**
   * Frames measured. With `quality_masked_frames`, `quality_sampled_frames`,
   * unless `quality_error` says why some were not reached.
   */
  quality_frames: number;
  /**
   * Frames decoded but left out because the outline mask covered all of them:
   * almost entirely strongly green, the outline's colour. Not an error.
   */
  quality_masked_frames: number;
  /** How long the measurement ran, in whole milliseconds. */
  quality_ms: number;
  quality_error?: ClipQualityError;
}

export type FrameDecoder = (jpegB64: string) => Promise<RgbaImage>;

/** One base64 JPEG as RGBA, its longest edge at most `QUALITY_MEASURE_EDGE`. */
export async function decodeClipFrame(jpegB64: string): Promise<RgbaImage> {
  const { default: sharp } = await import('sharp');
  const { data, info } = await sharp(Buffer.from(jpegB64, 'base64'), {
    limitInputPixels: MAX_FRAME_PIXELS,
  })
    .resize({
      width: QUALITY_MEASURE_EDGE,
      height: QUALITY_MEASURE_EDGE,
      fit: 'inside',
      withoutEnlargement: true,
    })
    .toColourspace('srgb')
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  if (info.channels !== 4) throw new Error(`decoded ${info.channels} channels, expected RGBA`);
  return {
    data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
    width: info.width,
    height: info.height,
  };
}

/**
 * Loaded on first use rather than with the route: a native library that fails
 * to load here costs these numbers (`unavailable`), never the reading.
 */
async function loadSharpDecoder(): Promise<FrameDecoder> {
  await import('sharp');
  return decodeClipFrame;
}

export interface MeasureClipQualityOptions {
  budgetMs?: number;
  loadDecoder?: () => Promise<FrameDecoder>;
}

/** The clip's image-quality numbers for the log line. Never rejects. */
export async function measureClipQuality(
  frames: readonly { t: number; jpeg_b64: string }[],
  options: MeasureClipQualityOptions = {},
): Promise<ClipQualityLog> {
  const started = performance.now();
  const sample = sampleEvenly(frames, QUALITY_SAMPLE_FRAMES);
  const measured: FrameQuality[] = [];
  let masked = 0;
  // Shared with the work below, which may still be waiting when the budget ends.
  const state: { expired: boolean; error?: ClipQualityError } = { expired: false };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const budget = new Promise<void>((resolve) => {
      timer = setTimeout(() => {
        state.expired = true;
        resolve();
      }, options.budgetMs ?? CLIP_QUALITY_BUDGET_MS);
    });
    const work = (async () => {
      let decode: FrameDecoder;
      try {
        decode = await (options.loadDecoder ?? loadSharpDecoder)();
      } catch {
        state.error = 'unavailable';
        return;
      }
      for (const frame of sample) {
        // Checked after every wait, so an abandoned measurement stops working.
        if (state.expired) return;
        let img: RgbaImage;
        try {
          img = await decode(frame.jpeg_b64);
        } catch {
          state.error = 'decode_failed';
          continue;
        }
        if (state.expired) return;
        const quality = frameQuality(img);
        if (quality) measured.push(quality);
        else masked += 1;
      }
    })();
    await Promise.race([work, budget]);
  } catch {
    state.error = 'failed';
  } finally {
    clearTimeout(timer);
  }
  const error = state.expired ? 'timeout' : state.error;
  return {
    quality_sampled_frames: sample.length,
    quality_frames: measured.length,
    quality_masked_frames: masked,
    quality_ms: Math.round(performance.now() - started),
    ...summarizeClipQuality(measured),
    ...(error ? { quality_error: error } : {}),
  };
}
