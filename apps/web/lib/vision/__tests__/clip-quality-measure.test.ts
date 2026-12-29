import sharp from 'sharp';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { RgbaImage } from '@/lib/images/sharpness';
import { sampleEvenly } from '../clip-quality';
import {
  CLIP_QUALITY_BUDGET_MS,
  QUALITY_MEASURE_EDGE,
  QUALITY_SAMPLE_FRAMES,
  decodeClipFrame,
  measureClipQuality,
  type ClipQualityLog,
  type FrameDecoder,
} from '../clip-quality-measure';
import {
  blurred,
  clipFrame,
  exposed,
  fogged,
  jpegB64,
  noise,
  sensorNoise,
  shaken,
  shelfScene,
  solid,
  type RgbFrame,
} from './clip-quality-scenes';

/**
 * The rules of thumb fixtures/camera/production-monitoring.md ("Clip image
 * quality") gives for these numbers, measured on these same synthetic scenes.
 */
const TOO_DARK_LUMA = 20;
const BLURRY_SHARPNESS = 0.02;

async function clipOf(...frames: RgbFrame[]): Promise<{ t: number; jpeg_b64: string }[]> {
  return Promise.all(frames.map((frame, i) => clipFrame(frame, i * 0.25)));
}

async function measured(...frames: RgbFrame[]): Promise<ClipQualityLog> {
  return measureClipQuality(await clipOf(...frames));
}

const NOT_A_JPEG = 'A'.repeat(64);

describe('measureClipQuality on synthetic frames', () => {
  it('reads a dark clip as dark, flat and without detail', async () => {
    const quality = await measured(solid([12, 12, 12]), solid([12, 12, 12]));
    expect(quality.quality_frames).toBe(2);
    expect(quality.quality_error).toBeUndefined();
    expect(quality.luma_p50).toBeGreaterThan(10);
    expect(quality.luma_p50).toBeLessThan(14);
    expect(quality.contrast_p50).toBeLessThan(1.5);
    expect(quality.sharpness_p50).toBeLessThan(BLURRY_SHARPNESS);
  });

  it('reads a bright clip as bright', async () => {
    const quality = await measured(solid([235, 235, 235]), solid([235, 235, 235]));
    expect(quality.luma_p50).toBeGreaterThan(232);
    expect(quality.luma_p50).toBeLessThan(238);
    expect(quality.contrast_p50).toBeLessThan(1.5);
  });

  it('reads noise as high contrast and high "sharpness": detail with no picture', async () => {
    const quality = await measured(noise(1), noise(2));
    expect(quality.contrast_p50).toBeGreaterThan(30);
    expect(quality.sharpness_p50).toBeGreaterThan(1);
  });

  it('separates a sharp shelf from the same shelf out of focus', async () => {
    const shelf = shelfScene();
    const sharpClip = await measured(shelf, shelf);
    const soft = await blurred(shelf, 4);
    const softClip = await measured(soft, soft);
    expect(sharpClip.sharpness_p50).toBeGreaterThan(BLURRY_SHARPNESS * 3);
    expect(softClip.sharpness_p50).toBeLessThan(BLURRY_SHARPNESS);
    // Blur barely moves the brightness: dark and blurry are separate numbers.
    expect(Math.abs(softClip.luma_p50! - sharpClip.luma_p50!)).toBeLessThan(3);
  });

  it("does not count the Helper's crisp outline as detail in a blurred frame", async () => {
    const soft = await blurred(shelfScene(), 4);
    const withOutline = await measureClipQuality([await clipFrame(soft), await clipFrame(soft)]);
    const without = await measureClipQuality([
      { t: 0, jpeg_b64: await jpegB64(soft) },
      { t: 0.25, jpeg_b64: await jpegB64(soft) },
    ]);
    expect(withOutline.sharpness_p50).toBeLessThan(without.sharpness_p50! * 1.3);
    expect(withOutline.sharpness_p50).toBeLessThan(BLURRY_SHARPNESS);
  });

  it('reads a dim but focused shelf as dark, not as blurry', async () => {
    const dim = exposed(shelfScene(), 1 / 8);
    const quality = await measured(dim, dim);
    expect(quality.luma_p50).toBeLessThan(TOO_DARK_LUMA);
    expect(quality.sharpness_p50).toBeGreaterThan(BLURRY_SHARPNESS);
  });

  it('summarizes across frames, so a dark stretch shows at p10 and not at p50', async () => {
    const shelf = shelfScene();
    const dark = solid([8, 8, 8]);
    const quality = await measured(dark, dark, shelf, shelf, shelf);
    expect(quality.quality_sampled_frames).toBe(5);
    expect(quality.quality_frames).toBe(5);
    expect(quality.luma_p10).toBeLessThan(TOO_DARK_LUMA);
    expect(quality.luma_p50).toBeGreaterThan(TOO_DARK_LUMA * 2);
  });

  it('counts a frame the outline mask leaves nothing of, instead of dropping it silently', async () => {
    // Strongly green all over: the outline mask takes the whole picture.
    const green = solid([20, 230, 20]);
    const quality = await measured(green, shelfScene(), green);
    expect(quality.quality_sampled_frames).toBe(3);
    expect(quality.quality_frames).toBe(1);
    expect(quality.quality_masked_frames).toBe(2);
    expect(quality.quality_error).toBeUndefined();
    expect(quality.luma_p50).toBeGreaterThan(TOO_DARK_LUMA);
  });

  it('counts no masked frame in an ordinary clip', async () => {
    const quality = await measured(shelfScene(), solid([12, 12, 12]));
    expect(quality.quality_frames).toBe(2);
    expect(quality.quality_masked_frames).toBe(0);
  });

  it('logs numbers only, apart from a fixed error code', async () => {
    const quality = await measureClipQuality([
      await clipFrame(shelfScene()),
      { t: 0.25, jpeg_b64: NOT_A_JPEG },
    ]);
    for (const [key, value] of Object.entries(quality)) {
      if (key === 'quality_error') expect(value).toBe('decode_failed');
      else expect(typeof value).toBe('number');
    }
    expect(Number.isInteger(quality.quality_ms)).toBe(true);
    expect(quality.quality_ms).toBeGreaterThanOrEqual(0);
  });
});

