/**
 * How long a freshly minted review-evidence URL stays valid. Long enough to
 * review a page at leisure; shared by every surface that signs evidence images
 * so the queue and the per-item modal can never drift apart.
 */
export const EVIDENCE_URL_TTL_SECONDS = 60 * 60;

/**
 * Recover the durable object path from a stored Supabase signed URL.
 *
 * `camera_events.snapshot_url` persists the signed URL minted at capture time
 * (there is no separate path column), so re-minting after the token expires
 * means parsing the path back out of it. Signed URLs have the shape
 * `<base>/storage/v1/object/sign/<bucket>/<path>?token=…`.
 *
 * Returns null for anything that does not parse as a signed URL for the given
 * bucket — callers treat that as "no usable evidence", never as a path.
 */
export function objectPathFromSignedUrl(url: string, bucket: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const marker = `/storage/v1/object/sign/${bucket}/`;
  const index = parsed.pathname.indexOf(marker);
  if (index === -1) return null;
  const encodedPath = parsed.pathname.slice(index + marker.length);
  if (!encodedPath) return null;
  try {
    return decodeURIComponent(encodedPath);
  } catch {
    return null;
  }
}
