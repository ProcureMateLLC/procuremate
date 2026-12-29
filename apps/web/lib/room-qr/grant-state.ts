import { createServiceRoleClient } from '@/lib/supabase/service';
import { roomQrTokenHash, type GuestGrant } from './grant';

/** A signed cookie is usable only while the room's current QR code is active. */
export async function isGuestGrantActive(grant: GuestGrant): Promise<boolean> {
  const { data: room, error } = await createServiceRoleClient()
    .from('rooms')
    .select('qr_token')
    .eq('id', grant.roomId)
    .eq('organization_id', grant.orgId)
    .eq('qr_enabled', true)
    .maybeSingle();
  return !error && !!room?.qr_token && roomQrTokenHash(room.qr_token) === grant.tokenHash;
}
