/**
 * IO shell for reorder-by dates (PM-539). Groups the reorder engine's records
 * into building × product (the engine's own unit), leaves out every group the
 * engine answers with an internal move, reads the groups' eligible consumption
 * and their best store's delivery settings, and runs the pure planReorderBy.
 *
 * The Buy board hands in what it has already loaded (records, board, offers,
 * open orders); the item page uses loadItemReorderBy, which loads what it is
 * not handed for one item's building × product; Compare stores reads just the
 * days of stock left — the product's, as its Buy card dates it, on the web
 * (loadProductDaysOfStockLeft), and one item's on the phone's item screen
 * (loadItemDaysOfStockLeft).
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { isUuid } from '@/lib/api/is-uuid';
import { buildReorderBoard, type ReorderBoard } from '@/lib/buy/reorder-board';
import { loadProductRoomRecords } from '@/lib/buy/reorder-board-load';
import { loadShopExtras, type ShopExtra } from '@/lib/buy/shop-extras-load';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';
import { loadStockDiscrepancies } from '@/lib/inventory/stock-discrepancies-load';
import { loadStockAuthoritySnapshots } from '@/lib/inventory/stock-authority-snapshot-load';
import {
  qualifyStockAuthority,
  type StockAuthoritySnapshots,
} from '@/lib/inventory/stock-authority-snapshot';
import { loadOpenOrders, type OpenOrder } from '@/lib/ordering/orders-load';
import {
  loadVendorScorecards,
  type VendorScorecardRow,
} from '@/lib/vendor-universe/scorecard-load';
import { loadEligibleConsumption } from './consumption-load';
import {
  REORDER_BY_WINDOW_DAYS,
  earliestDatedPlanByProduct,
  planReorderBy,
  reorderByKey,
  type ReorderByPlan,
} from './reorder-by';

type Sb = SupabaseClient<Database>;

const DAY_MS = 86_400_000;
/** Keeps each `.in()` list, and so each request URL, short. */
const VENDOR_READ_BATCH = 100;

export interface ReorderByLoadInput {
  /** loadProductRoomRecords — the caller already has it. */
  records: ProductRoomRecord[];
  /** buildReorderBoard(records). */
  board: ReorderBoard;
  /** loadShopExtras, keyed by canonical id or `item:<id>` like the Buy board. */
  offers: Map<string, ShopExtra>;
  openOrders: OpenOrder[];
  /** Reorder product key → the product's category (for the assumed delivery time). */
  categories: Map<string, string | null>;
  now: Date;
  /** Strict count-health read already made by the caller; null means unavailable. */
  countHealth?: Awaited<ReturnType<typeof loadStockDiscrepancies>> | null;
  /** Same committed authority read used by C09; null means unavailable, never unmanaged. */
  authorities?: StockAuthoritySnapshots | null;
  /**
   * Plan just this product: in one building (the item page), or in every
   * building when none is named (Compare stores' days of stock left).
   */
  only?: { buildingId?: string; productKey: string };
}