/**
 * 2026-10-13/14 production: 75 of 92 read lines timed out, measuring about 60 ms
 * a frame against 8 ms on a development laptop, so a 32-frame clip never fit
 * its 1.5 s. A long clip is measured from an evenly spaced sample instead.
 */
describe('measureClipQuality on long clips', () => {
  /** A clip of `count` frames, each with its own placeholder bytes. */
  function placeholders(count: number): { t: number; jpeg_b64: string }[] {
    return Array.from({ length: count }, (_, i) => ({
      t: i * 0.25,
      jpeg_b64: `FRAME${String(i).padStart(2, '0')}${'A'.repeat(32)}`,
    }));
  }

  it('measures an evenly spaced sample of a long clip, first frame to last, and says how many', async () => {
    const frame = await decodeClipFrame((await clipFrame(shelfScene())).jpeg_b64);
    const decoded: string[] = [];
    const decoder: FrameDecoder = (jpegB64) => {
      decoded.push(jpegB64);
      return Promise.resolve(frame);
    };
    const clip = placeholders(32);
    const quality = await measureClipQuality(clip, { loadDecoder: () => Promise.resolve(decoder) });
    expect(decoded).toEqual(sampleEvenly(clip, QUALITY_SAMPLE_FRAMES).map((f) => f.jpeg_b64));
    expect(decoded[0]).toBe(clip[0]!.jpeg_b64);
    expect(decoded.at(-1)).toBe(clip[31]!.jpeg_b64);
    expect(quality.quality_sampled_frames).toBe(QUALITY_SAMPLE_FRAMES);
    expect(quality.quality_frames).toBe(QUALITY_SAMPLE_FRAMES);
    expect(quality.quality_masked_frames).toBe(0);
    expect(quality.quality_error).toBeUndefined();
  });

  it('samples the largest clip the schema accepts the same way', async () => {
    const decoder = vi.fn<FrameDecoder>(() => Promise.reject(new Error('not a JPEG')));
    const quality = await measureClipQuality(placeholders(48), {
      loadDecoder: () => Promise.resolve(decoder),
    });
    expect(decoder).toHaveBeenCalledTimes(QUALITY_SAMPLE_FRAMES);
    expect(quality.quality_sampled_frames).toBe(QUALITY_SAMPLE_FRAMES);
    expect(quality.quality_error).toBe('decode_failed');
  });

  it('measures every frame of a clip no longer than the sample', async () => {
    const decoder = vi.fn<FrameDecoder>(() => Promise.reject(new Error('not a JPEG')));
    const quality = await measureClipQuality(placeholders(QUALITY_SAMPLE_FRAMES), {
      loadDecoder: () => Promise.resolve(decoder),
    });
    expect(decoder).toHaveBeenCalledTimes(QUALITY_SAMPLE_FRAMES);
    expect(quality.quality_sampled_frames).toBe(QUALITY_SAMPLE_FRAMES);
  });

  it('keeps the sample production-monitoring.md documents', () => {
    expect(QUALITY_SAMPLE_FRAMES).toBe(12);
  });

  describe('a full 32-frame 768 px clip', () => {
    let clip: { t: number; jpeg_b64: string }[];

    beforeAll(async () => {
      const shelf = shelfScene();
      const soft = await blurred(shelf, 2);
      clip = await Promise.all(
        Array.from({ length: 32 }, (_, i) => clipFrame(i % 2 ? shelf : soft, i * 0.25)),
      );
      // Warm the image library and the measuring code: the bound below is for
      // the steady state, so a slow first load cannot fail it.
      await measureClipQuality(clip.slice(0, 2));
    });

    it('is decoded and measured only for its sample', async () => {
      // A generous budget, so a slow test machine still measures every sampled frame.
      const quality = await measureClipQuality(clip, { budgetMs: 30_000 });
      expect(quality.quality_error).toBeUndefined();
      expect(quality.quality_sampled_frames).toBe(QUALITY_SAMPLE_FRAMES);
      expect(quality.quality_frames).toBe(QUALITY_SAMPLE_FRAMES);
      expect(quality.quality_masked_frames).toBe(0);
    }, 40_000);

    /**
     * V8 coverage (`test:ci`) makes this measurement about seven times slower
     * (0.7 s for the sample on a development laptop) and says nothing about
     * production, so the time bound holds for uninstrumented runs only.
     * Vitest offers no public flag; its worker state is read, and should that
     * ever move, the bound runs under coverage and fails here, loudly.
     */
    const instrumented =
      (globalThis as { __vitest_worker__?: { config?: { coverage?: { enabled?: boolean } } } })
        .__vitest_worker__?.config?.coverage?.enabled === true;

    it.skipIf(instrumented)('is measured in well under its budget', async () => {
      const quality = await measureClipQuality(clip);
      expect(quality.quality_error).toBeUndefined();
      expect(quality.quality_frames).toBe(QUALITY_SAMPLE_FRAMES);
      // About 0.1 s on a development laptop, against 0.27 s for all 32 frames.
      // Deliberately generous; production runs about 7x slower per frame, which
      // only the sample bounds (production-monitoring.md, "Cost").
      expect(quality.quality_ms).toBeLessThan(CLIP_QUALITY_BUDGET_MS / 2);
    });
  });
});

