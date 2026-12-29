// Buildings (the "Location" tier) — rename + delete (Location System v2 §3.6).
// Admin-only. Deleting a building with rooms is rejected by the RPC (move/remove
// the rooms first).
import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { renameBuilding } from '@/lib/locations/building-writes';
import { deleteBuildingCommand } from '@/lib/locations/building-command';
import { buildingUpdateSchema } from '@/lib/validation/schemas';
import { audit } from '@/lib/audit/log';

export const dynamic = 'force-dynamic';

export async function PATCH(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') return fail('Only an admin can edit locations.', 403);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;

    const body = buildingUpdateSchema.parse(await req.json());
    const supabase = await createClient();
    await renameBuilding(supabase, id, body.name, body.address);
    await audit(session, 'building_renamed', {
      target_type: 'building',
      target_id: id,
      metadata: { name: body.name },
    });
    return ok({ id });
  } catch (e) {
    return fromError(e);
  }
}

// The delete and its audit row live in `deleteBuildingCommand`, shared with
// Argus's remove-building action.
export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') return fail('Only an admin can delete locations.', 403);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;

    const supabase = await createClient();
    await deleteBuildingCommand(supabase, session, id);
    return ok({ id });
  } catch (e) {
    return fromError(e);
  }
}
