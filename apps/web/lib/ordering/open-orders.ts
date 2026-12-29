import type { IncomingReceipt } from '@/lib/buy-agent/reorder-by';

/** Read model only. Provider placement and physical receiving keep their own lifecycles. */
export interface OpenOrder extends IncomingReceipt {
  inventoryItemId: string;
  evidenceIds?: string[];
  qualification?: 'unknown_eta' | 'partial_receipt' | 'quantity_conflict';
}

export interface IncomingRecommendation {
  id: string;
  inventory_item_id: string;
  status: string;
  expected_qty: number | null;
  received_qty: number | null;
  received_at: string | null;
  cancelled_at: string | null;
}

export interface IncomingOrderLine {
  id: string;
  retailer_order_id: string;
  recommendation_id: string | null;
  inventory_item_id: string;
  quantity: number;
  pack_size: number;
  estimated_delivery: string | null;
  orderStatus: string;
}

const validUnits = (n: number | null): n is number =>
  n !== null && Number.isSafeInteger(n) && n >= 0;

export function buildOpenOrders(
  recommendations: readonly IncomingRecommendation[],
  lines: readonly IncomingOrderLine[],
): OpenOrder[] {
  const byRecommendation = new Map<string, IncomingOrderLine[]>();
  const seen = new Set<string>();
  for (const line of lines) {
    if (!line.recommendation_id || seen.has(line.id)) continue;
    seen.add(line.id);
    const group = byRecommendation.get(line.recommendation_id) ?? [];
    group.push(line);
    byRecommendation.set(line.recommendation_id, group);
  }
  const result: OpenOrder[] = [];
  for (const rec of recommendations) {
    if (
      (rec.status !== 'purchased' && rec.status !== 'awaiting_receipt') ||
      rec.received_at ||
      rec.cancelled_at
    )
      continue;
    const related = byRecommendation.get(rec.id) ?? [];
    // Failed attempts do not manufacture incoming stock. A manual purchase has no order lines.
    const confirmed = related.filter((l) => l.orderStatus === 'placed');
    if (related.length > 0 && confirmed.length === 0) continue;
    const received = rec.received_qty ?? 0;
    const remaining =
      validUnits(rec.expected_qty) && validUnits(received)
        ? Math.max(0, rec.expected_qty - received)
        : null;
    if (remaining === 0) continue;
    const base = {
      inventoryItemId: rec.inventory_item_id,
      status: rec.status,
      evidenceIds: [rec.id],
    } as const;
    const lineUnits = (line: IncomingOrderLine) =>
      validUnits(line.quantity) &&
      validUnits(line.pack_size) &&
      line.pack_size > 0 &&
      Number.isSafeInteger(line.quantity * line.pack_size)
        ? line.quantity * line.pack_size
        : null;
    const fulfilledOrCancelled = related.filter((l) =>
      ['placed', 'cancelled'].includes(l.orderStatus),
    );
    const total = fulfilledOrCancelled.reduce<number | null>((sum, l) => {
      const units = lineUnits(l);
      return sum !== null && units !== null && Number.isSafeInteger(sum + units)
        ? sum + units
        : null;
    }, 0);
    const consistent =
      confirmed.every((l) => l.inventory_item_id === rec.inventory_item_id) &&
      (rec.expected_qty === null || rec.expected_qty === total) &&
      total !== null;
    if (confirmed.length === 0 || received !== 0 || !consistent) {
      result.push({
        ...base,
        evidenceIds: [rec.id, ...confirmed.map((l) => l.id)],
        id: `rec:${rec.id}`,
        expectedQty: consistent || confirmed.length === 0 ? remaining : null,
        arrivalAt: null,
        qualification:
          received !== 0
            ? 'partial_receipt'
            : !consistent && confirmed.length > 0
              ? 'quantity_conflict'
              : 'unknown_eta',
      });
      continue;
    }
    for (const line of confirmed) {
      result.push({
        ...base,
        id: `line:${line.id}`,
        expectedQty: lineUnits(line),
        arrivalAt: line.estimated_delivery,
        evidenceIds: [rec.id, line.retailer_order_id, line.id],
      });
    }
  }
  return result;
}
