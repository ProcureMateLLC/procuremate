import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import { cameraDisplayName } from './display-name';

interface Sb {
  from: SupabaseClient['from'];
}

// The room and its sibling cameras: cameraDisplayName numbers a camera only when
// its room holds more than one.
const CAMERA_NAME_SELECT =
  'id, rooms!cameras_room_same_organization_fkey(name,cameras!cameras_room_same_organization_fkey(id,created_at))';

/**
 * The camera behind each reading that made an automatic change (PM-497), named
 * after its room, keyed by reading id. A failed read leaves the map empty, so the
 * label falls back to "a camera" rather than hiding the change.
 */
export async function loadAutomaticCameraNames(
  sb: Sb,
  organizationId: string,
  resultIds: readonly string[],
): Promise<Map<string, string>> {
  const ids = [...new Set(resultIds)];
  if (ids.length === 0) return new Map();

  const { data: results, error } = await sb
    .from('inference_results')
    .select('id, camera_id')
    .eq('organization_id', organizationId)
    .in('id', ids);
  if (error) {
    logger.warn('automatic change camera read failed', { code: error.code });
    return new Map();
  }
  const cameraByResult = new Map(
    ((results ?? []) as { id: string; camera_id: string | null }[]).flatMap((r) =>
      r.camera_id ? [[r.id, r.camera_id] as const] : [],
    ),
  );
  const cameraIds = [...new Set(cameraByResult.values())];
  if (cameraIds.length === 0) return new Map();

  const { data: cameras, error: cameraError } = await sb
    .from('cameras')
    .select(CAMERA_NAME_SELECT)
    .eq('organization_id', organizationId)
    .in('id', cameraIds);
  if (cameraError) {
    logger.warn('automatic change camera read failed', { code: cameraError.code });
    return new Map();
  }
  // PostgREST answers a to-one embed with an object; the untyped client calls it a list.
  const names = new Map(
    (
      (cameras ?? []) as unknown as { id: string; rooms: Parameters<typeof cameraDisplayName>[0] }[]
    ).map((camera) => [camera.id, cameraDisplayName(camera.rooms, camera.id)] as const),
  );
  return new Map(
    [...cameraByResult].flatMap(([resultId, cameraId]) => {
      const name = names.get(cameraId);
      return name ? [[resultId, name] as const] : [];
    }),
  );
}
