/**
 * Request body-size limits enforced in middleware before any route handler runs,
 * so an oversized payload is rejected (413) without being buffered/parsed.
 *
 * Two tiers:
 *   - DEFAULT (1 MB) — JSON/text routes. Generous for normal payloads (incl. bulk).
 *   - UPLOAD (10 MB) — file uploads and base64-in-JSON image posts.
 *
 * This is a Content-Length-based guard: it rejects honest clients that DECLARE
 * an oversized body before it's buffered. It is NOT the hard ceiling — a chunked
 * request with no Content-Length skips it, so the hosting platform's request
 * limit remains an additional backstop. Each high-risk handler must still enforce
 * its own post-parse byte ceiling. This guard provides defense in depth and a clean
 * 413 for honest clients and self-hosted/other deploys; it is not a complete bound.
 *
 * Pure + dependency-free so it's unit-testable in isolation from middleware.
 */

export const BODY_LIMIT_DEFAULT = 1_000_000; // 1 MB
export const BODY_LIMIT_UPLOAD = 10_000_000; // 10 MB

/** Methods that carry a request body and are worth size-checking. */
const BODIED_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Content types that imply a binary/file upload. */
const UPLOAD_CONTENT_TYPES = ['multipart/form-data', 'application/octet-stream', 'image/'];

/**
 * Routes that legitimately receive large bodies as JSON (base64 images) or big
 * batches, where multipart detection alone wouldn't catch them. Prefix match.
 */
const UPLOAD_PATH_PREFIXES = [
  '/api/agent/recognize',
  '/api/agent/results',
  '/api/inventory/bulk',
  '/api/inventory/import',
  '/api/inventory/photo-',
  '/api/invoices/extract',
  '/api/chat/attachments',
];

/**
 * True for a route listed above. Middleware logs it beside every 413, because
 * a route missing from this list is how every reach clip was refused for weeks
 * without one log line (#923).
 */
export function isUploadPath(pathname: string): boolean {
  return UPLOAD_PATH_PREFIXES.some((p) => pathname.startsWith(p));
}

/** The byte limit that applies to a request, by path + content type. */
export function bodyLimitForRequest(pathname: string, contentType: string | null): number {
  const ct = (contentType ?? '').toLowerCase();
  if (UPLOAD_CONTENT_TYPES.some((t) => ct.startsWith(t))) return BODY_LIMIT_UPLOAD;
  if (isUploadPath(pathname)) return BODY_LIMIT_UPLOAD;
  return BODY_LIMIT_DEFAULT;
}

/**
 * Decide whether a request exceeds its body limit, from headers alone (no body
 * read). Returns false when there's no body, no/invalid Content-Length
 * (chunked) — those are still bounded by the handler + platform.
 */
export function exceedsBodyLimit(
  req: {
    method: string;
    pathname: string;
    contentType: string | null;
    contentLength: string | null;
  },
  overrideLimit?: number,
): boolean {
  if (!BODIED_METHODS.has(req.method.toUpperCase())) return false;
  if (req.contentLength == null) return false;
  const size = Number(req.contentLength);
  if (!Number.isFinite(size) || size < 0) return false;
  return size > (overrideLimit ?? bodyLimitForRequest(req.pathname, req.contentType));
}
