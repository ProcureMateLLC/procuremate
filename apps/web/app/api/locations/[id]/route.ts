import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { locationUpdateSchema } from '@/lib/validation/schemas';
import { renameLocation, deleteLocation, moveLocationToBuilding } from '@/lib/locations/writes';
import { audit } from '@/lib/audit/log';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';

export const dynamic = 'force-dynamic';

// Rename a room or move it into another building (§5.4 management). Admin-only
// (locked decision §5); staff never see these controls.
export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') return fail('Only an admin can edit rooms.', 403);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;

    const body = locationUpdateSchema.parse(await req.json());
    const supabase = await createClient();
    if (body.name !== undefined) {
      await renameLocation(supabase, id, body.name);
      await audit(session, 'room_renamed', {
        target_type: 'room',
        target_id: id,
        metadata: { name: body.name },
      });
    }
    if (body.building_id !== undefined) {
      await moveLocationToBuilding(supabase, id, body.building_id);
      await audit(session, 'room_moved', {
        target_type: 'room',
        target_id: id,
        metadata: { to_building: body.building_id },
      });
      // The room's stock counts toward another building now, and no count is
      // written, so the minute sweep cannot see it.
      scheduleLowStockRefresh(session.organizationId);
    }
    return ok({ id });
  } catch (e) {
    return fromError(e);
  }
}

// Delete a room; its items fall back to the facility's Unassigned room. Admin-only.
export async function DELETE(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') return fail('Only an admin can delete rooms.', 403);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;

    const supabase = await createClient();
    const result = await deleteLocation(supabase, id);
    await audit(session, 'room_deleted', {
      target_type: 'room',
      target_id: id,
      metadata: { reassigned_items: result.reassigned, consolidated: result.merged },
    });
    return new Response(null, { status: 204 });
  } catch (e) {
    return fromError(e);
  }
}
