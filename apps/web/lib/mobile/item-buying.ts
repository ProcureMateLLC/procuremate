import {
  toCents,
  type MobileItemBuying,
  type MobileStoreComparison,
} from '@procuremate/shared-types';
import { describeVsUsual, type PriceMetrics } from '@/lib/buy-agent/price-metrics';
import { describeReorderBy, type ReorderByPlan } from '@/lib/buy-agent/reorder-by';
import type { StoreComparison } from '@/lib/buy/compare-stores-model';
import { packsForUnits } from '@/lib/buy/pack';
import { safeHttpUrl } from '@/lib/buy/safe-url';
import { pluralizeUnit } from '@/lib/inventory/units';
import type { ItemIntelligenceV1 } from '@/lib/inventory/item-intelligence';
import { describeItemIntelligence } from '@/lib/inventory/item-intelligence-view';
import { retailerLabel } from '@/lib/ordering/retailer';
import { describePriceDate } from '@/lib/pricing/price-freshness';
import { WATCH_SCHEDULE_LINE, checkCostLine } from '@/lib/pricing/price-watch';
import type { WatchedStoresView } from '@/lib/pricing/watched-stores-load';

/**
 * The buying half of the phone's item detail, and its Compare stores (PM-538,
 * PM-539, PM-540). Pure: the same price metrics, buy-timing report, reorder-by
 * plan, store list and store comparison the web item page and modal read come
 * in, and their words come out — built by the web's own describers, so the
 * phone can never word a fact differently from the web.
 */

export function buildMobileItemBuying(input: {
  /** The item's unit ("box"), for the reorder evidence. */
  unit: string | null;
  metrics: PriceMetrics;
  /** Null when an internal move fixes the item (the engine's call). */
  reorderBy: ReorderByPlan | null;
  /** C09 read for an exact product; uses existing rows without extending the wire. */
  intelligence?: ItemIntelligenceV1 | null;
  stores: WatchedStoresView;
  /** The viewer may change the watched set. */
  canWatch: boolean;
  /** The clock, as ISO. */
  now: string;
}): MobileItemBuying {
  const { metrics, reorderBy, stores } = input;
  const unitOf = (n: number) => pluralizeUnit(input.unit, n);
  const view = input.intelligence
    ? describeItemIntelligence(input.intelligence, unitOf)
    : reorderBy
      ? describeReorderBy(reorderBy, unitOf)
      : null;
  // The web card's rule: one observation shows a price but proves nothing, so
  // below two recorded prices the card shows neither a price nor buy-timing
  // advice (which would compare that one price with itself).
  const current = metrics.sampleSize >= 2 ? metrics.current : null;

  return {
    price:
      current == null
        ? null
        : {
            current,
            // The price's date only: this summary cannot know how the store's
            // last check went, so it never says "checked".
            priceDateLabel:
              metrics.currentObservedAt === null
                ? null
                : describePriceDate(metrics.currentObservedAt, input.now),
            vsUsualLabel: describeVsUsual(metrics.pctFromBaseline),
            sampleSize: metrics.sampleSize,
          },
    // C09 owns stock/order timing. A second room-only buy/wait estimate can contradict it.
    timing: null,
    reorderBy: view
      ? {
          headline: view.headline,
          summary: view.summary,
          detail: view.detail,
          rows: view.rows,
          footnote: view.footnote,
          nextAction: view.nextAction,
        }
      : null,
    stores: {
      stores: stores.stores.map((store) => ({
        vendorId: store.vendorId,
        vendorName: store.vendorName,
        unitPrice: store.unitPrice,
        packSize: store.packSize,
        shipping: store.shipping,
        packTotal: store.packTotal,
        watching: store.watching,
        freshness: {
          label: store.freshness.label,
          detail: store.freshness.detail,
          failed: store.freshness.tier === 'failed',
        },
      })),
      hiddenWatchedVendorIds: stores.hiddenWatchedVendorIds,
      canWatch: input.canWatch,
      scheduleLine: WATCH_SCHEDULE_LINE,
      costLine: checkCostLine(stores.checkCostMicros),
    },
  };
}

export function buildMobileStoreComparison(input: {
  productName: string;
  comparison: StoreComparison;
  /**
   * The reorder engine's shortfall for the item's building × product, in units;
   * null when the building is not short. Each store rounds it up to its own packs.
   */
  shortfallUnits: number | null;
  /** The item already has an order on the way (the web Buy board's rule). */
  onTheWay: boolean;
}): MobileStoreComparison {
  return {
    productName: input.productName,
    onTheWay: input.onTheWay,
    offers: input.comparison.rows.map((row) => {
      const productUrl = safeHttpUrl(row.productUrl);
      return {
        vendorId: row.vendorId,
        vendorName: row.vendorName,
        packSize: row.packSize,
        // Whole cents here, so the phone's total is the server's to the cent.
        packPriceCents: toCents(row.packPrice),
        meta: row.meta,
        best: row.isBest,
        tooLate: row.tooLate,
        available: row.available,
        // The order route needs a product page it can open.
        orderable: row.orderable && productUrl !== null,
        retailer: row.retailer,
        retailerLabel: row.retailer ? retailerLabel(row.retailer) : null,
        productUrl,
        suggestedPacks:
          input.shortfallUnits == null ? 1 : packsForUnits(input.shortfallUnits, row.packSize),
      };
    }),
    notes: input.comparison.notes,
  };
}
