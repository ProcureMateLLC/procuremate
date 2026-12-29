import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { getIdempotent, idempotencyKey, putIdempotent } from '@/lib/api/idempotency';
import { identifyShelfItems, type ShelfScanResult } from '@/lib/vision/shelf-scan';
import { ShelfParseEmptyError, ShelfParseIncompleteError } from '@/lib/vision/shelf-parse';
import { archiveScanImage } from '@/lib/storage/archive-scan';
import { resolveUpload } from '@/lib/uploads/server';
import { isScanImageMime, type ScanImageMime } from '@/lib/uploads/limits';

// Vision inference on an uploaded shelf photo can run long;
// make the function ceiling explicit rather than relying on the platform default.
export const maxDuration = 300;

/**
 * Reads one shelf photo with the shared metered Claude reader and decorates its
 * provisional rows with catalog suggestions. Count confirmation is separate.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;

    // Optional idempotency for the mobile offline-queue retry path: a replayed
    // X-Client-Request-Id returns the cached analysis instead of re-charging
    // inference. No-op without the header or Redis.
    const idemKey = idempotencyKey(req);
    if (idemKey) {
      const cached = await getIdempotent<ShelfScanResult>(session.organizationId, idemKey);
      if (cached) return ok(cached);
    }
    // Each scan is a paid vision call metered against the org's AI credit; a
    // replay answered from the cache above costs nothing, so it is not gated.
    const noCredit = await assertAiCredit(session.organizationId);
    if (noCredit) return noCredit;

    const resolved = await resolveUpload(req, {
      resource: 'shelf-photo',
      orgId: session.organizationId,
      userId: session.userId,
    });
    if (!resolved.ok) return resolved.response;

    const mimeType = resolved.upload.mime as ScanImageMime;
    if (!isScanImageMime(mimeType)) {
      return fail('Use PNG, JPEG, WEBP, or GIF', 415);
    }

    const bytes = resolved.upload.bytes;
    const base64 = bytes.toString('base64');
    const supabase = await createClient();

    // Archive the original in the SAME request that scans it — kicked off in
    // parallel with Claude and awaited below — so every uploaded picture is
    // stored even if identification errors. Non-fatal + logged; content-hash keyed
    // so it dedups with offline retries.
    const archived = archiveScanImage(supabase, {
      orgId: session.organizationId,
      userId: session.userId,
      bytes,
      mime: mimeType,
      source: 'image_upload',
    });

    try {
      const payload = await identifyShelfItems(supabase, {
        base64,
        caller: 'web:photo-scan',
        mime: mimeType,
        organizationId: session.organizationId,
        vertical: session.vertical,
      });
      if (idemKey) await putIdempotent(session.organizationId, idemKey, payload);
      return ok(payload);
    } finally {
      // Ensure the archive completes within this request (serverless freezes on
      // return); archiveScanImage never throws, so this can't mask a scan error.
      await archived;
    }
  } catch (err) {
    if (err instanceof ShelfParseIncompleteError)
      return fail(err.message, 502, 'vision_incomplete');
    if (err instanceof ShelfParseEmptyError)
      return fail('The photo could not be read. Retake it.', 502, 'vision_unavailable');
    return fromError(err);
  }
}
