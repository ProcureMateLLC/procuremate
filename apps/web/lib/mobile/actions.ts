import type { MobileActions, MobileBuyAction, MobileOrderStatus } from '@procuremate/shared-types';
import type { BuyBoardResult } from '@/lib/buy/board-load';
import type { ReorderBoard } from '@/lib/buy/reorder-board';
import { safeHttpUrl } from '@/lib/buy/safe-url';
import { buildUnifiedFeed, type UnifiedCard } from '@/lib/buy/unified-board';
import {
  lifecycleActions,
  orderBucket,
  type OrderLifecycleStatus,
} from '@/lib/buy/order-lifecycle';
import type { ActiveRecRow, PastOrderRow } from '@/lib/recommendations/reads';

interface MobileActionsInput {
  buyBoard: BuyBoardResult;
  reorder: ReorderBoard;
  orders: PastOrderRow[];
  authorization?: {
    canDecideRecommendations: boolean;
    canManageOrderLifecycle: boolean;
  };
  providerOrderedRecommendationIds?: ReadonlySet<string>;
}

function canonicalItemId(card: UnifiedCard['card']): string | null {
  return card.canonicalKey.startsWith('item:') || card.canonicalKey.startsWith('name:')
    ? null
    : card.canonicalKey;
}

function mobileOffer(
  unified: UnifiedCard,
  recsById: Map<string, ActiveRecRow>,
): MobileBuyAction['offer'] {
  const { card } = unified;
  if (card.state === 'savings' && card.recId) {
    const rec = recsById.get(card.recId);
    const vendorName = rec?.suggested_vendor?.name;
    if (!rec || !vendorName) return null;
    return {
      vendorName,
      unitPrice: rec.suggested_unit_price,
      landedCost: rec.suggested_landed_cost,
      estimatedAnnualSavings: rec.est_annual_savings,
      sourceUrl: safeHttpUrl(rec.source_url),
    };
  }

  if (card.found) {
    return {
      vendorName: card.found.vendorName,
      unitPrice: card.found.unitPrice,
      landedCost: card.found.landedCost,
      estimatedAnnualSavings: card.estAnnualSavings,
      sourceUrl: safeHttpUrl(card.found.sourceUrl),
    };
  }

  return null;
}

function scopeKey(buildingId: string, productKey: string): string {
  return `${buildingId}\u0000${productKey}`;
}

function mobileOrderStatus(status: OrderLifecycleStatus): MobileOrderStatus {
  if (orderBucket(status) === null) {
    throw new Error('Past orders returned a non-order lifecycle status');
  }
  return status as MobileOrderStatus;
}

/** Project the existing Buy, reorder, and order sources into the mobile contract. */
export function buildMobileActions(input: MobileActionsInput): MobileActions {
  const authorization = input.authorization ?? {
    canDecideRecommendations: false,
    canManageOrderLifecycle: false,
  };
  const providerOrderedRecommendationIds =
    input.providerOrderedRecommendationIds ?? new Set<string>();
  const buyScopes = new Set(
    input.reorder.buys.map((line) => scopeKey(line.buildingId, line.productKey)),
  );
  if (
    input.reorder.rebalances.some((line) =>
      buyScopes.has(scopeKey(line.buildingId, line.productKey)),
    )
  ) {
    throw new Error('Reorder board returned conflicting Buy and Move decisions');
  }

  const feed = buildUnifiedFeed({
    cards: input.buyBoard.cards,
    recsById: input.buyBoard.recsById,
    reorder: input.reorder,
  });

  return {
    buys: feed.cards.flatMap((unified) =>
      (unified.restock?.buys ?? []).map((line) => ({
        id: `${line.buildingId}:${line.productKey}`,
        canonicalItemId: canonicalItemId(unified.card),
        inventoryItemId: unified.card.itemId,
        recommendationId: unified.card.recId,
        productName: line.productName,
        buildingName: line.buildingName,
        onHand: line.locOnhand,
        par: line.locPar,
        buyQuantity: line.buyQty,
        urgency: unified.effectiveUrgency,
        offer: mobileOffer(unified, input.buyBoard.recsById),
        allowedActions: recommendationActions(
          unified.card.recId,
          input.buyBoard.recsById,
          authorization.canDecideRecommendations,
        ),
      })),
    ),
    moves: input.reorder.rebalances.flatMap((line) =>
      line.moves.flatMap((move) =>
        move.fromItemId
          ? [
              {
                id: `${line.buildingId}:${line.productKey}:${move.fromItemId}:${move.toRoomId}`,
                productName: line.productName,
                buildingName: line.buildingName,
                fromItemId: move.fromItemId,
                fromRoomName: move.fromRoomName,
                toRoomId: move.toRoomId,
                toRoomName: move.toRoomName,
                quantity: move.quantity,
              },
            ]
          : [],
      ),
    ),
    orders: input.orders.map((order) => ({
      id: order.id,
      productName: order.inventory_items?.display_name ?? '—',
      vendorName: order.suggested_vendor?.name ?? null,
      status: mobileOrderStatus(order.status),
      expectedQuantity: order.expected_qty,
      receivedQuantity: order.received_qty,
      updatedAt: order.updated_at,
      allowedActions:
        authorization.canManageOrderLifecycle &&
        !providerOrderedRecommendationIds.has(order.id) &&
        lifecycleActions(order.status).includes('mark-purchased')
          ? ['mark-purchased']
          : [],
    })),
  };
}

function recommendationActions(
  recommendationId: string | null,
  recsById: Map<string, ActiveRecRow>,
  canDecide: boolean,
): MobileBuyAction['allowedActions'] {
  if (!canDecide || recommendationId === null) return [];
  const recommendation = recsById.get(recommendationId);
  if (!recommendation) return [];
  return recommendation.status === 'active' ? ['approve', 'dismiss'] : ['dismiss'];
}
