import type { NextRequest } from 'next/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { loadMobileRetailerOrders } from '@/lib/mobile/ordering-load';
import { toMobilePlacedOrder } from '@/lib/mobile/ordering';
import { requireMobileApiVersion } from '@/lib/mobile/version';
import { missingOrderingEnv } from '@/lib/ordering/config';
import { OrderRefusal, placeOrderBodySchema, placeRestockOrder } from '@/lib/ordering/place-order';
import { OrderProviderError } from '@/lib/ordering/provider';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/**
 * Orders sent to a store that it has not confirmed (PM-537), so an order whose
 * answer the phone never got stays visible instead of inviting a second one.
 */
export async function GET(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const gated = await requireRestockAccess();
    if (gated) return gated;

    const sb = await createClient();
    return ok(await loadMobileRetailerOrders(sb, session.organizationId, new Date()));
  } catch (error) {
    return fromError(error);
  }
}

/**
 * Place one store's order from the phone (PM-537), through the ONE placement
 * seam the web cart and Argus use. This spends the customer's own money at a
 * real store, so it carries every gate the web route does.
 *
 * Retry safety is the seam's: the deterministic idempotency key plus
 * `retailer_order_prepare`'s unique row mean an identical retry returns the
 * same order instead of placing a second — no write claim on top. There is no
 * same-origin check; the required mobile version header is a custom header no
 * other site can make a browser send.
 *
 * Every refusal the seam makes keeps its own status and code: before anything
 * was sent (an item already on the way, a changed price), the store refusing
 * the order outright, or the store refusing our credentials. Every other
 * failure is 5xx: the order may have gone through, and the phone must say so.
 */
export async function POST(request: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401, 'unauthorized');

    const incompatible = requireMobileApiVersion(request);
    if (incompatible) return incompatible;

    if (session.role === 'staff') {
      return fail('Only owners and managers can place orders', 403, 'capability');
    }

    const limited = await checkRateLimit(rateLimiters.ordering, session.userId);
    if (limited) return limited;

    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const gated = await requireRestockAccess();
    if (gated) return gated;

    const missing = missingOrderingEnv();
    if (missing) {
      return fail(`Ordering is not configured yet (missing ${missing})`, 503, 'not_configured');
    }

    const parsed = placeOrderBodySchema.safeParse(await request.json().catch(() => ({})));
    if (!parsed.success) return fail('Invalid order', 422);
    const { locationId, lines, approvedTotalCents } = parsed.data;
    const sb = await createClient();
    const outcome = await placeRestockOrder(sb, createServiceRoleClient(), {
      organizationId: session.organizationId,
      locationId,
      lines,
      approvedTotalCents,
    });
    return ok(toMobilePlacedOrder(outcome));
  } catch (error) {
    if (error instanceof OrderRefusal) return fail(error.message, error.status, error.code);
    if (error instanceof OrderProviderError) return fail(error.message, 502, 'provider_error');
    return fromError(error);
  }
}
