import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { undoInventoryChange } from '@/lib/inventory/writes';

export const dynamic = 'force-dynamic'; // hard-limit #9: never cache inventory

/**
 * Undo one applied count change (PM-451). The RPC writes a compensating
 * 'correction' row rather than editing history, and enforces once-only, org
 * scope, and the honesty refusals (no undoing corrections or transfer legs,
 * no driving a count negative) — this route only authenticates and maps the
 * RPC's semantic errors onto the envelope.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const { id } = await params;
    if (!isUuid(id)) return fail('Change not found', 404);

    try {
      const supabase = await createClient();
      const correctionId = await undoInventoryChange(supabase, { changeId: id });
      return ok({ correction_change_id: correctionId });
    } catch (err) {
      return err instanceof Error ? fromRpcError(err) : fromError(err);
    }
  } catch (error) {
    return fromError(error);
  }
}
