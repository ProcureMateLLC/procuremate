import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { deleteBuilding, renameBuilding } from '@/lib/locations/building-writes';
import { deleteLocation, moveLocationToBuilding, renameLocation } from '@/lib/locations/writes';

const name = z.string().trim().min(1).max(120);
const id = z.string().uuid();
export const manageLocationSchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('create_building'),
      name,
      address: z.string().trim().max(500).optional(),
    })
    .strict(),
  z.object({ action: z.literal('create_room'), name, buildingId: id }).strict(),
  z
    .object({
      action: z.literal('rename_building'),
      id,
      name,
      address: z.string().trim().max(500).optional(),
    })
    .strict(),
  z.object({ action: z.literal('rename_room'), id, name }).strict(),
  z.object({ action: z.literal('move_room'), id, buildingId: id }).strict(),
  z.object({ action: z.literal('delete_room'), id }).strict(),
  z.object({ action: z.literal('delete_building'), id }).strict(),
]);
export type ManageLocationInput = z.infer<typeof manageLocationSchema>;

export async function manageMobileLocation(
  client: SupabaseClient<Database>,
  body: ManageLocationInput,
  requestId: string | null,
) {
  if (body.action === 'create_room' || body.action === 'create_building') {
    if (!requestId) throw new Error('invalid: a request id is required');
    const { data, error } = await client.rpc('create_mobile_location', {
      p_command: body.action === 'create_room' ? 'room_create' : 'building_create',
      p_name: body.name,
      p_request_id: requestId,
      ...(body.action === 'create_room'
        ? { p_building_id: body.buildingId }
        : { p_address: body.address }),
    });
    if (error) throw new Error(error.message);
    return z.object({ id }).parse(data);
  }
  switch (body.action) {
    case 'rename_building':
      await renameBuilding(client, body.id, body.name, body.address);
      break;
    case 'rename_room':
      await renameLocation(client, body.id, body.name);
      break;
    case 'move_room':
      await moveLocationToBuilding(client, body.id, body.buildingId);
      break;
    case 'delete_room':
      await deleteLocation(client, body.id);
      break;
    case 'delete_building':
      await deleteBuilding(client, body.id);
      break;
  }
  return { id: body.id };
}
