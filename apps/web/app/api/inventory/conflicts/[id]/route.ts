import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { getOpenConflictForItem } from '@/lib/inventory/reads';

export const dynamic = 'force-dynamic';

export async function GET(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);

    const supabase = await createClient();
    const conflict = await getOpenConflictForItem(supabase, session.organizationId, id);
    if (!conflict) {
      return fail('No open conflict for this item', 404, 'no_open_conflict');
    }
    return ok(conflict);
  } catch (e) {
    return fromError(e);
  }
}
