/**
 * Upload size limits — ONE source of truth for both client and server.
 *
 * The load-bearing number here is not ours to choose. Vercel rejects any request
 * body larger than ~4.5 MB at the EDGE, with `FUNCTION_PAYLOAD_TOO_LARGE`, before
 * the route handler ever runs. Measured against production on 2026-07-27:
 *
 *     4300 KB -> 401  (reached the function; the auth check ran)
 *     4500 KB -> 413  FUNCTION_PAYLOAD_TOO_LARGE (killed at the edge)
 *
 * Because that rejection happens UPSTREAM of the function it produces no runtime
 * log and no `{ ok: false }` envelope, and on iOS Safari the mid-flight connection
 * reset makes `fetch()` reject outright — so the browser reports a size problem as
 * a network problem. That is how six routes each came to declare an 8 MB or 15 MB
 * cap the platform silently overrode, and why users saw "check your connection"
 * when they uploaded a phone photo.
 *
 * The two rules that follow from it:
 *
 *  1. Anything sent THROUGH a function (multipart or a base64 JSON body) must fit
 *     `REQUEST_BODY_MAX_BYTES`. No route may declare a cap above it —
 *     `__tests__/limits.test.ts` enforces that against the real route files.
 *  2. Anything larger goes DIRECT to Supabase Storage (`lib/uploads/direct.ts`),
 *     which never traverses the function and is bounded only by the bucket.
 */

/**
 * The platform's hard edge limit. Documented for the reasoning above and asserted
 * against in tests — never send a body this large; use `REQUEST_BODY_MAX_BYTES`.
 */
export const PLATFORM_BODY_LIMIT_BYTES = 4_718_592; // 4.5 MiB

/**
 * The largest body we will put through a Vercel function. Sits below
 * `PLATFORM_BODY_LIMIT_BYTES` with headroom for multipart boundaries, filenames
 * and headers, which all count toward the platform's measurement of the body.
 */
export const REQUEST_BODY_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB

/** Upload kinds, each mapped to the bucket that ultimately stores it. */
export type UploadResource = 'shelf-photo' | 'invoice' | 'chat-attachment';

/**
 * Per-resource ceilings for the direct-to-storage path. These are real limits we
 * can honor because the bytes bypass the function entirely:
 *  - `shelf-photo` → `org-uploads`, whose bucket `file_size_limit` is 8 MiB, so
 *    this must never exceed `ORG_UPLOADS_MAX_BYTES`.
 *  - `invoice` → `invoices` bucket (no bucket-level limit); 25 MB is a product
 *    choice covering multi-page scanned PDFs.
 *  - `chat-attachment` → `chat-attachments` bucket (no bucket-level limit).
 */
export const UPLOAD_MAX_BYTES: Record<UploadResource, number> = {
  'shelf-photo': 8 * 1024 * 1024,
  invoice: 25 * 1024 * 1024,
  'chat-attachment': 15 * 1024 * 1024,
};

/** True when a file must skip the function and go straight to Storage. */
export function needsDirectUpload(byteSize: number): boolean {
  return byteSize > REQUEST_BODY_MAX_BYTES;
}

/** True when a file is too large for this resource by any route. */
export function exceedsUploadLimit(byteSize: number, resource: UploadResource): boolean {
  return byteSize > UPLOAD_MAX_BYTES[resource];
}

/**
 * Budget for a JSON body carrying base64 payloads, leaving room for the envelope
 * around them (field names, quoting, sibling keys).
 */
export const BASE64_BODY_BUDGET_BYTES = Math.floor(REQUEST_BODY_MAX_BYTES * 0.9);

/**
 * Split `items` into consecutive groups whose measured sizes each stay within
 * `budget`. An item larger than the budget on its own gets a group to itself —
 * the caller decides whether to reject it; silently dropping it would repeat the
 * original sin here (a multi-photo scan that looked complete but wasn't).
 *
 * Used to chunk a multi-frame scan into several requests instead of one body the
 * edge would reject outright.
 */
export function chunkBySize<T>(items: T[], sizeOf: (item: T) => number, budget: number): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let total = 0;

  for (const item of items) {
    const size = sizeOf(item);
    if (current.length > 0 && total + size > budget) {
      chunks.push(current);
      current = [];
      total = 0;
    }
    current.push(item);
    total += size;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/** Render a byte count as whole MB for user-facing copy ("25 MB"). */
export function formatMaxBytes(byteSize: number): string {
  return `${Math.round(byteSize / (1024 * 1024))} MB`;
}

/**
 * The message a user sees when their file is over the limit. Deliberately states
 * the actual number — the failure this replaced said "check your connection",
 * which sent people to their wifi settings for a file-size problem.
 */
export function tooLargeMessage(resource: UploadResource): string {
  return `That file is too large (max ${formatMaxBytes(UPLOAD_MAX_BYTES[resource])}).`;
}
/**
 * Image types the shelf-scan routes accept (photo-parse, photo-scan, room-QR
 * photo-parse, the handheld's scan/analyze). `resolveUpload` does not gate MIME,
 * so this list is the real gate — keep it in one place.
 */
export const SCAN_IMAGE_MIME = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type ScanImageMime = (typeof SCAN_IMAGE_MIME)[number];

export function isScanImageMime(mime: string): mime is ScanImageMime {
  return (SCAN_IMAGE_MIME as readonly string[]).includes(mime);
}