/** Reorder-by plans keyed by reorderByKey(buildingId, productKey). */
export async function loadReorderByPlans(
  sb: Sb,
  organizationId: string,
  input: ReorderByLoadInput,
): Promise<Map<string, ReorderByPlan>> {
  const moves = new Set(
    input.board.rebalances.map((r) => reorderByKey(r.buildingId, r.productKey)),
  );
  const { only } = input;
  const outside = (rec: ProductRoomRecord): boolean =>
    only !== undefined &&
    (rec.productKey !== only.productKey ||
      (only.buildingId !== undefined && rec.buildingId !== only.buildingId));

  const groups = new Map<string, ProductRoomRecord[]>();
  for (const rec of input.records) {
    const key = reorderByKey(rec.buildingId, rec.productKey);
    if (moves.has(key) || outside(rec)) continue;
    const group = groups.get(key);
    if (group) group.push(rec);
    else groups.set(key, [rec]);
  }
  const plans = new Map<string, ReorderByPlan>();
  if (groups.size === 0) return plans;

  // The offer the Buy card quotes. The board keys a product without a catalog
  // id by `item:<id>`, while the engine keys it by name, so fall back per row.
  const offerFor = (productKey: string, group: ProductRoomRecord[]): ShopExtra | undefined =>
    input.offers.get(productKey) ??
    group.map((r) => input.offers.get(`item:${r.itemId}`)).find((o) => o !== undefined);
  const offers = new Map(
    [...groups].map(([key, group]) => [key, offerFor(group[0]!.productKey, group)]),
  );

  // `bestVendorId` is a `v:<key>` placeholder when a price has no vendor row;
  // only real ids can be looked up (a placeholder fails the uuid cast).
  const vendorIds = [
    ...new Set(
      [...offers.values()]
        .map((o) => (o?.hasVendors ? o.bestVendorId : null))
        .filter((id): id is string => id != null && isUuid(id)),
    ),
  ];

  const since = new Date(input.now.getTime() - REORDER_BY_WINDOW_DAYS * DAY_MS).toISOString();
  const [consumption, leadDaysByVendor, scorecards, countHealth, authorities] = await Promise.all([
    loadEligibleConsumption(sb, organizationId, {
      since,
      until: input.now.toISOString(),
      itemIds: only ? [...groups.values()].flat().map((r) => r.itemId) : undefined,
    }),
    vendorIds.length > 0
      ? loadVendorLeadDays(sb, organizationId, vendorIds)
      : Promise.resolve(new Map<string, number>()),
    vendorIds.length > 0
      ? loadVendorScorecards(sb, organizationId)
      : Promise.resolve(new Map<string, VendorScorecardRow>()),
    // Missing or truncated health evidence cannot certify a count for a dated answer.
    input.countHealth !== undefined
      ? input.countHealth
      : loadStockDiscrepancies(sb, organizationId, { strict: true, now: input.now }).catch(
          () => null,
        ),
    input.authorities !== undefined
      ? input.authorities
      : loadStockAuthoritySnapshots(
          sb,
          organizationId,
          [...groups.values()].flat().map((r) => r.itemId),
        ).catch(() => null),
  ]);

  const shortfall = new Map(
    input.board.buys.map((b) => [reorderByKey(b.buildingId, b.productKey), b.buyQty]),
  );

  for (const [key, group] of groups) {
    const first = group[0]!;
    const itemIds = new Set(group.map((r) => r.itemId));
    const offer = offers.get(key);
    const vendorId = offer?.hasVendors ? offer.bestVendorId : null;
    plans.set(
      key,
      planReorderBy({
        buildingId: first.buildingId,
        buildingName: first.buildingName ?? null,
        productKey: first.productKey,
        productName: first.productName,
        consumption: group.flatMap((r) => consumption.get(r.itemId) ?? []),
        allSeriesObserved: group.every((r) => (consumption.get(r.itemId)?.length ?? 0) > 0),
        onHand: group.reduce((sum, r) => sum + r.onhand, 0),
        stockReady:
          !qualifyStockAuthority(group, authorities, input.now.toISOString()).needsVerification &&
          countHealth !== null &&
          group.every(
            (r) =>
              !r.stockNeedsVerification &&
              r.buildingResolved !== false &&
              (!countHealth.has(r.itemId) ||
                countHealth.get(r.itemId)?.kind === 'recount_differed'),
          ),
        asOf: input.now.toISOString(),
        incoming: input.openOrders.filter((o) => itemIds.has(o.inventoryItemId)),
        lead: {
          scorecard: vendorId ? (scorecards.get(vendorId)?.scorecard ?? null) : null,
          vendorLeadDays: vendorId ? (leadDaysByVendor.get(vendorId) ?? null) : null,
          category: input.categories.get(first.productKey) ?? null,
        },
        shortfallUnits: shortfall.get(key) ?? null,
        hasTarget: group.some((r) => r.parExplicit),
        packSize: offer?.bestPackSize ?? 1,
      }),
    );
  }
  return plans;
}

/**
 * One item's reorder-by plan, for its own building × product. Null when the item
 * is unknown or an internal move fixes it (the engine's call, not a date's).
 * A caller that already built the board from these records, or loaded the
 * org's offers, passes them in so the org is not read again.
 */
