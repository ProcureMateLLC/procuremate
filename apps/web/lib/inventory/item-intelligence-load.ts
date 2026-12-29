import 'server-only';
import { z } from 'zod';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import { loadBillingPlan } from '@/lib/billing/plans-load';
import { loadProductRoomRecords } from '@/lib/buy/reorder-board-load';
import { buildReorderBoard, type ReorderBoard } from '@/lib/buy/reorder-board';
import { loadShopExtras, type ShopExtra } from '@/lib/buy/shop-extras-load';
import { loadReorderByPlans } from '@/lib/buy-agent/reorder-by-load';
import { reorderByKey } from '@/lib/buy-agent/reorder-by';
import { loadOpenOrders } from '@/lib/ordering/orders-load';
import { spendRequestSchema, spendWindow } from '@/lib/reports/spend-metrics';
import { loadAllSpendFactsV1 } from '@/lib/reports/spend-metrics-load';
import { readAllPages, KEYSET_PAGE_SIZE } from '@/lib/supabase/read-all-pages';
import { countedItemOf } from './stock-discrepancies';
import { loadStockDiscrepancies } from './stock-discrepancies-load';
import { loadEligibleConsumption } from '@/lib/buy-agent/consumption-load';
import { analyzeConsumption } from '@/lib/buy-agent/consumption-coverage';
import type { ProductRoomRecord } from './reorder-engine';
import { loadStockAuthoritySnapshots } from './stock-authority-snapshot-load';
import { loadVerifiedComparison } from '@/lib/sourcing/verified-comparison-load';
import type { UserRole } from '@procuremate/shared-types';
import type { StockAuthoritySnapshots } from './stock-authority-snapshot';
import {
  buildItemIntelligenceV1,
  itemIntelligenceScopeSchema,
  type ItemPurchaseEvidence,
} from './item-intelligence';

type Sb = SupabaseClient<Database>;

/** Explicit receipts only. A partial room scan does not verify unnamed neighbours. */
async function loadLastVerified(
  sb: Sb,
  org: string,
  records: ProductRoomRecord[],
  asOf: string,
  authorities: StockAuthoritySnapshots | null,
) {
  const wanted = new Set(records.map((r) => r.itemId));
  const newest = new Map<string, { at: string; id: string }>();
  for (const record of records) {
    const row = authorities?.get(record.itemId);
    if (
      row?.anchor_at &&
      row.anchor_evidence &&
      row.product_id === record.productKey &&
      row.room_id === record.roomId &&
      Date.parse(row.anchor_at) <= Date.parse(asOf)
    )
      newest.set(record.itemId, { at: row.anchor_at, id: row.anchor_evidence });
  }
  const rooms = [...new Set(records.map((r) => r.roomId))];
  const commits: {
    id: string;
    room_id: string;
    created_at: string;
    receipt: unknown;
  }[] = [];
  for (let start = 0; start < rooms.length; start += 100)
    commits.push(
      ...(await readAllPages<(typeof commits)[number]>('Item count receipts', (cursor) => {
        let q = sb
          .from('scan_commits')
          .select('id, room_id, created_at, receipt')
          .eq('organization_id', org)
          .in('room_id', rooms.slice(start, start + 100))
          .lt('created_at', asOf)
          .order('id', { ascending: true })
          .limit(KEYSET_PAGE_SIZE);
        if (cursor) q = q.gt('id', cursor);
        return q;
      })),
    );
  for (const commit of commits) {
    const parsed = z
      .object({ counted_inventory_item_ids: z.array(z.uuid()) })
      .safeParse(commit.receipt);
    const single = countedItemOf(commit);
    const ids = parsed.success ? parsed.data.counted_inventory_item_ids : single ? [single] : [];
    for (const id of ids)
      if (
        wanted.has(id) &&
        (!newest.has(id) || Date.parse(newest.get(id)!.at) < Date.parse(commit.created_at))
      )
        newest.set(id, { at: commit.created_at, id: commit.id });
  }
  if (newest.size !== wanted.size) return null;
  return {
    at: [...newest.values()].map((v) => v.at).sort()[0]!,
    evidenceIds: [...new Set([...newest.values()].map((v) => v.id))].sort(),
  };
}

/**
 * C09 internal reader. Call with the caller's authenticated RLS client and session org.
 * Existing C04 enforces purchase scope; this read never uses a service key or writes stock.
 * C07 reads committed stock/source health. C15 verified offers (PM-654) are read only
 * when `includeVerifiedOffers` names the viewer: each is a metered Zinc call, so the
 * item page, Argus and the phone, which do not ask, never spend credit here.
 */
