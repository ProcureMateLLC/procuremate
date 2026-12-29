import sharp from 'sharp';

/**
 * Synthetic camera frames for the clip-quality tests: no footage, no fonts.
 * Everything is drawn from a seeded generator, so a scene is the same bytes on
 * every machine. The shelf stands in for a Helper frame: 768 x 432 (the
 * Helper's `max_edge`), boxes on two shelf boards, each box with a light label
 * of glyph-sized dark strokes 2-4 px wide, then the Helper's own green outline
 * of the watched area, then JPEG at quality 80 (the Helper's default).
 */

export const FRAME_WIDTH = 768;
export const FRAME_HEIGHT = 432;

/** The Helper's `_OUTLINE` (agent/procuremate_agent/inference/clip.py), as RGB. */
const OUTLINE_RGB = [0, 255, 0] as const;

/** mulberry32: small, seeded, and the same on every platform. */
function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface RgbFrame {
  data: Buffer;
  width: number;
  height: number;
}

function fill(
  frame: RgbFrame,
  x0: number,
  y0: number,
  w: number,
  h: number,
  rgb: readonly number[],
): void {
  for (let y = Math.max(0, y0); y < Math.min(frame.height, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(frame.width, x0 + w); x++) {
      const i = (y * frame.width + x) * 3;
      frame.data[i] = rgb[0]!;
      frame.data[i + 1] = rgb[1]!;
      frame.data[i + 2] = rgb[2]!;
    }
  }
}

/** A storage shelf at normal exposure, before blur, outline or encoding. */
export function shelfScene(seed = 7): RgbFrame {
  const random = seeded(seed);
  const frame: RgbFrame = {
    data: Buffer.alloc(FRAME_WIDTH * FRAME_HEIGHT * 3),
    width: FRAME_WIDTH,
    height: FRAME_HEIGHT,
  };
  // Back wall: a soft vertical gradient.
  for (let y = 0; y < FRAME_HEIGHT; y++) {
    const v = Math.round(150 - (y / FRAME_HEIGHT) * 40);
    fill(frame, 0, y, FRAME_WIDTH, 1, [v + 8, v, v - 10]);
  }
  for (const board of [196, 410]) {
    fill(frame, 0, board, FRAME_WIDTH, 14, [92, 72, 54]);
    let x = 10 + Math.floor(random() * 20);
    while (x < FRAME_WIDTH - 60) {
      const w = 60 + Math.floor(random() * 50);
      const h = 100 + Math.floor(random() * 70);
      const top = board - h;
      fill(frame, x, top, w, h, [
        60 + Math.floor(random() * 150),
        60 + Math.floor(random() * 150),
        60 + Math.floor(random() * 150),
      ]);
      // The label, and rows of glyph strokes on it.
      const labelTop = top + Math.floor(h * 0.3);
      const labelHeight = Math.floor(h * 0.4);
      fill(frame, x + 6, labelTop, w - 12, labelHeight, [232, 228, 220]);
      for (let row = labelTop + 4; row + 9 < labelTop + labelHeight; row += 13) {
        let gx = x + 10;
        while (gx < x + w - 14) {
          const stroke = 2 + Math.floor(random() * 3);
          fill(frame, gx, row, stroke, 7 + Math.floor(random() * 3), [24, 24, 30]);
          gx += stroke + 2 + Math.floor(random() * 3);
        }
      }
      x += w + 8 + Math.floor(random() * 16);
    }
  }
  return frame;
}

export function solid(rgb: readonly [number, number, number]): RgbFrame {
  const frame: RgbFrame = {
    data: Buffer.alloc(FRAME_WIDTH * FRAME_HEIGHT * 3),
    width: FRAME_WIDTH,
    height: FRAME_HEIGHT,
  };
  fill(frame, 0, 0, FRAME_WIDTH, FRAME_HEIGHT, rgb);
  return frame;
}

