import type { MobileItemBuying, MobileStoreComparison, UserRole } from '@procuremate/shared-types';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SupabaseClient } from '@supabase/supabase-js';
import { hasCapability } from '@/lib/auth/capabilities';
import { isUuid } from '@/lib/api/is-uuid';
import { loadItemIntelligenceV1 } from '@/lib/inventory/item-intelligence-load';
import { loadPriceMetrics } from '@/lib/buy-agent/price-metrics-load';
import { loadItemDaysOfStockLeft, loadItemReorderBy } from '@/lib/buy-agent/reorder-by-load';
import { loadStoreComparison } from '@/lib/buy/compare-stores-load';
import { buildReorderBoard } from '@/lib/buy/reorder-board';
import { loadProductRoomRecords } from '@/lib/buy/reorder-board-load';
import { loadOpenOrders } from '@/lib/ordering/orders-load';
import { loadWatchedStores } from '@/lib/pricing/watched-stores-load';
import { logger } from '@/lib/logger';
import { buildMobileItemBuying, buildMobileStoreComparison } from './item-buying';

type Sb = SupabaseClient<Database>;

export interface MobileBuyingViewer {
  organizationId: string;
  userId: string;
  role: UserRole;
}

/** The item, if it is this workspace's and not removed. Throws on a read error. */
async function loadItem(sb: Sb, organizationId: string, itemId: string) {
  const { data, error } = await sb
    .from('inventory_items')
    .select('id, display_name, unit, category')
    .eq('organization_id', organizationId)
    .eq('id', itemId)
    .is('removed_at', null)
    .maybeSingle();
  if (error) throw new Error(error.message);
  return data;
}

/**
 * The buying half of the phone's item detail (PM-539, PM-540, PM-541): the
 * price summary and buy-timing advice the web item page's card shows, the
 * item's reorder-by date, and its stores with how fresh each price is. Null for
 * an unknown item.
 *
 * No read is swallowed: a failure fails the request and the phone offers a
 * retry, rather than showing "not enough history" for a read that never happened.
 */
export async function loadMobileItemBuying(
  sb: Sb,
  viewer: MobileBuyingViewer,
  itemId: string,
  now: Date,
): Promise<MobileItemBuying | null> {
  const { organizationId } = viewer;
  const item = await loadItem(sb, organizationId, itemId);
  if (!item) return null;

  const [intelligenceOrPlan, metrics, stores, canManageVendors] = await Promise.all([
    loadProductRoomRecords(sb, organizationId).then(async (records) => {
      const record = records.find((r) => r.itemId === itemId);
      return record && isUuid(record.productKey) && isUuid(record.buildingId)
        ? loadItemIntelligenceV1(sb, organizationId, {
            itemId,
            category: item.category,
            records,
            now,
            includePurchases: true,
          })
        : loadItemReorderBy(sb, organizationId, {
            itemId,
            category: item.category,
            records,
            now,
          });
    }),
    loadPriceMetrics(sb, organizationId, itemId, now),
    loadWatchedStores(sb, organizationId, itemId, now.toISOString()),
    // Staff never choose watched stores; the watch route refuses them first.
    viewer.role === 'staff'
      ? Promise.resolve(false)
      : hasCapability(sb, viewer.userId, 'vendor.manage'),
  ]);
  if (!stores) return null;

  return buildMobileItemBuying({
    unit: item.unit,
    metrics,
    reorderBy:
      intelligenceOrPlan && 'version' in intelligenceOrPlan
        ? intelligenceOrPlan.reorder.plan
        : intelligenceOrPlan,
    ...(intelligenceOrPlan && 'version' in intelligenceOrPlan
      ? { intelligence: intelligenceOrPlan }
      : {}),
    stores,
    canWatch: canManageVendors,
    now: now.toISOString(),
  });
}

/**
 * Compare stores for the phone (PM-538): the web modal's comparison, from the
 * same loader. "Too late" is measured against this item's days of stock left,
 * asked only when a live price says when it would arrive. The suggested packs
 * come from the reorder engine's shortfall for the item's own building. An item
 * with an order on the way is said to be, from the open orders the web Buy
 * board reads, so the phone never orders it again.
 */
export async function loadMobileItemOffers(
  sb: Sb,
  viewer: MobileBuyingViewer,
  itemId: string,
  now: Date,
): Promise<MobileStoreComparison | null> {
  const { organizationId } = viewer;
  const item = await loadItem(sb, organizationId, itemId);
  if (!item) return null;

  // The org's stock is read once, alongside the comparison: the shortfall needs
  // it, and days left reuses it only if a live arrival makes "Too late" possible.
  const stock = loadProductRoomRecords(sb, organizationId).then((records) => ({
    records,
    board: buildReorderBoard(records),
  }));
  const [{ records, board }, openOrders, comparison] = await Promise.all([
    stock,
    loadOpenOrders(sb, organizationId),
    loadStoreComparison(sb, {
      organizationId,
      itemId,
      viewer: { userId: viewer.userId, role: viewer.role },
      now: now.toISOString(),
      // As on the web: a failed usage read only costs the "Too late" marking,
      // never the comparison.
      daysOfStockLeft: async () =>
        loadItemDaysOfStockLeft(sb, organizationId, { itemId, now, ...(await stock) }).catch(
          (err: unknown) => {
            logger.warn('compare stores: days of stock left failed to load', {
              itemId,
              error: err instanceof Error ? err.message : String(err),
            });
            return null;
          },
        ),
    }),
  ]);

  const record = records.find((r) => r.itemId === itemId);
  const buy = record
    ? board.buys.find(
        (b) => b.buildingId === record.buildingId && b.productKey === record.productKey,
      )
    : undefined;

  return buildMobileStoreComparison({
    productName: item.display_name,
    comparison,
    shortfallUnits: buy?.buyQty ?? null,
    onTheWay: openOrders.some((order) => order.inventoryItemId === itemId),
  });
}
