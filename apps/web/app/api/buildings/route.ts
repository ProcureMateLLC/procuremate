// Buildings (the "Location" tier) — list + create (Location System v2 §3.6).
// Structure edits are admin-only: staff are blocked here and the controls aren't
// rendered for them.
import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { listBuildings } from '@/lib/locations/building-reads';
import { createBuildingCommand } from '@/lib/locations/building-command';
import { buildingCreateSchema } from '@/lib/validation/schemas';

export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const supabase = await createClient();
    return ok(await listBuildings(supabase, session.organizationId));
  } catch (e) {
    return fromError(e);
  }
}

/**
 * Create a building. The RPC and the audit row live in `createBuildingCommand`,
 * shared with Argus's add-building action, so both surfaces record the same
 * thing. Buildings are included in every plan since #740, so creating one never
 * touches billing.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') return fail('Only an admin can add locations.', 403);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const body = buildingCreateSchema.parse(await req.json());
    const supabase = await createClient();
    const id = await createBuildingCommand(supabase, session, body);
    return ok({ id, name: body.name }, { status: 201 });
  } catch (e) {
    return fromError(e);
  }
}