/** Every pixel independent and uniform: all detail and no picture. */
export function noise(seed = 11): RgbFrame {
  const random = seeded(seed);
  const data = Buffer.alloc(FRAME_WIDTH * FRAME_HEIGHT * 3);
  for (let i = 0; i < data.length; i++) data[i] = Math.floor(random() * 256);
  return { data, width: FRAME_WIDTH, height: FRAME_HEIGHT };
}

/** A focus or lens blur: sharp's gaussian with this sigma, in frame pixels. */
export async function blurred(frame: RgbFrame, sigma: number): Promise<RgbFrame> {
  if (sigma <= 0) return frame;
  const data = await sharp(frame.data, {
    raw: { width: frame.width, height: frame.height, channels: 3 },
  })
    .blur(sigma)
    .raw()
    .toBuffer();
  return { data, width: frame.width, height: frame.height };
}

/**
 * Camera shake: a horizontal smear `length` px long. Edges along the smear
 * stay crisp, as they do in a real one.
 */
export async function shaken(frame: RgbFrame, length: number): Promise<RgbFrame> {
  const data = await sharp(frame.data, {
    raw: { width: frame.width, height: frame.height, channels: 3 },
  })
    .convolve({
      width: length,
      height: 3,
      kernel: [
        ...Array<number>(length).fill(0),
        ...Array<number>(length).fill(1),
        ...Array<number>(length).fill(0),
      ],
    })
    .raw()
    .toBuffer();
  return { data, width: frame.width, height: frame.height };
}

function map(frame: RgbFrame, value: (v: number, i: number) => number): RgbFrame {
  const data = Buffer.alloc(frame.data.length);
  for (let i = 0; i < data.length; i++) {
    data[i] = Math.max(0, Math.min(255, Math.round(value(frame.data[i]!, i))));
  }
  return { data, width: frame.width, height: frame.height };
}

/** Less light: every pixel value scaled by `gain` (1/8 = three stops under). */
export function exposed(frame: RgbFrame, gain: number): RgbFrame {
  return map(frame, (v) => v * gain);
}

/** Fog, glare or a smeared lens: `white` (0-1) of every pixel replaced by white. */
export function fogged(frame: RgbFrame, white: number): RgbFrame {
  return map(frame, (v) => v * (1 - white) + 255 * white);
}

/** Sensor noise: seeded gaussian noise of standard deviation `sigma` grey levels. */
export function sensorNoise(frame: RgbFrame, sigma: number, seed = 5): RgbFrame {
  const random = seeded(seed);
  return map(frame, (v) => {
    const u = Math.max(random(), 1e-9);
    return v + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * random());
  });
}

/**
 * The Helper's outline of the watched area: drawn on the captured frame, so it
 * stays crisp and fully bright however blurred or dark the picture is. Central
 * half of the frame, 2 px, as `_prepare` draws it on a 768 px crop.
 */
export function outlined(frame: RgbFrame): RgbFrame {
  const out: RgbFrame = { data: Buffer.from(frame.data), width: frame.width, height: frame.height };
  const x0 = frame.width / 4;
  const y0 = frame.height / 4;
  const w = frame.width / 2;
  const h = frame.height / 2;
  const t = 2;
  fill(out, x0, y0, w, t, OUTLINE_RGB);
  fill(out, x0, y0 + h - t, w, t, OUTLINE_RGB);
  fill(out, x0, y0, t, h, OUTLINE_RGB);
  fill(out, x0 + w - t, y0, t, h, OUTLINE_RGB);
  return out;
}

/** The wire form the Helper sends: base64 JPEG at quality 80. */
export async function jpegB64(frame: RgbFrame, quality = 80): Promise<string> {
  const bytes = await sharp(frame.data, {
    raw: { width: frame.width, height: frame.height, channels: 3 },
  })
    .jpeg({ quality })
    .toBuffer();
  return bytes.toString('base64');
}

/** A clip frame as the recognize route receives it. */
export async function clipFrame(frame: RgbFrame, t = 0): Promise<{ t: number; jpeg_b64: string }> {
  return { t, jpeg_b64: await jpegB64(outlined(frame)) };
}
