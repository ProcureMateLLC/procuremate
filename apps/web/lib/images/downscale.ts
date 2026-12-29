/**
 * Client-side image downscale before upload. Phone photos are routinely 6–12 MB
 * (and base64 inflates that ~33% for the JSON scan endpoints), which is well past
 * what a Vercel function will accept — see `lib/uploads/limits.ts` for the measured
 * 4.5 MB edge limit and why exceeding it surfaces as a bogus "network error".
 *
 * Shrinking here is an OPTIMIZATION, not the safety net: `lib/uploads/client.ts`
 * guarantees correctness by routing anything still too large straight to Storage.
 * What this buys is keeping the common case on the fast single-request path, and
 * sending the vision models fewer pointless pixels.
 *
 * The first attempt caps the long edge at 2560px as an upload-size/detail tradeoff,
 * not a provider resolution limit. If it is still over budget the helper steps
 * down through progressively smaller dimensions and qualities. Small product
 * labels can lose detail during resizing; every scan remains subject to review.
 *
 * Best-effort and non-fatal throughout: anything the browser can't decode on a
 * canvas (e.g. some HEIC, or a huge image that fails createImageBitmap) falls
 * through to the original file, which the upload layer then sends via Storage.
 */

import { REQUEST_BODY_MAX_BYTES } from '@/lib/uploads/limits';

/** Initial client upload long-edge cap (see above). */
export const VISION_MAX_DIM = 2560;

/**
 * Successive (dimension scale, quality) attempts. The first preserves detail; the
 * rest trade it away only as far as needed to get under budget. Previously there
 * was a single attempt and an oversized result was returned as-is, which is how a
 * doomed 9 MB body reached the edge.
 */
const FALLBACK_STEPS: readonly { scale: number; quality: number }[] = [
  { scale: 1, quality: 0.82 },
  { scale: 0.8, quality: 0.75 },
  { scale: 0.625, quality: 0.7 },
  { scale: 0.5, quality: 0.65 },
];

/**
 * Pure fit-within-a-square math: scale (w, h) down so the longest edge is at most
 * `maxDim`, never scaling up. Returned dims are >= 1. Exported for unit testing —
 * the canvas path around it can't run in jsdom.
 */
export function scaledDimensions(
  width: number,
  height: number,
  maxDim: number = VISION_MAX_DIM,
): { width: number; height: number } {
  const longest = Math.max(width, height);
  const scale = longest > 0 ? Math.min(1, maxDim / longest) : 1;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

/**
 * Re-encode `file` as a JPEG small enough to ride the fast upload path.
 *
 * Returns the smallest JPEG it managed to produce, or the ORIGINAL file when it
 * couldn't decode the image or couldn't beat the original's size. Never throws
 * and never returns something larger than what it was given.
 */
export async function downscaleImageFile(
  file: File,
  maxDim: number = VISION_MAX_DIM,
  opts: { targetBytes?: number } = {},
): Promise<File> {
  const targetBytes = opts.targetBytes ?? REQUEST_BODY_MAX_BYTES;

  if (typeof document === 'undefined') return file;
  if (!file.type.startsWith('image/')) return file;

  let bitmap: ImageBitmap;
  try {
    // Bakes EXIF rotation into the pixels so scans never see sideways
    // shelves; the canvas re-encode below strips the EXIF tag entirely, so
    // without this the rotation info would just be lost, not honored.
    bitmap = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    return file; // undecodable (some HEIC, corrupt) — the upload layer handles it
  }

  try {
    let best: File | null = null;

    for (const step of FALLBACK_STEPS) {
      const encoded = await encodeAtScale(bitmap, file, maxDim * step.scale, step.quality);
      if (!encoded) continue;
      if (!best || encoded.size < best.size) best = encoded;
      // Good enough — stop trading away resolution we don't need to.
      if (encoded.size <= targetBytes) break;
    }

    // Only adopt the re-encode if it actually beat the original: a small photo
    // re-encoded can grow, and returning the larger one would be a regression.
    if (!best || best.size >= file.size) return file;
    return best;
  } finally {
    bitmap.close?.();
  }
}

/**
 * One canvas encode pass. Returns null when the browser can't give us a 2d
 * context or a blob, so the caller can move on to the next step.
 */
async function encodeAtScale(
  bitmap: ImageBitmap,
  source: File,
  maxDim: number,
  quality: number,
): Promise<File | null> {
  const { width: w, height: h } = scaledDimensions(bitmap.width, bitmap.height, maxDim);

  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  ctx.drawImage(bitmap, 0, 0, w, h);

  const blob = await new Promise<Blob | null>((resolve) =>
    canvas.toBlob(resolve, 'image/jpeg', quality),
  );
  if (!blob) return null;

  const name = source.name.replace(/\.[^./\\]+$/, '') + '.jpg';
  return new File([blob], name, { type: 'image/jpeg', lastModified: source.lastModified });
}
