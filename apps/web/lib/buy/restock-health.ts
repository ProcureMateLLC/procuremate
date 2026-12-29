import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';
import type { StockDiscrepancy } from '@/lib/inventory/stock-discrepancies';
import type { ReorderBoard } from './reorder-board';
import {
  describeReorderBy,
  earliestDatedPlanByProduct,
  reorderByKey,
  type ReorderByPlan,
  type ReorderByView,
} from '@/lib/buy-agent/reorder-by';

export interface RestockStockView {
  onHand: number | null;
  needsVerification: boolean;
  /** Affected stock row, which may differ from the shopping card's representative row. */
  itemId: string;
}

export interface RestockHealth {
  productCount: number | null;
  measuredCount: number | null;
  countChecks: { itemId: string; name: string }[];
  missingTargets: { itemId: string; name: string }[];
  limitedHistoryCount: number;
  plansUnavailable: boolean;
  fullyStocked: boolean;
  moveCount: number;
}

// The shared reader uses an explicit null override only when the stored count is unknown.
const recordedCount = (record: ProductRoomRecord) =>
  record.recordedOnHand === undefined ? record.onhand : record.recordedOnHand;

/** Presentation of the existing engine and P11 evidence, never a second stock or date engine. */
export function buildRestockHealth(input: {
  records: ProductRoomRecord[];
  inventoryCount: number;
  board: ReorderBoard;
  plans: Map<string, ReorderByPlan> | null;
  countHealth: Map<string, StockDiscrepancy> | null;
}): {
  summary: RestockHealth;
  products: Map<string, { stock: RestockStockView; reorderBy: ReorderByView | null }>;
} {
  const groups = new Map<string, ProductRoomRecord[]>();
  for (const record of input.records) {
    const group = groups.get(record.productKey) ?? [];
    group.push(record);
    groups.set(record.productKey, group);
  }
  const plans = input.plans ?? new Map<string, ReorderByPlan>();
  const earliest = earliestDatedPlanByProduct(plans.values());
  const moves = new Set(
    input.board.rebalances.map((r) => reorderByKey(r.buildingId, r.productKey)),
  );
  const summary: RestockHealth = {
    productCount: groups.size,
    measuredCount: 0,
    countChecks: [],
    missingTargets: [],
    limitedHistoryCount: 0,
    plansUnavailable:
      input.plans === null ||
      input.countHealth === null ||
      input.records.length !== input.inventoryCount,
    fullyStocked: false,
    moveCount: new Set(input.board.rebalances.map((r) => r.productKey)).size,
  };
  const products = new Map<string, { stock: RestockStockView; reorderBy: ReorderByView | null }>();
  for (const [key, records] of groups) {
    const keys = [...new Set(records.map((r) => reorderByKey(r.buildingId, r.productKey)))];
    const productPlans = keys.flatMap((k) => (plans.has(k) ? [plans.get(k)!] : []));
    const missingPlan = keys.some((k) => !moves.has(k) && !plans.has(k));
    summary.plansUnavailable ||= missingPlan;
    const unknownCount = records.some(
      (r) => recordedCount(r) === null || !Number.isFinite(recordedCount(r)),
    );
    const affected = records.filter((r) => {
      const plan = plans.get(reorderByKey(r.buildingId, r.productKey));
      const discrepancy = input.countHealth?.get(r.itemId);
      return (
        r.stockNeedsVerification === true ||
        recordedCount(r) === null ||
        !Number.isFinite(recordedCount(r)) ||
        (recordedCount(r) ?? 0) < 0 ||
        r.buildingResolved === false ||
        plan?.evidence.stockNeedsVerification === true ||
        (discrepancy && discrepancy.kind !== 'recount_differed')
      );
    });
    summary.countChecks.push(
      ...affected.map((r) => ({ itemId: r.itemId, name: `${r.productName} · ${r.roomName}` })),
    );
    const noTargets = records.filter(
      (r) => !r.parExplicit || !Number.isFinite(r.par) || r.par <= 0,
    );
    summary.missingTargets.push(
      ...noTargets.map((r) => ({ itemId: r.itemId, name: `${r.productName} · ${r.roomName}` })),
    );
    if (!noTargets.length) summary.measuredCount = (summary.measuredCount ?? 0) + 1;
    if (
      productPlans.some(
        (p) => p.status === 'insufficient_history' && !p.evidence.stockNeedsVerification,
      )
    )
      summary.limitedHistoryCount++;
    // Do not let a dated building hide a second building with uncertain counts/history.
    const selected =
      productPlans.find((p) => p.evidence.stockNeedsVerification) ??
      productPlans.find((p) => p.status === 'insufficient_history') ??
      earliest.get(key);
    products.set(key, {
      stock: {
        onHand:
          unknownCount || input.records.length !== input.inventoryCount
            ? null
            : records.reduce((sum, r) => sum + recordedCount(r)!, 0),
        needsVerification:
          affected.length > 0 ||
          missingPlan ||
          input.plans === null ||
          input.countHealth === null ||
          input.records.length !== input.inventoryCount,
        itemId: affected[0]?.itemId ?? records[0]!.itemId,
      },
      reorderBy:
        selected &&
        !missingPlan &&
        input.countHealth !== null &&
        input.records.length === input.inventoryCount &&
        (!affected.length || selected.status === 'insufficient_history')
          ? describeReorderBy(selected)
          : null,
    });
  }
  summary.fullyStocked =
    groups.size > 0 &&
    !summary.plansUnavailable &&
    !summary.countChecks.length &&
    !summary.missingTargets.length &&
    !input.board.buys.length &&
    !input.board.rebalances.length;
  if (input.records.length !== input.inventoryCount) {
    summary.productCount = null;
    summary.measuredCount = null;
  }
  return { summary, products };
}