/**
 * The evidence behind the documented rules of thumb, so the table in
 * production-monitoring.md can be reproduced and cannot drift unnoticed.
 */
describe('the documented calibration', () => {
  async function p50(frame: RgbFrame) {
    const quality = await measured(frame, frame);
    return {
      luma: quality.luma_p50!,
      contrast: quality.contrast_p50!,
      sharpness: quality.sharpness_p50!,
    };
  }

  it('puts three stops of underexposure below the dark line and two above it', async () => {
    const shelf = shelfScene();
    const normal = await p50(shelf);
    expect(normal.luma).toBeGreaterThan(120);
    expect(normal.luma).toBeLessThan(145);
    expect((await p50(exposed(shelf, 1 / 4))).luma).toBeGreaterThan(TOO_DARK_LUMA);
    const threeStops = await p50(exposed(shelf, 1 / 8));
    expect(threeStops.luma).toBeLessThan(TOO_DARK_LUMA);
    // Still in focus: the score is normalized by contrast, so dimness alone is not blur.
    expect(threeStops.sharpness).toBeGreaterThan(1);
  });

  it('puts the blurry line between a 2 px and a 2.5 px gaussian blur', async () => {
    const shelf = shelfScene();
    expect((await p50(shelf)).sharpness).toBeGreaterThan(1);
    expect((await p50(await blurred(shelf, 2))).sharpness).toBeGreaterThan(BLURRY_SHARPNESS);
    expect((await p50(await blurred(shelf, 2.5))).sharpness).toBeLessThan(BLURRY_SHARPNESS);
    expect((await p50(await blurred(shelf, 4))).sharpness).toBeLessThan(0.005);
  });

  it('reads fog or glare as bright with little contrast, not as blur', async () => {
    const fog = await p50(fogged(shelfScene(), 0.85));
    expect(fog.luma).toBeGreaterThan(200);
    expect(fog.contrast).toBeLessThan(10);
    expect(fog.sharpness).toBeGreaterThan(1);
  });

  it('barely moves for camera shake: edges along the smear stay crisp', async () => {
    expect((await p50(await shaken(shelfScene(), 15))).sharpness).toBeGreaterThan(0.2);
  });

  it('reads sensor noise in a very dark frame as detail', async () => {
    const veryDark = exposed(shelfScene(), 1 / 32);
    const clean = await p50(veryDark);
    const noisy = await p50(sensorNoise(veryDark, 3));
    expect(noisy.luma).toBeLessThan(TOO_DARK_LUMA);
    expect(noisy.sharpness).toBeGreaterThan(clean.sharpness * 1.5);
  });
});

