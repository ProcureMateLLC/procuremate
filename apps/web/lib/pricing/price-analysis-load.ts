import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Json, UserRole } from '@procuremate/shared-types';
import { loadItemIntelligenceV1 } from '@/lib/inventory/item-intelligence-load';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { loadAllSpendFactsV1 } from '@/lib/reports/spend-metrics-load';
import { spendRequestSchema } from '@/lib/reports/spend-metrics';
import { KEYSET_PAGE_SIZE, readAllPages } from '@/lib/supabase/read-all-pages';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { loadVerifiedComparison } from '@/lib/sourcing/verified-comparison-load';
import { loadVerifiedOffers } from '@/lib/sourcing/verified-offer-load';
import { confirmedListingFrom, deliveredRequestFor } from '@/lib/sourcing/verified-comparison';
import { catalogueEnabled } from '@/lib/ordering/config';
import { canRunResearch } from '@/lib/auth/research-access';
import { loadStoreComparison } from '@/lib/buy/compare-stores-load';
import { httpUrlFrom } from './findings';
import { canonicalSiblingIds } from './canonical-offers';
import { buildPriceAnalysis, type PaymentAllocation } from './price-analysis';

type Sb = SupabaseClient<Database>;
export async function loadPriceAnalysis(
  sb: Sb,
  organizationId: string,
  input: {
    itemId: string;
    now: Date;
    viewer: { userId: string; role: UserRole };
    requiredUnits?: string;
    refresh?: boolean;
  },
) {
  const item = await sb
    .from('inventory_items')
    .select('id,category')
    .eq('organization_id', organizationId)
    .eq('id', input.itemId)
    .maybeSingle();
  if (item.error) throw new Error(item.error.message);
  if (!item.data) return null;
  const intelligence = await loadItemIntelligenceV1(sb, organizationId, {
    itemId: input.itemId,
    category: item.data.category,
    now: input.now,
  });
  if (!intelligence)
    return {
      analysis: null,
      canRefresh: false,
      refresh: null,
      comparison: await loadStoreComparison(sb, {
        organizationId,
        itemId: input.itemId,
        viewer: input.viewer,
        now: input.now.toISOString(),
        storedOnly: true,
      }),
    };
  const { productId, buildingId } = intelligence.scope;
  const requiredUnits =
    input.requiredUnits ?? (intelligence.reorder.units ? String(intelligence.reorder.units) : null);
  const canRefresh = canRunResearch(input.viewer.role) && catalogueEnabled();
  let refresh: Awaited<ReturnType<typeof loadVerifiedComparison>> | null = null;
  if (input.refresh) {
    if (!canRefresh) throw new Error('Current price checks are unavailable for this account.');
    const identifiers = await sb
      .from('item_identifiers')
      .select('id,selected_listing')
      .eq('organization_id', organizationId)
      .eq('canonical_item_id', productId);
    if (identifiers.error) throw new Error(identifiers.error.message);
    const listings = identifiers.data.flatMap((row) => confirmedListingFrom(row) ?? []);
    // Only the trusted producer output reaches the engine writer. No quote/tenant/actor payload from the browser.
    refresh = await loadVerifiedComparison(
      sb,
      organizationId,
      {
        productId,
        buildingId,
        asOf: input.now.toISOString(),
        plan: intelligence.reorder.plan,
        viewer: input.viewer,
      },
      {
        loadOffers: async (context, provider, meter) => {
          const answer = await loadVerifiedOffers(context, provider, meter);
          const listing = listings.find((row) => row.productUrl === context.listing.url);
          const request = listing
            ? deliveredRequestFor({
                organizationId,
                productId,
                buildingId,
                asOf: new Date().toISOString(),
                plan: intelligence.reorder.plan,
                listing,
                quote: context.listing,
              })
            : null;
          if (listing && request && requiredUnits) {
            const writer = createServiceRoleClient();
            for (const offer of answer.offers) {
              const retained = await writer.rpc('engine_record_price_comparison_v1', {
                p_org: organizationId,
                p_actor: input.viewer.userId,
                p_item: input.itemId,
                p_identifier: listing.identifierId,
                p_offer: offer as unknown as Json,
                p_request: { ...request, requiredUnits } as unknown as Json,
              });
              if (retained.error)
                throw new Error(
                  'The quote was read but could not be retained. Reload stored evidence before checking again.',
                );
            }
          }
          return answer;
        },
      },
    );
  }
  const asOf = input.refresh ? new Date().toISOString() : input.now.toISOString();
  const itemIds = await canonicalSiblingIds(sb, organizationId, input.itemId);
  const prices = await readAllPages('Price observations', (cursor) => {
    let query = sb
      .from('vendor_prices')
      .select(
        'id,quoted_at,created_at,currency,unit_price,pack_size,source,comparison_evidence,vendors(name)',
      )
      .eq('organization_id', organizationId)
      .in('inventory_item_id', itemIds)
      .lte('created_at', asOf)
      .lte('quoted_at', asOf)
      .order('id')
      .limit(KEYSET_PAGE_SIZE);
    if (cursor) query = query.gt('id', cursor);
    return query;
  });
  const financialAccess =
    (await loadBillingPlan(sb, organizationId)).plan === 'pro' ? 'available' : 'restricted';
  const end = new Date(Date.parse(asOf) + 86_400_000).toISOString().slice(0, 10);
  const startDate = new Date(asOf);
  startDate.setUTCFullYear(startDate.getUTCFullYear() - 3);
  const scope = spendRequestSchema.parse({
    start: startDate.toISOString().slice(0, 10),
    end,
    timezone: 'UTC',
    dateBasis: 'purchase_business_date',
    amountBasis: 'gross',
    filters: { productIds: [productId], buildingIds: [buildingId] },
  });
  const purchases =
    financialAccess === 'available'
      ? (await loadAllSpendFactsV1(sb, organizationId, scope)).facts
      : [];
  const cash = purchases.length
    ? (
        await loadAllSpendFactsV1(
          sb,
          organizationId,
          spendRequestSchema.parse({
            ...scope,
            dateBasis: 'payment_settlement_at',
            filters: {},
          }),
        )
      ).facts
    : [];
  const allocations: PaymentAllocation[] = [];
  for (let start = 0; start < purchases.length; start += 100) {
    const ids = purchases.slice(start, start + 100).map((row) => row.id);
    allocations.push(
      ...(await readAllPages('Payment allocations', (cursor) => {
        let query = sb
          .from('spend_evidence_allocations')
          .select('id,spend_event_id,related_event_id,amount:amount_minor::text')
          .eq('organization_id', organizationId)
          .eq('allocation_basis', 'financial_fact')
          .in('related_event_id', ids)
          .order('id')
          .limit(KEYSET_PAGE_SIZE);
        if (cursor) query = query.gt('id', cursor);
        return query;
      })),
    );
  }
  const comparison = await loadStoreComparison(sb, {
    organizationId,
    itemId: input.itemId,
    viewer: input.viewer,
    now: asOf,
    storedOnly: true,
  });
  return {
    comparison,
    canRefresh,
    refresh,
    analysis: buildPriceAnalysis({
      organizationId,
      productId,
      destinationId: buildingId,
      asOf,
      plan: intelligence.reorder.plan,
      requiredUnits,
      stored: prices,
      // The old store also contains invoice/manual estimates. Neither is an observed vendor quote.
      legacy: prices
        .filter((p) => p.comparison_evidence === null && httpUrlFrom(p.source) !== null)
        .map((p) => ({
          id: p.id,
          quotedAt: p.quoted_at,
          availableAt: p.created_at,
          currency: p.currency,
          unitPrice: String(p.unit_price),
          packSize: p.pack_size,
          supplier: p.vendors?.name ?? 'Unknown supplier',
          sourceUrl: httpUrlFrom(p.source),
        })),
      purchases,
      cash,
      allocations,
      financialAccess,
    }),
  };
}
export type PriceAnalysisResponse = NonNullable<Awaited<ReturnType<typeof loadPriceAnalysis>>>;
