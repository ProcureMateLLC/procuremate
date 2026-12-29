import type { MobileScanAnalysis } from '@procuremate/shared-types';
import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { getIdempotent, idempotencyKey, putIdempotent } from '@/lib/api/idempotency';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { logger } from '@/lib/logger';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { archiveScanImage } from '@/lib/storage/archive-scan';
import { createClient } from '@/lib/supabase/server';
import { resolveUpload } from '@/lib/uploads/server';
import { isScanImageMime, type ScanImageMime } from '@/lib/uploads/limits';
import { normalizeScanResult } from '@/lib/vision/scan-result';
import { ShelfParseEmptyError, ShelfParseIncompleteError } from '@/lib/vision/shelf-parse';
import { identifyShelfItems } from '@/lib/vision/shelf-scan';

// Vision inference on an uploaded shelf photo can run long; make the ceiling explicit.
export const maxDuration = 300;
export const dynamic = 'force-dynamic';

const scanRoomIdSchema = z.string().uuid();

/**
 * Analyzes one shelf photo the native Scan tab already uploaded and returns the
 * shared `MobileScanAnalysis` shape.
 *
 * This is a READ of the picture, never a write: no count, review row, or
 * authoritative quantity is touched here. `quantity: null` survives normalization
 * so the review UI has to ask a human rather than guessing a number.
 *
 * Uses the same metered reader and room-scoped catalog matching as web scans.
 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    // The offline capture queue replays a capture under its stable idempotency key;
    // return the cached reading rather than paying for inference twice.
    const requestId = idempotencyKey(request);
    const replayKey = requestId === null ? null : `mobile-scan:${requestId}`;
    if (replayKey !== null) {
      const replay = await getIdempotent<MobileScanAnalysis>(session.organizationId, replayKey);
      if (replay !== null) return ok(replay);
    }

    // A cached reading costs nothing; gate every fresh paid read below.
    const noCredit = await assertAiCredit(session.organizationId);
    if (noCredit) return noCredit;

    // The room rides in the query string, not the body: `resolveUpload` consumes
    // `request.json()` and re-reading a consumed body would break every other
    // caller of that shared seam. Naming the room lets the catalog match resolve
    // to the row that actually sits on the photographed shelf, so a confirmed
    // count cannot land on the same product in a different room.
    const roomParam = new URL(request.url).searchParams.get('room_id');
    const roomId = roomParam === null ? undefined : scanRoomIdSchema.parse(roomParam);

    const resolved = await resolveUpload(request, {
      resource: 'shelf-photo',
      orgId: session.organizationId,
    });
    if (!resolved.ok) return resolved.response;

    const mime = resolved.upload.mime as ScanImageMime;
    if (!isScanImageMime(mime)) {
      return fail('Use PNG, JPEG, WEBP, or GIF', 415, 'unsupported_media_type');
    }

    const bytes = resolved.upload.bytes;
    const base64 = bytes.toString('base64');
    const supabase = await createClient();

    // Archive in the same request that reads it, matching the web upload path;
    // content-hash keyed so a queue replay dedups instead of storing twice.
    const archived = archiveScanImage(supabase, {
      orgId: session.organizationId,
      userId: session.userId,
      bytes,
      mime,
      source: 'phone_upload',
    });

    try {
      const analysis = normalizeScanResult(
        await identifyShelfItems(supabase, {
          base64,
          mime,
          roomId,
          caller: 'mobile:scan-analyze',
          organizationId: session.organizationId,
          vertical: session.vertical,
        }),
      );
      if (replayKey !== null) {
        try {
          await putIdempotent(session.organizationId, replayKey, analysis);
        } catch (error) {
          logger.warn('mobile scan replay cache unavailable', { error });
        }
      }
      return ok(analysis);
    } finally {
      // Serverless freezes on return; make sure the archive lands first.
      // archiveScanImage never throws, so this cannot mask an analysis error.
      await archived;
    }
  } catch (error) {
    if (error instanceof ShelfParseIncompleteError) {
      return fail(error.message, 502, 'vision_incomplete');
    }
    if (error instanceof ShelfParseEmptyError) {
      return fail('The photo could not be read. Retake it.', 502, 'vision_unavailable');
    }
    return fromError(error);
  }
}
