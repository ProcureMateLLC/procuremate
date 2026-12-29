import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { acceptThresholdProposal, ThresholdProposalError } from '@/lib/par/threshold-proposals';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ finalValue: z.number().int().positive() });

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const { id } = await params;

    const { finalValue } = bodySchema.parse(await req.json());
    const supabase = await createClient();
    // The shared seam, so this route and Argus's accept-reorder-threshold run
    // the same RPC call. Its refusal still maps through fromRpcError, which
    // keeps the capability rejection a 403 exactly as before.
    await acceptThresholdProposal(supabase, { proposalId: id, finalValue });
    return ok({ accepted: true });
  } catch (e) {
    return e instanceof ThresholdProposalError ? fromRpcError(e) : fromError(e);
  }
}
