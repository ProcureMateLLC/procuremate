import type { NextRequest } from 'next/server';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { hasCapability } from '@/lib/auth/capabilities';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { undoInventoryChange } from '@/lib/inventory/writes';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * Undo one applied count change from the handheld (PM-451). The web route
 * cannot be reused: it lives outside `/api/mobile` and asserts same-origin,
 * which a bearer client fails. The RPC writes a compensating 'correction' row
 * and enforces once-only under a row lock plus a partial unique index, so a
 * replay raises `conflict:` — mapped to 409 here. No ledger claim.
 */
export async function POST(request: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.item_edit) {
      return fail('Editing items is not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const { id } = await params;
    if (!isUuid(id)) return fail('Change not found', 404, 'not_found');

    try {
      const sb = await createClient();
      if (!(await hasCapability(sb, session.userId, 'inventory.adjust'))) {
        return fail('You cannot undo changes', 403, 'forbidden');
      }
      const correctionId = await undoInventoryChange(sb, { changeId: id });
      return ok({ correction_change_id: correctionId });
    } catch (error) {
      return error instanceof Error ? fromRpcError(error) : fromError(error);
    }
  } catch (error) {
    return fromError(error);
  }
}
