import type { NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { rejectThresholdProposal, ThresholdProposalError } from '@/lib/par/threshold-proposals';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { id } = await params;

    const supabase = await createClient();
    // Shared with Argus's reject-reorder-threshold — one implementation of the
    // status flip; its refusal still maps through fromRpcError.
    await rejectThresholdProposal(supabase, { proposalId: id });
    return ok({ rejected: true });
  } catch (e) {
    return e instanceof ThresholdProposalError ? fromRpcError(e) : fromError(e);
  }
}
