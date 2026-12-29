import { buildPosShadowReview } from '@/lib/pos/normalize';
import type { PosObservation } from '@/lib/pos/contracts';
import type { InventoryChangeRow } from './consumption';

/** Reuse C08 revision/identity rules. A recount changes stock authority, not a sale. */
export function buildPosConsumption(observations: readonly PosObservation[]): InventoryChangeRow[] {
  const history = observations.map((observation) => ({
    ...observation,
    snapshot: {
      ...observation.snapshot,
      lines: observation.snapshot.lines.map((line) => ({ ...line, authority: null })),
    },
  }));
  const byId = new Map(history.map((observation) => [observation.id, observation]));
  const net = new Map<string, { quantity: bigint; row: InventoryChangeRow }>();
  for (const demand of buildPosShadowReview(history).demand) {
    const observation = byId.get(demand.observationId)!;
    const key = JSON.stringify([
      observation.provider,
      observation.connectionId,
      observation.snapshot.objectId,
      demand.inventoryItemId,
      demand.unit,
    ]);
    const fact = net.get(key) ?? {
      quantity: 0n,
      row: {
        id: key,
        inventory_item_id: demand.inventoryItemId,
        quantity_delta: 0,
        source: 'sale',
        transfer_id: null,
        created_at: observation.ingestedAt,
        source_effective_at: demand.occurredAt,
        source_business_date: demand.businessDate,
        is_historical: true,
        consumption_subtype: 'sale',
        consumption_eligible: true,
        // Processing a page proves neither complete coverage nor observed zero days.
        consumption_context: null,
      },
    };
    fact.quantity += BigInt(demand.quantityDelta);
    net.set(key, fact);
  }
  // Reductions/voids revise the original fact, never become a second removal or
  // a physical return. Unsupported amounts are held instead of rounded.
  return [...net.values()]
    .filter(({ quantity }) => quantity > 0n && quantity <= BigInt(Number.MAX_SAFE_INTEGER))
    .map(({ quantity, row }) => ({ ...row, quantity_delta: -Number(quantity) }));
}
