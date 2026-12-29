import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, isRpcUserError, ok } from '@/lib/api/respond';
import { removeVendorPrice } from '@/lib/pricing/manage';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id: itemId } = await params;
    const priceId = req.nextUrl.searchParams.get('priceId');
    if (!priceId) return fail('priceId required', 400);

    const supabase = await createClient();
    const { removed } = await removeVendorPrice(supabase, {
      organizationId: session.organizationId,
      inventoryItemId: itemId,
      priceId,
    });
    // PostgREST calls a delete that matched nothing a success, so this used to
    // answer `{ deleted }` for a stale, already-removed, or foreign-org id.
    // Only a real removal keeps that shape; a miss says so.
    if (!removed) return fail('Price not found', 404, 'not_found');
    return ok({ deleted: priceId });
  } catch (err) {
    // The seam refuses a quote a recommendation still points at with the house
    // `conflict:` prefix. That is a "no" the user can act on, not an incident —
    // 500 + Sentry would page us and tell them to retry something that can
    // never succeed. isRpcUserError owns the prefix table, so this cannot drift
    // from what fromRpcError does with it.
    if (err instanceof Error && isRpcUserError(err.message)) return fromRpcError(err);
    return fromError(err);
  }
}
