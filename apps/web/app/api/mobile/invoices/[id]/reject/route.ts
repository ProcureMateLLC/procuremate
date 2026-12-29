import type { NextRequest } from 'next/server';
import { isUuid } from '@/lib/api/is-uuid';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { MOBILE_SERVER_CAPABILITIES } from '@/lib/mobile/bootstrap';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';

/**
 * Reject a recorded invoice from the handheld — the other half of the decision
 * the approve route makes, so it answers to the same capability and role gate.
 *
 * Nothing is stocked, so there is no ledger key: the update IS the state
 * machine.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> },
): Promise<Response> {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    if (!MOBILE_SERVER_CAPABILITIES.invoice_approval) {
      return fail('Deciding an invoice is not enabled', 403, 'capability_disabled');
    }

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    if (session.role === 'staff') return fail('You cannot reject invoices', 403, 'forbidden');

    const { id } = await params;
    if (!isUuid(id)) return fail('Invoice not found', 404, 'not_found');

    const sb = await createClient();
    // A conditional transition: only a pending invoice can be closed, so a
    // replay finds nothing to update and reads as "already decided".
    const { data, error } = await sb
      .from('invoices')
      .update({ review_status: 'rejected' })
      .eq('organization_id', session.organizationId)
      .eq('id', id)
      .eq('review_status', 'pending')
      .select('id');
    if (error) return fromRpcError(error);
    if (!data || data.length === 0) {
      return fail('This invoice was already decided', 409, 'not_pending');
    }
    return ok({ id, reviewStatus: 'rejected' as const });
  } catch (error) {
    return fromError(error);
  }
}
