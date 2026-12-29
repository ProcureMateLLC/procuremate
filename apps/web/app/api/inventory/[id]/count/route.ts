import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertSameOrigin } from '@/lib/api/csrf';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { isUuid } from '@/lib/api/is-uuid';
import { ScanCommitError } from '@/lib/inventory/scan-commit-command';
import { ItemCountError, countItem, itemCountBodySchema } from '@/lib/inventory/item-count';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory
const MAX_COUNT_BODY_BYTES = 8 * 1024;

/**
 * Count one item (`lib/inventory/item-count.ts`): Count now on a "Count may be
 * off" flag that no waiting camera reading backs. The count goes through
 * `commit_scan_count`, the same seam as a shelf scan. An inventory write, so a
 * locked workspace cannot use it. The cookie-bound RLS client carries the read
 * and the RPC, which checks `auth.uid()` and its capability itself. Safe to retry:
 * the request id makes a replay answer `replayed: true` and write nothing.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404, 'not_found');

    const body = itemCountBodySchema.parse(await readBoundedJson(req, MAX_COUNT_BODY_BYTES));
    const supabase = await createClient();
    const result = await countItem(supabase, {
      organizationId: session.organizationId,
      itemId: id,
      countedQuantity: body.counted_quantity,
      requestId: body.request_id,
    });
    return ok({ quantity_on_hand: result.quantityOnHand, replayed: result.replayed });
  } catch (e) {
    if (e instanceof ItemCountError) return fail(e.message, e.status, e.code);
    if (e instanceof ScanCommitError) return fromRpcError(e);
    return fromError(e);
  }
}
