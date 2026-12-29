import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { getEnv } from '@/lib/env';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getPendingDetectionsForOrg } from '@/lib/inventory/reads';
import { EVIDENCE_URL_TTL_SECONDS, objectPathFromSignedUrl } from '@/lib/storage/signed-url';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { isUuid } from '@/lib/api/is-uuid';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

export async function GET(req: NextRequest, { params }: { params: Promise<{ itemId: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { itemId } = await params;
    const url = new URL(req.url);
    const index = Number(url.searchParams.get('index') ?? 0);
    const requestedCameraId = url.searchParams.get('camera');
    const cameraId = requestedCameraId && isUuid(requestedCameraId) ? requestedCameraId : undefined;

    const supabase = await createClient();
    const map = await getPendingDetectionsForOrg(supabase, session.organizationId, cameraId);
    const list = map[itemId] ?? [];

    // The stored snapshot_url was signed at capture time and can outlive its
    // token. Re-mint it fresh so the reviewer always sees the photo (PM-457) —
    // an expired link rendering blank is exactly what the review step must
    // never do. A detection whose object is gone is skipped (logged, never
    // rendered blank) rather than 404ing the whole list: the item's OTHER
    // detections must stay reachable or the queue can never be cleared.
    const bucket = getEnv().SUPABASE_STORAGE_BUCKET;
    let safeIndex = Math.max(0, Math.min(list.length - 1, index));
    while (list.length > 0) {
      const detection = list[safeIndex]!;
      const path = objectPathFromSignedUrl(detection.snapshotUrl, bucket);
      const { data: signed } = path
        ? await supabase.storage.from(bucket).createSignedUrl(path, EVIDENCE_URL_TTL_SECONDS)
        : { data: null };
      if (signed?.signedUrl) {
        return ok({
          detection: { ...detection, snapshotUrl: signed.signedUrl },
          total: list.length,
          index: safeIndex,
        });
      }
      logger.error('needs-review detection skipped: snapshot could not be re-signed', {
        subsystem: 'web:inventory',
        orgId: session.organizationId,
        cameraEventId: detection.cameraEventId,
      });
      list.splice(safeIndex, 1);
      safeIndex = Math.max(0, Math.min(list.length - 1, safeIndex));
    }
    return fail('No pending detections', 404, 'none');
  } catch (e) {
    return fromError(e);
  }
}
