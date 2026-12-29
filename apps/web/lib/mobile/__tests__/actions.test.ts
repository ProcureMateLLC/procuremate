import { describe, expect, it } from 'vitest';
import { buildMobileActions } from '../actions';
import type { ActiveRecRow, PastOrderRow } from '@/lib/recommendations/reads';

describe('buildMobileActions', () => {
  it('keeps an unpriced shortage visible and moves separate', () => {
    const result = buildMobileActions({
      reorder: {
        buys: [
          {
            productKey: 'name:soap',
            productName: 'Soap',
            buildingId: 'building-1',
            buildingName: 'Main',
            locOnhand: 2,
            locPar: 8,
            buyQty: 6,
            rooms: [],
            putaway: [],
            sources: [],
            coverableByMove: 0,
          },
        ],
        rebalances: [
          {
            productKey: 'gloves',
            productName: 'Gloves',
            buildingId: 'building-1',
            buildingName: 'Main',
            rooms: [],
            moves: [
              {
                fromRoomId: 'room-stock',
                fromRoomName: 'Stock room',
                fromItemId: 'item-stock',
                toRoomId: 'room-clinic',
                toRoomName: 'Clinic',
                quantity: 4,
              },
              {
                fromRoomId: 'room-unknown',
                fromRoomName: 'Unknown source',
                toRoomId: 'room-clinic',
                toRoomName: 'Clinic',
                quantity: 1,
              },
            ],
          },
        ],
      },
      buyBoard: {
        cards: [
          {
            state: 'none',
            canonicalKey: 'item:item-soap',
            itemId: 'item-soap',
            displayName: 'Soap',
            category: null,
            locationCount: 1,
            urgency: 'low',
            estAnnualSavings: null,
            recId: null,
            rec: null,
            found: null,
          },
        ],
        recsById: new Map(),
      },
      orders: [],
    });

    expect(result.buys).toEqual([
      {
        id: 'building-1:name:soap',
        canonicalItemId: null,
        inventoryItemId: 'item-soap',
        recommendationId: null,
        productName: 'Soap',
        buildingName: 'Main',
        onHand: 2,
        par: 8,
        buyQuantity: 6,
        urgency: 'high',
        offer: null,
        allowedActions: [],
      },
    ]);
    expect(result.moves).toEqual([
      {
        id: 'building-1:gloves:item-stock:room-clinic',
        productName: 'Gloves',
        buildingName: 'Main',
        fromItemId: 'item-stock',
        fromRoomName: 'Stock room',
        toRoomId: 'room-clinic',
        toRoomName: 'Clinic',
        quantity: 4,
      },
    ]);
    expect(result.orders).toEqual([]);
  });

  it('carries the real selected savings offer without recalculating urgency', () => {
    const recommendation = {
      id: 'rec-1',
      inventory_item_id: 'item-gloves',
      status: 'active',
      suggested_unit_price: 3.25,
      suggested_landed_cost: 3.75,
      est_annual_savings: 180,
      source_url: 'https://supplier.example/gloves',
      suggested_vendor: { name: 'Supply Co', tier: 1, website: null },
    } as unknown as ActiveRecRow;

    const result = buildMobileActions({
      reorder: {
        buys: [
          {
            productKey: 'canonical-gloves',
            productName: 'Gloves',
            buildingId: 'building-1',
            buildingName: 'Main',
            locOnhand: 0,
            locPar: 10,
            buyQty: 10,
            rooms: [],
            putaway: [],
            sources: [],
            coverableByMove: 0,
          },
        ],
        rebalances: [],
      },
      buyBoard: {
        cards: [
          {
            state: 'savings',
            canonicalKey: 'canonical-gloves',
            itemId: 'item-gloves',
            displayName: 'Gloves',
            category: 'PPE',
            locationCount: 1,
            urgency: 'medium',
            estAnnualSavings: 180,
            recId: 'rec-1',
            rec: {
              id: 'rec-1',
              inventory_item_id: 'item-gloves',
              urgency_level: 'medium',
              suggested_landed_cost: 3.75,
              est_annual_savings: 180,
            },
            found: null,
          },
        ],
        recsById: new Map([['rec-1', recommendation]]),
      },
      orders: [],
    });

    expect(result.buys).toEqual([
      {
        id: 'building-1:canonical-gloves',
        canonicalItemId: 'canonical-gloves',
        inventoryItemId: 'item-gloves',
        recommendationId: 'rec-1',
        productName: 'Gloves',
        buildingName: 'Main',
        onHand: 0,
        par: 10,
        buyQuantity: 10,
        urgency: 'critical',
        offer: {
          vendorName: 'Supply Co',
          unitPrice: 3.25,
          landedCost: 3.75,
          estimatedAnnualSavings: 180,
          sourceUrl: 'https://supplier.example/gloves',
        },
        allowedActions: [],
      },
    ]);
  });

  it('carries the Buy board selected verified price when no savings recommendation exists', () => {
    const result = buildMobileActions({
      reorder: {
        buys: [
          {
            productKey: 'canonical-wipes',
            productName: 'Wipes',
            buildingId: 'building-1',
            buildingName: 'Main',
            locOnhand: 4,
            locPar: 8,
            buyQty: 4,
            rooms: [],
            putaway: [],
            sources: [],
            coverableByMove: 0,
          },
        ],
        rebalances: [],
      },
      buyBoard: {
        cards: [
          {
            state: 'found',
            canonicalKey: 'canonical-wipes',
            itemId: 'item-wipes',
            displayName: 'Wipes',
            category: null,
            locationCount: 1,
            urgency: 'low',
            estAnnualSavings: null,
            recId: null,
            rec: null,
            found: {
              vendorName: 'Warehouse Club',
              unitPrice: 2.5,
              shipping: 4,
              landedCost: 2.75,
              sourceUrl: 'https://warehouse.example/wipes',
            },
          },
        ],
        recsById: new Map(),
      },
      orders: [],
    });

    expect(result.buys[0]?.offer).toEqual({
      vendorName: 'Warehouse Club',
      unitPrice: 2.5,
      landedCost: 2.75,
      estimatedAnnualSavings: null,
      sourceUrl: 'https://warehouse.example/wipes',
    });
    expect(result.buys[0]).toMatchObject({
      inventoryItemId: 'item-wipes',
      recommendationId: null,
    });
  });

  it('serializes every committed order lifecycle status', () => {
    const statuses = [
      'accepted',
      'purchased',
      'awaiting_receipt',
      'received',
      'reconciled',
    ] as const;
    const orders = statuses.map((status, index): PastOrderRow => ({
      id: `order-${index}`,
      inventory_item_id: `item-${index}`,
      status,
      accepted_at: null,
      updated_at: `2026-07-29T12:0${index}:00.000Z`,
      source_url: null,
      current_unit_price: null,
      suggested_unit_price: 4,
      est_annual_savings: null,
      expected_qty: 12,
      received_qty: status === 'received' || status === 'reconciled' ? 12 : null,
      inventory_items: { display_name: `Item ${index}`, category: null },
      suggested_vendor: { name: 'Supply Co', website: null },
    }));

    const result = buildMobileActions({
      reorder: { buys: [], rebalances: [] },
      buyBoard: {
        cards: [],
        recsById: new Map(),
      },
      orders,
    });

    expect(result.orders.map((order) => order.status)).toEqual(statuses);
    expect(result.orders[0]).toEqual({
      id: 'order-0',
      productName: 'Item 0',
      vendorName: 'Supply Co',
      status: 'accepted',
      expectedQuantity: 12,
      receivedQuantity: null,
      updatedAt: '2026-07-29T12:00:00.000Z',
      allowedActions: [],
    });
  });

  it('derives recommendation actions from server grants and fails closed without them', () => {
    const recommendation = {
      id: 'rec-1',
      inventory_item_id: 'item-gloves',
      status: 'active',
      suggested_unit_price: 3.25,
      suggested_landed_cost: 3.75,
      est_annual_savings: 180,
      source_url: null,
      suggested_vendor: { name: 'Supply Co', tier: 1, website: null },
    } as unknown as ActiveRecRow;
    const accepted = {
      id: 'order-accepted',
      inventory_item_id: 'item-gloves',
      status: 'accepted',
      accepted_at: null,
      updated_at: '2026-07-29T12:00:00.000Z',
      source_url: null,
      current_unit_price: null,
      suggested_unit_price: 4,
      est_annual_savings: null,
      expected_qty: 12,
      received_qty: null,
      inventory_items: { display_name: 'Gloves', category: null },
      suggested_vendor: { name: 'Supply Co', website: null },
    } satisfies PastOrderRow;
    const input = {
      reorder: {
        buys: [
          {
            productKey: 'canonical-gloves',
            productName: 'Gloves',
            buildingId: 'building-1',
            buildingName: 'Main',
            locOnhand: 0,
            locPar: 10,
            buyQty: 10,
            rooms: [],
            putaway: [],
            sources: [],
            coverableByMove: 0,
          },
        ],
        rebalances: [],
      },
      buyBoard: {
        cards: [
          {
            state: 'savings' as const,
            canonicalKey: 'canonical-gloves',
            itemId: 'item-gloves',
            displayName: 'Gloves',
            category: null,
            locationCount: 1,
            urgency: 'medium' as const,
            estAnnualSavings: 180,
            recId: 'rec-1',
            rec: {
              id: 'rec-1',
              inventory_item_id: 'item-gloves',
              urgency_level: 'medium' as const,
              suggested_landed_cost: 3.75,
              est_annual_savings: 180,
            },
            found: null,
          },
        ],
        recsById: new Map([['rec-1', recommendation]]),
      },
      orders: [accepted],
      authorization: {
        canDecideRecommendations: true,
        canManageOrderLifecycle: true,
      },
    };

    const allowed = buildMobileActions(input);
    expect(allowed.buys[0]?.allowedActions).toEqual(['approve', 'dismiss']);
    expect(allowed.orders[0]?.allowedActions).toEqual(['mark-purchased']);

    const staff = buildMobileActions({
      ...input,
      authorization: {
        canDecideRecommendations: false,
        canManageOrderLifecycle: false,
      },
    });
    expect(staff.buys[0]?.allowedActions).toEqual([]);
    expect(staff.orders[0]?.allowedActions).toEqual([]);

    const providerOrdered = buildMobileActions({
      ...input,
      providerOrderedRecommendationIds: new Set([accepted.id]),
    });
    expect(providerOrdered.orders[0]?.allowedActions).toEqual([]);
  });

  it('fails closed when one engine scope appears as both Buy and Move', () => {
    expect(() =>
      buildMobileActions({
        reorder: {
          buys: [
            {
              productKey: 'canonical-gloves',
              productName: 'Gloves',
              buildingId: 'building-1',
              buildingName: 'Main',
              locOnhand: 0,
              locPar: 8,
              buyQty: 8,
              rooms: [],
              putaway: [],
              sources: [],
              coverableByMove: 0,
            },
          ],
          rebalances: [
            {
              productKey: 'canonical-gloves',
              productName: 'Gloves',
              buildingId: 'building-1',
              buildingName: 'Main',
              rooms: [],
              moves: [],
            },
          ],
        },
        buyBoard: {
          cards: [
            {
              state: 'none',
              canonicalKey: 'canonical-gloves',
              itemId: 'item-gloves',
              displayName: 'Gloves',
              category: null,
              locationCount: 1,
              urgency: 'low',
              estAnnualSavings: null,
              recId: null,
              rec: null,
              found: null,
            },
          ],
          recsById: new Map(),
        },
        orders: [],
      }),
    ).toThrow('conflicting Buy and Move');
  });

  it('preserves the same product as Buy and Move when the engine scopes differ by building', () => {
    const result = buildMobileActions({
      reorder: {
        buys: [
          {
            productKey: 'canonical-gloves',
            productName: 'Gloves',
            buildingId: 'building-1',
            buildingName: 'Main',
            locOnhand: 0,
            locPar: 8,
            buyQty: 8,
            rooms: [],
            putaway: [],
            sources: [],
            coverableByMove: 0,
          },
        ],
        rebalances: [
          {
            productKey: 'canonical-gloves',
            productName: 'Gloves',
            buildingId: 'building-2',
            buildingName: 'Annex',
            rooms: [],
            moves: [
              {
                fromRoomId: 'room-stock',
                fromRoomName: 'Stock room',
                fromItemId: 'item-stock',
                toRoomId: 'room-clinic',
                toRoomName: 'Clinic',
                quantity: 3,
              },
            ],
          },
        ],
      },
      buyBoard: {
        cards: [
          {
            state: 'none',
            canonicalKey: 'canonical-gloves',
            itemId: 'item-gloves',
            displayName: 'Gloves',
            category: null,
            locationCount: 1,
            urgency: 'low',
            estAnnualSavings: null,
            recId: null,
            rec: null,
            found: null,
          },
        ],
        recsById: new Map(),
      },
      orders: [],
    });

    expect(result.buys).toHaveLength(1);
    expect(result.moves).toHaveLength(1);
    expect(result.buys[0]?.id).toBe('building-1:canonical-gloves');
    expect(result.moves[0]?.id).toBe('building-2:canonical-gloves:item-stock:room-clinic');
  });

  it('never exposes a credential-smuggled vendor URL', () => {
    const result = buildMobileActions({
      reorder: {
        buys: [
          {
            productKey: 'canonical-wipes',
            productName: 'Wipes',
            buildingId: 'building-1',
            buildingName: 'Main',
            locOnhand: 0,
            locPar: 4,
            buyQty: 4,
            rooms: [],
            putaway: [],
            sources: [],
            coverableByMove: 0,
          },
        ],
        rebalances: [],
      },
      buyBoard: {
        cards: [
          {
            state: 'found',
            canonicalKey: 'canonical-wipes',
            itemId: 'item-wipes',
            displayName: 'Wipes',
            category: null,
            locationCount: 1,
            urgency: 'low',
            estAnnualSavings: null,
            recId: null,
            rec: null,
            found: {
              vendorName: 'Warehouse Club',
              unitPrice: 2.5,
              shipping: 0,
              landedCost: 2.5,
              sourceUrl: 'https://trusted.example@evil.example/wipes',
            },
          },
        ],
        recsById: new Map(),
      },
      orders: [],
    });

    expect(result.buys[0]?.offer?.sourceUrl).toBeNull();
  });
});
