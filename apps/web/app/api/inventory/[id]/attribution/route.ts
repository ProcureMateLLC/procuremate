import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { loadItemAttribution } from '@/lib/inventory/attribution-load';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

/**
 * Per-item accountability — who's taken this item out of stock (PM-266 Phase 4).
 * Backs the "Removed by" card on the item page (RemovedByBreakdown).
 */
export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Not found', 404);

    const supabase = await createClient();
    const data = await loadItemAttribution(supabase, session.organizationId, id);
    if (!data) return fail('Not found', 404);
    return ok(data);
  } catch (e) {
    return fromError(e);
  }
}
