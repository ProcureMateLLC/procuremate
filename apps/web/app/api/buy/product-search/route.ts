import { type NextRequest } from 'next/server';
import { z } from 'zod';
import type { MobileStoreSearch } from '@procuremate/shared-types';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertSameOrigin } from '@/lib/api/csrf';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import { canRunResearch } from '@/lib/auth/research-access';
import { createClient } from '@/lib/supabase/server';
import type { AiMeter } from '@/lib/ai-credit/record';
import {
  isSearchableQuery,
  retailersToSearch,
  selectCatalogueOffers,
} from '@/lib/buy/catalogue-search';
import { loadConnections } from '@/lib/ordering/connections-load';
import { catalogueEnabled, zincApiKey } from '@/lib/ordering/config';
import { searchZincProducts } from '@/lib/ordering/providers/zinc/catalog';
import { requireCompatibleMobileApiVersion } from '@/lib/mobile/version';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';
export const maxDuration = 60;

const bodySchema = z.object({ q: z.string().min(1).max(120) });

/**
 * Search the retailers we can order through for a product the org does NOT
 * already stock (PM-408, gap 1).
 *
 * Restock's search only ever filtered the inventory table, so a room that
 * started needing something new was a dead end — you had to go add the product
 * to inventory before you could buy it, which is backwards.
 *
 * Each retailer is one call to Zinc's Product API — the retailer's own title,
 * image, price and product page, at a cent a call, metered against the org's AI
 * credit. Deliberately a POST behind an explicit button, not a keystroke
 * handler; typing still filters your own stock instantly and for free, and only
 * a deliberate "Search other stores" reaches this.
 *
 * The phone's Buy landing calls this route too (PM-541), so its answer is the
 * shared `MobileStoreSearch` shape the phone parses strictly.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    // Shared web/mobile route: browser callers pass untouched, a request that
    // identifies itself as mobile must match the contract — the /api/ai-usage rule.
    const incompatible = requireCompatibleMobileApiVersion(req);
    if (incompatible) return incompatible;
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    // Buying is a manager decision, and this spends money to answer.
    if (!canRunResearch(session.role)) {
      return fail('Only owners and managers can search other stores', 403, 'capability');
    }
    const gated = await requireRestockAccess();
    if (gated) return gated;
    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;
    const noCredit = await assertAiCredit(session.organizationId);
    if (noCredit) return noCredit;

    if (!catalogueEnabled()) {
      return fail(
        'Store search is unavailable right now. Try again later or search at your store.',
        503,
        'not_configured',
      );
    }

    const parsed = bodySchema.safeParse(await req.json().catch(() => ({})));
    if (!parsed.success) return fail('Enter something to search for', 422);
    const query = parsed.data.q.trim();
    if (!isSearchableQuery(query)) {
      return fail('Search for at least three characters', 422);
    }

    // The stores this workspace has linked come first: a result from one of them
    // can be bought in ProcureMate, a result from any other store only opens
    // the retailer's page.
    const sb = await createClient();
    const connected = (await loadConnections(sb, session.organizationId))
      .filter((c) => c.status === 'active')
      .map((c) => c.retailer);
    const retailers = retailersToSearch(connected);

    const meter: AiMeter = { orgId: session.organizationId };
    const ctx = { apiKey: zincApiKey() };

    // One retailer per call, in parallel — a failure at one store must not lose
    // the others, so each settles independently.
    const results = await Promise.allSettled(
      retailers.map((retailer) => searchZincProducts(query, retailer, ctx, meter)),
    );

    const raw = results.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    const failures = results.filter((r) => r.status === 'rejected').length;
    if (failures > 0) {
      logger.warn('buy product-search: some retailers failed', {
        organizationId: session.organizationId,
        failures,
      });
    }

    const searchedRetailers = results.length - failures;
    if (searchedRetailers === 0) {
      return fail(
        'Store search is unavailable right now. Please try again.',
        503,
        'provider_unavailable',
      );
    }

    const offers = selectCatalogueOffers(raw);
    // Installed phones parse the body strictly. Coverage travels in a header;
    // the existing count now means stores that actually answered successfully.
    return ok({ query, offers, searchedRetailers } satisfies MobileStoreSearch, {
      headers: { 'X-ProcureMate-Search-Status': failures > 0 ? 'partial' : 'complete' },
    });
  } catch (err) {
    return fromError(err);
  }
}
