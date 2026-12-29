/**
 * Removing ONE camera: the single seam behind `DELETE /api/cameras/[id]` and
 * Argus's `remove-camera` action — the guarded RPC, the audit row, and the
 * storage sweep in one place, so the Manage menu's "Remove camera" and the chat
 * card remove the same camera. Cameras with history are retained and hidden;
 * only unused cameras are deleted. Neither path changes inventory counts.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SessionContext } from '@/lib/auth/session';
import { z } from 'zod';
import { audit } from '@/lib/audit/log';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';

export interface CameraDeletionResult {
  disposition: 'removed' | 'deleted';
  /** Stored frames actually removed from the bucket, only for an unused camera. */
  imagesRemoved: number;
  /**
   * True when the row is gone but some of its frames are still in the bucket —
   * the listing failed, a removal failed, or there were more objects than one
   * sweep will page through. These are images of a care facility with no row
   * left to find them by, so a caller that quotes the number it deleted has to
   * be able to say that number is not all of them.
   */
  imagesLeftBehind: boolean;
}

/** One `list` call's worth of objects. */
const IMAGE_PAGE_SIZE = 1000;
/**
 * How many pages one removal will walk. A camera with more stored frames than
 * this keeps the remainder — reported, never silently — rather than holding an
 * HTTP request open indefinitely.
 */
const MAX_IMAGE_PAGES = 20;
const removalResultSchema = z.object({ disposition: z.enum(['removed', 'deleted']) });

/**
 * A controlled refusal from `remove_camera_safely`, carrying the database's own
 * prefixed sentence ("conflict: this camera is in the middle of a detection …").
 * Typed so the route maps it to a 4xx through `fromRpcError` while an
 * unexpected fault still becomes a 500, and so Argus can relay the sentence.
 */
export class CameraDeleteError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CameraDeleteError';
  }
}

export async function deleteCamera(
  sb: SupabaseClient<Database>,
  session: SessionContext,
  cameraId: string,
): Promise<CameraDeletionResult> {
  const { data, error } = await sb.rpc('remove_camera_safely', { p_camera_id: cameraId });
  if (error) {
    const sentence = error.message?.trim();
    throw new CameraDeleteError(
      sentence === undefined || sentence === '' ? 'camera could not be removed' : sentence,
    );
  }
  const { disposition } = removalResultSchema.parse(data);
  await audit(session, disposition === 'removed' ? 'camera_removed' : 'camera_deleted', {
    target_type: 'camera',
    target_id: cameraId,
  });
  if (disposition === 'removed') {
    return { disposition, imagesRemoved: 0, imagesLeftBehind: false };
  }
  return { disposition, ...(await removeCameraImages(session.organizationId, cameraId)) };
}

/**
 * Drop this camera's snapshot/thumbnail objects. The DB cascade removes the rows
 * that point at them but not the bytes, so without this every deleted camera
 * leaves its frames in the bucket forever — images of a care facility, with no
 * row left to find them by. Best-effort and service-role: the authoritative
 * delete already succeeded, so a storage hiccup must not fail the request or
 * strand the user; it is reported back instead.
 *
 * The listing is PAGED. A single `list` returns at most `IMAGE_PAGE_SIZE`
 * objects, and a busy webcam accumulates thousands, so a one-shot sweep deleted
 * the first page and reported a clean, complete removal — a number the removal
 * receipt now quotes to the user. Every page is collected before anything is
 * removed (deleting as we go would shift the objects under the offset and skip
 * a page), and whatever the ceiling leaves behind is reported as left behind.
 */
async function removeCameraImages(
  organizationId: string,
  cameraId: string,
): Promise<Pick<CameraDeletionResult, 'imagesRemoved' | 'imagesLeftBehind'>> {
  const bucket = process.env.SUPABASE_STORAGE_BUCKET ?? 'snapshots';
  const prefix = `org/${organizationId}/${cameraId}`;
  let removed = 0;
  try {
    const storage = createServiceRoleClient().storage.from(bucket);
    const paths: string[] = [];
    let listedEverything = false;
    for (let page = 0; page < MAX_IMAGE_PAGES; page += 1) {
      const { data, error: listError } = await storage.list(prefix, {
        limit: IMAGE_PAGE_SIZE,
        offset: page * IMAGE_PAGE_SIZE,
      });
      if (listError) throw new Error(listError.message);
      const objects = data ?? [];
      for (const object of objects) paths.push(`${prefix}/${object.name}`);
      // A short page is the end of the prefix — the only reliable end marker the
      // storage listing gives us.
      if (objects.length < IMAGE_PAGE_SIZE) {
        listedEverything = true;
        break;
      }
    }
    for (let start = 0; start < paths.length; start += IMAGE_PAGE_SIZE) {
      const batch = paths.slice(start, start + IMAGE_PAGE_SIZE);
      const { error: removeError } = await storage.remove(batch);
      if (removeError) throw new Error(removeError.message);
      removed += batch.length;
    }
    if (!listedEverything) {
      logger.warn('camera image cleanup stopped at its page ceiling', {
        cameraId,
        imagesRemoved: removed,
      });
    }
    return { imagesRemoved: removed, imagesLeftBehind: !listedEverything };
  } catch (err) {
    logger.warn('camera image cleanup failed', {
      cameraId,
      message: err instanceof Error ? err.message : String(err),
    });
    // Whatever earlier batches removed is still gone; the caller has to be able
    // to say both how many went and that the rest stayed.
    return { imagesRemoved: removed, imagesLeftBehind: true };
  }
}
