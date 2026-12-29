import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, fromRpcError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import {
  markRecommendationPurchased,
  RecommendationCommandError,
  recommendationIdSchema,
  recommendationPurchaseBodySchema,
} from '@/lib/recommendations/commands';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';

export const dynamic = 'force-dynamic';

/**
 * Lifecycle: mark a recommendation purchased (accepted -> awaiting_receipt),
 * recording the purchase time and expected quantity. Owner/manager only via the
 * `rec_lifecycle_mark_purchased` RPC.
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') {
      return fail('Only owners and managers can record purchases', 403, 'forbidden');
    }
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    // Advances a recommendation to awaiting_receipt — a claim that a purchase
    // happened. Only the board's Orders tab posts this.
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const id = recommendationIdSchema.parse((await params).id);
    const body = recommendationPurchaseBodySchema.parse(await req.json().catch(() => ({})));
    const supabase = await createClient();
    return ok(
      await markRecommendationPurchased(supabase, {
        recommendationId: id,
        organizationId: session.organizationId,
        expectedQty: body.expectedQty,
      }),
    );
  } catch (e) {
    return e instanceof RecommendationCommandError ? fromRpcError(e) : fromError(e);
  }
}