export async function loadItemIntelligenceV1(
  sb: Sb,
  organizationId: string,
  input: {
    itemId: string;
    category: string | null;
    now: Date;
    records?: ProductRoomRecord[];
    board?: ReorderBoard;
    extras?: Map<string, ShopExtra>;
    includePurchases?: boolean;
    /** Quote and compare the confirmed listings live for this viewer (metered). */
    includeVerifiedOffers?: { viewer: { userId: string; role: UserRole } };
    window?: { start: string; end: string; timezone: string };
  },
) {
  z.uuid().parse(organizationId);
  z.uuid().parse(input.itemId);
  const records = input.records ?? (await loadProductRoomRecords(sb, organizationId));
  const record = records.find((r) => r.itemId === input.itemId);
  // Name-only matches are not exact variants and cannot produce C09 purchasing answers.
  if (
    !record ||
    !z.uuid().safeParse(record.productKey).success ||
    !z.uuid().safeParse(record.buildingId).success
  )
    return null;
  const asOf = input.now.toISOString();
  const defaultWindow = spendWindow(input.now);
  const scope = itemIntelligenceScopeSchema.parse({
    organizationId,
    productId: record.productKey,
    buildingId: record.buildingId,
    asOf,
    window: input.window ?? { start: defaultWindow.start, end: defaultWindow.end, timezone: 'UTC' },
  });
  const group = records.filter(
    (r) => r.productKey === scope.productId && r.buildingId === scope.buildingId,
  );
  const board = input.board ?? buildReorderBoard(records);
  const key = reorderByKey(scope.buildingId, scope.productId);
  const move = board.rebalances.some((r) => reorderByKey(r.buildingId, r.productKey) === key);
  const purchaseRead = async (): Promise<ItemPurchaseEvidence> => {
    if (!input.includePurchases) return { status: 'not_requested', metrics: null, facts: [] };
    // Same plan entitlement as existing Spend reports; never expose a paid read through an item.
    if ((await loadBillingPlan(sb, organizationId)).plan !== 'pro')
      return { status: 'restricted', metrics: null, facts: [] };
    const request = spendRequestSchema.parse({
      ...scope.window,
      amountBasis: 'gross',
      dateBasis: 'purchase_business_date',
      filters: { productIds: [scope.productId], buildingIds: [scope.buildingId] },
    });
    const { metrics, facts } = await loadAllSpendFactsV1(sb, organizationId, request);
    return { status: 'available', metrics, facts };
  };
  const [offers, openOrders, purchase, authorities] = await Promise.all([
    input.extras ?? loadShopExtras(sb, organizationId),
    loadOpenOrders(sb, organizationId, { includeArrivals: true }),
    purchaseRead(),
    loadStockAuthoritySnapshots(
      sb,
      organizationId,
      group.map((r) => r.itemId),
    ).catch(() => null),
  ]);
  const verification = await loadLastVerified(sb, organizationId, group, asOf, authorities);
  const plans = await loadReorderByPlans(sb, organizationId, {
    records,
    board,
    offers,
    openOrders,
    categories: new Map([[scope.productId, input.category]]),
    now: input.now,
    authorities,
    only: { buildingId: scope.buildingId, productKey: scope.productId },
  });
  const plan = plans.get(key) ?? null;
  const verifiedOffers = input.includeVerifiedOffers
    ? await loadVerifiedComparison(sb, organizationId, {
        productId: scope.productId,
        buildingId: scope.buildingId,
        asOf,
        plan,
        viewer: input.includeVerifiedOffers.viewer,
      })
    : undefined;
  const moveHealth = move
    ? await loadStockDiscrepancies(sb, organizationId, { strict: true, now: input.now }).catch(
        () => null,
      )
    : null;
  const moveUsage = move
    ? await loadEligibleConsumption(sb, organizationId, {
        since: new Date(input.now.getTime() - 60 * 86_400_000).toISOString(),
        until: asOf,
        itemIds: group.map((r) => r.itemId),
      })
    : null;
  return buildItemIntelligenceV1({
    scope,
    records: group.map((r) =>
      moveHealth?.has(r.itemId) && moveHealth.get(r.itemId)?.kind !== 'recount_differed'
        ? { ...r, stockNeedsVerification: true }
        : r,
    ),
    plan,
    move,
    usage: moveUsage ? analyzeConsumption([...moveUsage.values()].flat()) : undefined,
    incoming: openOrders.filter((o) => group.some((r) => r.itemId === o.inventoryItemId)),
    purchase,
    authorities,
    lastVerified: verification,
    offers: verifiedOffers,
    countHealth: (move ? moveHealth !== null : plan && !plan.evidence.stockNeedsVerification)
      ? 'verified_read'
      : 'unavailable',
  });
}
