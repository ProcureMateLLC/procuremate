import { type NextRequest } from 'next/server';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { fail, fromError, ok } from '@/lib/api/respond';
import { assertAiCredit } from '@/lib/ai-credit/gate';
import { isUuid } from '@/lib/api/is-uuid';
import { verifiedOffersToPersist, type PriceOffer } from '@/lib/buy-agent/find-prices-offers';
import { selectEligibleItems } from '@/lib/buy-agent/engine';
import { ResearchRateLimitedError } from '@/lib/buy-agent/pipeline';
import { researchOfferWithClaude } from '@/lib/buy-agent/research';
import { missingResearchEnv } from '@/lib/buy-agent/research-config';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { classifyVendors } from '@/lib/vendor-universe/classify';
import { requireRestockAccess } from '@/lib/buy/restock-preview-access';
import type { Vertical } from '@procuremate/shared-types';

export const runtime = 'nodejs';
export const maxDuration = 60;

/**
 * Find real, web-sourced vendor prices for a specific inventory item.
 *
 * Routes through the shared Tavily research pipeline (the same one that powers
 * the buy board) — never training-data estimates — so every returned offer
 * carries a verified product-page URL (PM-172). Each offer (the chosen one plus
 * runner-up alternates) is upserted into `vendors` (new vendors are classified)
 * and written to `vendor_prices`; `demote_old_vendor_prices` marks older quotes
 * for the same (vendor, item) as not current.
 *
 * When research isn't configured (no ANTHROPIC/TAVILY key) it returns a 503 with
 * an explicit message — consistent with the rest of the engine — rather than
 * fabricating prices or hard-failing.
 */
export async function POST(_req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;
    // Gate AI spend to admins/managers, matching the sibling research/rescan
    // routes — each call invokes Claude + Tavily web search (real $).
    if (session.role === 'staff') {
      return fail('Only owners and managers can research prices', 403, 'capability');
    }
    // Same reasoning as the board-wide sweep, scoped to one item: billable spend
    // whose only consumer is the Restock card's "Find a store" button.
    const gated = await requireRestockAccess();
    if (gated) return gated;
    // AI limiter — each call invokes Claude + Tavily web search (real $).
    const limited = await checkRateLimit(rateLimiters.ai, session.userId);
    if (limited) return limited;
    const noCredit = await assertAiCredit(session.organizationId);
    if (noCredit) return noCredit;

    const missingEnv = missingResearchEnv();
    if (missingEnv) {
      return fail(`Price research is not configured yet (missing ${missingEnv})`, 503);
    }

    const { id } = await params;
    if (!isUuid(id)) return fail('Item not found', 404);

    const supabase = await createClient();
    // Org-membership check on the user (RLS) client before any service-role read.
    const { data: owned } = await supabase
      .from('inventory_items')
      .select('id')
      .eq('id', id)
      .eq('organization_id', session.organizationId)
      .maybeSingle();
    if (!owned) return fail('Item not found', 404);

    // selectEligibleItems(onlyItemId) builds the fully-populated research item
    // (brand, identifiers, current price) the pipeline needs — the same shape
    // the buy board researches with.
    const sb = createServiceRoleClient();
    const [item] = await selectEligibleItems(sb, session.organizationId, { onlyItemId: id });
    if (!item) return fail('Item not found', 404);

    const top = await researchOfferWithClaude(item, { orgId: session.organizationId, sb });
    const offers = verifiedOffersToPersist(top);

    const persisted = await persistOffers(
      supabase,
      session.organizationId,
      id,
      offers,
      session.vertical,
    );

    return ok({ offers: persisted, search_used: true });
  } catch (err) {
    // The store search itself was throttled: nothing was checked, and asking
    // again shortly will work (429, as fromError answers any upstream rate limit).
    if (err instanceof ResearchRateLimitedError) {
      return fail('Store search is busy right now. Try again in a minute.', 429, 'rate_limited');
    }
    return fromError(err);
  }
}

