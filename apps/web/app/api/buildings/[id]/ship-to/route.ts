// A building's delivery address — what a retailer order ships to. Admin-only.
// Kept separate from the rename PATCH so an address can be saved on its own.
import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { buildingShipToSchema } from '@/lib/validation/schemas';
import { updateBuildingShipTo } from '@/lib/locations/building-writes';

export const dynamic = 'force-dynamic';

export async function PUT(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') return fail('Only an admin can edit a delivery address.', 403);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { id } = await params;

    const body = buildingShipToSchema.parse(await req.json());
    const supabase = await createClient();
    await updateBuildingShipTo(supabase, id, session.organizationId, body);
    return ok({ id });
  } catch (e) {
    return fromError(e);
  }
}
