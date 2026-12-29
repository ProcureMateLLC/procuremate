// Room management writes — gated RPC wrappers (Location System v2 §1). These
// manage the ROOM tier (renamed from the old `locations` table in 0076). The
// public function names keep the "Location" label the existing room UI uses; the
// building tier gets its own wrappers in the management-page stage.
import type { SupabaseClient } from '@supabase/supabase-js';

type Sb = Pick<SupabaseClient, 'rpc'>;

function unwrap<T>(res: { data: T | null; error: { message: string } | null }): T {
  if (res.error) throw new Error(res.error.message);
  return res.data as T;
}

export async function createLocation(sb: Sb, name: string, buildingId?: string): Promise<string> {
  // p_location_id (the building) is optional: omitted, the room lands in the org's
  // default building (get-or-creating "Main building").
  return unwrap(
    await sb.rpc('create_room', {
      p_name: name,
      ...(buildingId ? { p_location_id: buildingId } : {}),
    }),
  );
}

export async function renameLocation(sb: Sb, id: string, name: string): Promise<void> {
  unwrap(await sb.rpc('rename_room', { p_id: id, p_name: name }));
}

export interface DeleteRoomResult {
  /** Items relocated to Unassigned (repointed or consolidated). */
  reassigned: number;
  /** Of those, how many were consolidated into an existing record (a Transfer). */
  merged: number;
  to_room: string;
}

export async function deleteLocation(sb: Sb, id: string): Promise<DeleteRoomResult> {
  return unwrap(await sb.rpc('delete_room', { p_id: id })) as DeleteRoomResult;
}

export async function setLocationCamera(sb: Sb, id: string, cameraId: string): Promise<void> {
  unwrap(await sb.rpc('set_room_camera', { p_id: id, p_camera_id: cameraId }));
}

/** Move a room into a different building (the "move" half of room disposition). */
export async function moveLocationToBuilding(
  sb: Sb,
  id: string,
  buildingId: string,
): Promise<void> {
  unwrap(await sb.rpc('move_room_to_building', { p_room: id, p_building: buildingId }));
}