type SupabaseClient = Awaited<ReturnType<typeof createClient>>;

interface PersistedOffer extends PriceOffer {
  vendor_id: string;
  total: number;
}

async function persistOffers(
  supabase: SupabaseClient,
  organizationId: string,
  inventoryItemId: string,
  offers: PriceOffer[],
  vertical: Vertical,
): Promise<PersistedOffer[]> {
  if (offers.length === 0) return [];

  // Load existing vendors for this org so we don't insert duplicates by name.
  const { data: existing } = await supabase
    .from('vendors')
    .select('id, name, website, default_lead_days, trust_score, is_default')
    .eq('organization_id', organizationId);

  const byName = new Map<string, { id: string; website: string | null }>();
  for (const v of existing ?? [])
    byName.set(v.name.toLowerCase(), { id: v.id, website: v.website });

  // Vendors flagged as non-retailers (spam "storefronts" on blogs/newsletters)
  // never get prices persisted. .filter(): is_retailer (migration 0084) isn't
  // in the generated types yet; regenerate database.types.ts to use .eq().
  const { data: flaggedRows } = await supabase
    .from('vendors')
    .select('id')
    .eq('organization_id', organizationId)
    .filter('is_retailer', 'eq', false);
  const nonRetailerIds = new Set((flaggedRows ?? []).map((v) => v.id));

  // Identify net-new vendors before inserting so we can classify them in one batch.
  const newVendors = offers
    .filter((o) => !byName.has(o.vendor.toLowerCase()))
    .filter(
      (o, i, arr) => arr.findIndex((x) => x.vendor.toLowerCase() === o.vendor.toLowerCase()) === i,
    )
    .map((o) => ({ name: o.vendor, website: o.url ? safeHost(o.url) : null }));

  const classifications =
    newVendors.length > 0
      ? await classifyVendors(newVendors, vertical, { orgId: organizationId })
      : new Map();

  const persisted: PersistedOffer[] = [];

  for (const offer of offers) {
    const existingId = byName.get(offer.vendor.toLowerCase())?.id;
    let vendorId: string;

    if (existingId) {
      if (nonRetailerIds.has(existingId)) continue; // flagged non-retailer — never persist its prices
      vendorId = existingId;
    } else {
      const website = offer.url ? safeHost(offer.url) : null;
      const cls = classifications.get(offer.vendor.toLowerCase());
      const { data: created, error: vendorErr } = await supabase
        .from('vendors')
        // Cast: is_retailer was added in migration 0084; regenerate
        // database.types.ts (npm run db:types) to drop the cast.
        .insert({
          organization_id: organizationId,
          name: offer.vendor,
          website,
          trust_score: cls ? (cls.tier === 1 ? 80 : cls.tier === 2 ? 70 : 50) : 80,
          default_lead_days: 3,
          is_default: false,
          tier: cls?.tier ?? null,
          verify_before_ordering: cls?.verify_before_ordering ?? false,
          is_retailer: cls?.is_retailer ?? null,
        } as never)
        .select('id')
        .single();
      if (vendorErr || !created) continue;
      vendorId = created.id;
      byName.set(offer.vendor.toLowerCase(), { id: vendorId, website });
      if (cls?.is_retailer === false) {
        // Vendor row kept as a tombstone/blocklist entry, but no price persists.
        nonRetailerIds.add(vendorId);
        continue;
      }
    }

    const { error: priceErr } = await supabase.from('vendor_prices').insert({
      organization_id: organizationId,
      vendor_id: vendorId,
      inventory_item_id: inventoryItemId,
      unit_price: offer.unit_price,
      pack_size: offer.pack_size,
      shipping: offer.shipping,
      currency: offer.currency,
      source: offer.url ?? offer.source ?? null,
      notes: offer.notes,
    });
    if (priceErr) continue;

    persisted.push({
      ...offer,
      vendor_id: vendorId,
      total: Math.round((offer.unit_price + offer.shipping) * 100) / 100,
    });
  }

  return persisted;
}

function safeHost(url: string): string | null {
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