describe('measureClipQuality failures', () => {
  it('measures the frames it can decode and says some could not be', async () => {
    const shelf = await clipFrame(shelfScene());
    const quality = await measureClipQuality([shelf, { t: 0.25, jpeg_b64: NOT_A_JPEG }, shelf]);
    expect(quality.quality_frames).toBe(2);
    expect(quality.quality_error).toBe('decode_failed');
    expect(quality.luma_p50).toBeGreaterThan(TOO_DARK_LUMA);
  });

  it('logs no percentiles when no frame decodes', async () => {
    const quality = await measureClipQuality([
      { t: 0, jpeg_b64: NOT_A_JPEG },
      { t: 0.25, jpeg_b64: NOT_A_JPEG },
    ]);
    expect(quality).toEqual({
      quality_sampled_frames: 2,
      quality_frames: 0,
      quality_masked_frames: 0,
      quality_ms: expect.any(Number) as unknown,
      quality_error: 'decode_failed',
    });
  });

  it('says the measurer is unavailable when the image library cannot load', async () => {
    const quality = await measureClipQuality([{ t: 0, jpeg_b64: NOT_A_JPEG }], {
      loadDecoder: () => Promise.reject(new Error('native module missing')),
    });
    expect(quality).toEqual({
      quality_sampled_frames: 1,
      quality_frames: 0,
      quality_masked_frames: 0,
      quality_ms: expect.any(Number) as unknown,
      quality_error: 'unavailable',
    });
  });

  it('gives up at its time budget with what it measured so far', async () => {
    const first = await decodeClipFrame((await clipFrame(shelfScene())).jpeg_b64);
    let calls = 0;
    /** A decode that never finishes, like a wedged native call. */
    const stuck = new Promise<RgbaImage>(() => undefined);
    const decoder: FrameDecoder = () => {
      calls += 1;
      return calls === 1 ? Promise.resolve(first) : stuck;
    };
    const started = Date.now();
    const quality = await measureClipQuality(
      Array.from({ length: 6 }, (_, i) => ({ t: i * 0.25, jpeg_b64: NOT_A_JPEG })),
      { budgetMs: 40, loadDecoder: () => Promise.resolve(decoder) },
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(quality.quality_error).toBe('timeout');
    // Six chosen, one measured: the line says how much of the sample it covers.
    expect(quality.quality_sampled_frames).toBe(6);
    expect(quality.quality_frames).toBe(1);
    expect(quality.luma_p50).toBeGreaterThan(TOO_DARK_LUMA);
    // Abandoned, not left running: no frame after the stuck one is started.
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls).toBe(2);
  });

  it('stops between frames once the budget is spent', async () => {
    const frame = await decodeClipFrame((await clipFrame(shelfScene())).jpeg_b64);
    const decoder = vi.fn<FrameDecoder>(
      () => new Promise((resolve) => setTimeout(() => resolve(frame), 25)),
    );
    const quality = await measureClipQuality(
      Array.from({ length: 20 }, (_, i) => ({ t: i * 0.25, jpeg_b64: NOT_A_JPEG })),
      { budgetMs: 60, loadDecoder: () => Promise.resolve(decoder) },
    );
    expect(quality.quality_error).toBe('timeout');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(decoder.mock.calls.length).toBeLessThan(6);
  });

  it('never rejects, whatever the decoder throws', async () => {
    const quality = await measureClipQuality([{ t: 0, jpeg_b64: NOT_A_JPEG }], {
      loadDecoder: () =>
        Promise.resolve(() => {
          throw new TypeError('decoder bug');
        }),
    });
    expect(quality.quality_error).toBe('decode_failed');
  });

  it('keeps its default budget well inside a model read', () => {
    // PR #795 measured 10-40 s reads; the log line waits at most this long.
    expect(CLIP_QUALITY_BUDGET_MS).toBeLessThanOrEqual(2_000);
  });
});

