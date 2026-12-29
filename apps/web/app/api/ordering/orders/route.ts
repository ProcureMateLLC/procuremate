import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { missingOrderingEnv } from '@/lib/ordering/config';
import { OrderRefusal, placeOrderBodySchema, placeRestockOrder } from '@/lib/ordering/place-order';
import { OrderProviderError } from '@/lib/ordering/provider';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    if (session.role === 'staff') {
      return fail('Only owners and managers can place orders', 403, 'capability');
    }
    // Checkout is the sharpest end of the board: this route spends the customer's
    // own money at a real retailer. The /buy gate hides the cart; this is what
    // stops a gated manager reaching the same call directly.
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const limited = await checkRateLimit(rateLimiters.ordering, session.userId);
    if (limited) return limited;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const missing = missingOrderingEnv();
    if (missing) {
      return fail(`Ordering is not configured yet (missing ${missing})`, 503, 'not_configured');
    }

    const parsed = placeOrderBodySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return fail('Invalid order', 422);
    const { locationId, lines, approvedTotalCents } = parsed.data;

    // User-scoped preparation validates ownership atomically. Only provider
    // status updates use the service role because order tables are otherwise
    // read-only. Every step from here is the shared seam, so an order placed
    // from an Argus card follows exactly this path.
    const outcome = await placeRestockOrder(await createClient(), createServiceRoleClient(), {
      organizationId: session.organizationId,
      locationId,
      lines,
      approvedTotalCents,
    });
    return ok(
      outcome.alreadyPlaced
        ? {
            orderId: outcome.orderId,
            providerOrderId: outcome.providerOrderId,
            status: outcome.status,
            alreadyPlaced: true,
          }
        : {
            orderId: outcome.orderId,
            providerOrderId: outcome.providerOrderId,
            status: outcome.status,
          },
    );
  } catch (err) {
    // A refusal: this send bought nothing, and the seam's sentence says why.
    if (err instanceof OrderRefusal) return fail(err.message, err.status, err.code);
    if (err instanceof OrderProviderError) {
      // A provider decision is the user's problem to act on, not a 500.
      return fail(err.message, 502, 'provider_error');
    }
    return fromError(err);
  }
}
