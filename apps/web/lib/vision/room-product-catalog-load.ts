import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { roomProductCatalogSchema } from './room-product-catalog';

/** Called only after agent ownership and capture-room validation. */
export async function loadRoomProductCatalog(
  sb: SupabaseClient<Database>,
  organizationId: string,
  roomId: string,
) {
  const { data, error } = await sb.rpc('camera_room_product_catalog', {
    p_organization_id: organizationId,
    p_room_id: roomId,
  });
  if (error) throw error;
  const catalog = roomProductCatalogSchema.parse(data);
  if (catalog.room_id !== roomId) throw new Error('catalog does not describe the capture room');
  return catalog;
}