describe('decodeClipFrame', () => {
  it('scales a large frame down to bound the work', async () => {
    const big = await sharp({
      create: { width: 2048, height: 1152, channels: 3, background: { r: 90, g: 90, b: 90 } },
    })
      .jpeg({ quality: 80 })
      .toBuffer();
    const img = await decodeClipFrame(big.toString('base64'));
    expect(Math.max(img.width, img.height)).toBe(QUALITY_MEASURE_EDGE);
    expect(img.data.length).toBe(img.width * img.height * 4);
  });

  it('keeps a Helper-sized frame at its own size', async () => {
    const img = await decodeClipFrame((await clipFrame(shelfScene())).jpeg_b64);
    expect([img.width, img.height]).toEqual([768, 432]);
  });

  it('refuses a frame that claims more pixels than any clip may carry', async () => {
    const bomb = await sharp({
      create: { width: 4096, height: 4096, channels: 3, background: { r: 0, g: 0, b: 0 } },
    })
      .jpeg({ quality: 10 })
      .toBuffer();
    await expect(decodeClipFrame(bomb.toString('base64'))).rejects.toThrow();
  });

  it('reads a greyscale JPEG as four channels', async () => {
    const grey = await sharp({
      create: { width: 64, height: 48, channels: 3, background: { r: 128, g: 128, b: 128 } },
    })
      .greyscale()
      .jpeg()
      .toBuffer();
    const img = await decodeClipFrame(grey.toString('base64'));
    expect(img.data.length).toBe(64 * 48 * 4);
    expect(img.data[0]).toBeGreaterThan(120);
  });
});
