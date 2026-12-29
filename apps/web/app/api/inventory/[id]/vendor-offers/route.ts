import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { loadStoreComparison } from '@/lib/buy/compare-stores-load';
import { loadProductDaysOfStockLeft } from '@/lib/buy-agent/reorder-by-load';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { isUuid } from '@/lib/api/is-uuid';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';
// A live store check waits at most 15 s for Zinc (lib/buy/compare-stores-load).
export const maxDuration = 30;

/**
 * Compare stores for one inventory item (PM-538): every store's price, ranked
 * by the lowest delivered price that arrives in time. Everyone gets the stored
 * research quotes; owners and managers also get Zinc's live price for product
 * pages on a connected store Zinc can read, which spends AI credit. Any refusal
 * or Zinc failure on that path falls back to the stored quotes rather than
 * failing the request. The read lives in lib/buy/compare-stores-load.ts, which
 * the phone's offers route shares. The modal opens from a Buy card, so "in
 * time" is measured against the product's days of stock left in the building
 * that card dates (PM-539) — the building that runs out first, not the one the
 * card's representative row happens to sit in.
 *
 * Our own fetch only: a GET that can spend credit must not be triggerable from
 * another site. assertSameOrigin alone cannot stop that — a cross-site link is
 * a top-level navigation, which carries the Lax session cookie but no Origin,
 * and the linking page can drop the Referer — so the browser's fetch metadata,
 * which no page can set, refuses anything cross-site and any navigation. The
 * modal's fetch is same-origin and not a navigation, so it passes.
 */
export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const fetchSite = req.headers.get('sec-fetch-site');
    if (
      (fetchSite !== null && fetchSite !== 'same-origin') ||
      req.headers.get('sec-fetch-mode') === 'navigate'
    ) {
      return fail('Cross-origin request rejected', 403, 'csrf');
    }
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;
    // Vendor pricing IS the withheld half of Restock — this route hands back the
    // whole per-vendor offer list for an item. Gating the board while leaving this
    // open would hide the screen and publish the data.
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const { id } = await params;
    if (!isUuid(id)) return fail('Inventory item not found', 404);

    const supabase = await createClient();
    const now = new Date();
    const comparison = await loadStoreComparison(supabase, {
      organizationId: session.organizationId,
      itemId: id,
      viewer: { userId: session.userId, role: session.role },
      now: now.toISOString(),
      // A failed usage read only costs the "Too late" marking: the prices are
      // still worth showing, so it never fails the comparison.
      daysOfStockLeft: () =>
        loadProductDaysOfStockLeft(supabase, session.organizationId, { itemId: id, now }).catch(
          (err: unknown) => {
            logger.warn('compare stores: days of stock left failed to load', {
              itemId: id,
              error: err instanceof Error ? err.message : String(err),
            });
            return null;
          },
        ),
    });
    return ok(comparison);
  } catch (e) {
    return fromError(e);
  }
}
