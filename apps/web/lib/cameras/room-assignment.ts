import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { isBrowserCameraConnectionType } from '@/lib/cameras/connection-type';
import { setLocationCamera } from '@/lib/locations/writes';

/** Move only the room assignment; monitoring, watched area and consent stay unchanged. */
export async function assignCameraToRoom(
  sb: Pick<SupabaseClient<Database>, 'from' | 'rpc'>,
  organizationId: string,
  cameraId: string,
  roomId: string,
): Promise<{ kind: 'assigned' } | { kind: 'retired' }> {
  const { data: camera, error } = await sb
    .from('cameras')
    .select('connection_type')
    .eq('organization_id', organizationId)
    .eq('id', cameraId)
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (camera && isBrowserCameraConnectionType(camera.connection_type)) return { kind: 'retired' };

  await setLocationCamera(sb, roomId, cameraId);
  return { kind: 'assigned' };
}
