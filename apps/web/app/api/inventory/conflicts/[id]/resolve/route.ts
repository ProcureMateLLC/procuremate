import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { conflictResolveSchema } from '@/lib/validation/schemas';
import { getOpenConflictForItem } from '@/lib/inventory/reads';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);

    const body = conflictResolveSchema.parse(await req.json());
    const supabase = await createClient();
    const conflict = await getOpenConflictForItem(supabase, session.organizationId, id);
    if (!conflict) {
      return fail('No open conflict for this item', 404, 'no_open_conflict');
    }
    const { error } = await supabase.rpc('resolve_conflict', {
      p_conflict: conflict.id,
      p_resolution: body,
    });
    if (error) return fromRpcError(error);
    return ok({ resolved: true });
  } catch (e) {
    return fromError(e);
  }
}
