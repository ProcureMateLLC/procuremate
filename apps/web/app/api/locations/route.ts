import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { listLocations } from '@/lib/locations/reads';
import { createLocation } from '@/lib/locations/writes';
import { locationCreateSchema } from '@/lib/validation/schemas';
import { audit } from '@/lib/audit/log';

export const dynamic = 'force-dynamic';

// Locations for the current facility — feeds the add-item / scan location
// pickers and any client-side filter UI (Location Spec v1 §3, §5.2, §7).
export async function GET(_req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const supabase = await createClient();
    const data = await listLocations(supabase, session.organizationId);
    return ok(data);
  } catch (e) {
    return fromError(e);
  }
}

// Create a new room (§5.4 management). Structure edits are admin-only (locked
// decision §5: staff view/count/scan only) and not rendered for staff.
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') return fail('Only an admin can add rooms.', 403);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = locationCreateSchema.parse(await req.json());
    const supabase = await createClient();
    const id = await createLocation(supabase, body.name, body.building_id);
    await audit(session, 'room_created', {
      target_type: 'room',
      target_id: id,
      metadata: { name: body.name },
    });
    return ok({ id, name: body.name }, { status: 201 });
  } catch (e) {
    return fromError(e);
  }
}
