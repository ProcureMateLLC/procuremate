import convert from 'heic-convert';

const HEIC_MIME = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
]);

/**
 * True when an upload looks like HEIC/HEIF — by MIME type, or by filename when
 * iOS hands us an empty/generic MIME (which it sometimes does for camera-roll
 * photos).
 */
export function isHeic(mimeType: string, filename: string): boolean {
  if (HEIC_MIME.has(mimeType.toLowerCase())) return true;
  return /\.(heic|heif)$/i.test(filename);
}

/**
 * Convert a HEIC/HEIF image buffer to JPEG so Claude vision (and browsers) can
 * read it. Uses heic-convert (pure JS + wasm) — safe on the serverless Node
 * runtime, no native binaries.
 */
export async function heicToJpeg(buffer: Buffer): Promise<Buffer> {
  const out = await convert({
    buffer,
    format: 'JPEG',
    quality: 0.9,
  });
  return Buffer.from(out);
}