export async function loadItemReorderBy(
  sb: Sb,
  organizationId: string,
  input: {
    itemId: string;
    category: string | null;
    records: ProductRoomRecord[];
    now: Date;
    /** buildReorderBoard(records). */
    board?: ReorderBoard;
    /** loadShopExtras. */
    extras?: Map<string, ShopExtra>;
  },
): Promise<ReorderByPlan | null> {
  const record = input.records.find((r) => r.itemId === input.itemId);
  if (!record) return null;
  const key = reorderByKey(record.buildingId, record.productKey);
  const board = input.board ?? buildReorderBoard(input.records);
  if (board.rebalances.some((r) => reorderByKey(r.buildingId, r.productKey) === key)) {
    return null;
  }

  const [offers, openOrders] = await Promise.all([
    input.extras ?? loadShopExtras(sb, organizationId),
    loadOpenOrders(sb, organizationId, { includeArrivals: true }),
  ]);
  const plans = await loadReorderByPlans(sb, organizationId, {
    records: input.records,
    board,
    offers,
    openOrders,
    categories: new Map([[record.productKey, input.category]]),
    now: input.now,
    only: { buildingId: record.buildingId, productKey: record.productKey },
  });
  return plans.get(key) ?? null;
}

/**
 * How many days one item's stock lasts at its building's pace: what the phone's
 * Compare stores, opened from that item's screen, marks a later arrival "Too
 * late" against. Null without a dated plan (too little usage history, or an
 * internal move fixes the item). Reads the org's records only when the caller
 * has none.
 */
export async function loadItemDaysOfStockLeft(
  sb: Sb,
  organizationId: string,
  input: { itemId: string; now: Date; records?: ProductRoomRecord[]; board?: ReorderBoard },
): Promise<number | null> {
  const plan = await loadItemReorderBy(sb, organizationId, {
    itemId: input.itemId,
    records: input.records ?? (await loadProductRoomRecords(sb, organizationId)),
    board: input.board,
    now: input.now,
    // Days left rest on usage, stock and orders on the way. The store's offer
    // and the category only set the delivery time and pack size, which never
    // move them, so neither the org's prices nor a category is read.
    category: null,
    extras: new Map(),
  });
  return plan?.status === 'dated' ? plan.evidence.daysLeft : null;
}

/**
 * How many days a product's stock lasts in the building its Buy card dates —
 * the soonest of its buildings that is not an internal move
 * (earliestDatedPlanByProduct, the card's own selector). Compare stores opened
 * from that card marks a later arrival "Too late" against it, so the modal and
 * the card's "About N days left" measure the same building, whichever room's row
 * the card opens. Null when no building has a dated plan. Reads the org's
 * records only when the caller has none.
 */
export async function loadProductDaysOfStockLeft(
  sb: Sb,
  organizationId: string,
  input: { itemId: string; now: Date; records?: ProductRoomRecord[]; board?: ReorderBoard },
): Promise<number | null> {
  const records = input.records ?? (await loadProductRoomRecords(sb, organizationId));
  const record = records.find((r) => r.itemId === input.itemId);
  if (!record) return null;

  const plans = await loadReorderByPlans(sb, organizationId, {
    records,
    board: input.board ?? buildReorderBoard(records),
    // As in loadItemDaysOfStockLeft: days left rest on usage, stock and orders
    // on the way, never on the store's offer or the category.
    offers: new Map(),
    openOrders: await loadOpenOrders(sb, organizationId, { includeArrivals: true }),
    categories: new Map(),
    now: input.now,
    only: { productKey: record.productKey },
  });
  return (
    earliestDatedPlanByProduct(plans.values()).get(record.productKey)?.evidence.daysLeft ?? null
  );
}

async function loadVendorLeadDays(
  sb: Sb,
  organizationId: string,
  vendorIds: string[],
): Promise<Map<string, number>> {
  const batches: string[][] = [];
  for (let i = 0; i < vendorIds.length; i += VENDOR_READ_BATCH) {
    batches.push(vendorIds.slice(i, i + VENDOR_READ_BATCH));
  }
  const pages = await Promise.all(
    batches.map((ids) =>
      sb
        .from('vendors')
        .select('id, default_lead_days')
        .eq('organization_id', organizationId)
        .in('id', ids),
    ),
  );
  const leadDays = new Map<string, number>();
  for (const { data, error } of pages) {
    if (error) throw new Error(error.message);
    for (const v of data ?? []) leadDays.set(v.id, v.default_lead_days);
  }
  return leadDays;
}
