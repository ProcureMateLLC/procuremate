import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import {
  acceptRecommendation,
  RecommendationCommandError,
  recommendationIdSchema,
  recommendationNoteBodySchema,
} from '@/lib/recommendations/commands';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') {
      return fail('Only owners and managers can approve purchases', 403, 'forbidden');
    }
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    // Accepting a recommendation commits the org to a purchase and records a spend
    // event. Reachable from the board's decision bar and the mobile Buy screen —
    // both withheld, so the write is too.
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const id = recommendationIdSchema.parse((await params).id);
    const body = recommendationNoteBodySchema.parse(await req.json().catch(() => ({})));
    const supabase = await createClient();
    return ok(
      await acceptRecommendation(supabase, {
        recommendationId: id,
        organizationId: session.organizationId,
        note: body.note,
      }),
    );
  } catch (e) {
    return e instanceof RecommendationCommandError ? fromRpcError(e) : fromError(e);
  }
}
