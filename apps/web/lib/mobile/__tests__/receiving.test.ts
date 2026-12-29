import { describe, expect, it } from 'vitest';
import {
  buildMobileReceiving,
  buildMobileReceivingDeliveryDetail,
  buildMobileReceivingStockDetail,
} from '../receiving';

describe('buildMobileReceiving', () => {
  it('preserves nullable expectations and only serializes real receiving data', () => {
    const result = buildMobileReceiving({
      deliveries: [
        {
          recId: 'rec-1',
          inventoryItemId: 'item-1',
          name: 'Nitrile gloves',
          expectedQty: null,
          category: 'PPE',
        },
      ],
      receivingStock: [
        {
          id: 'stock-1',
          name: 'Soap',
          quantityOnHand: 7,
          category: null,
          canPlace: true,
        },
      ],
      rooms: [{ id: 'room-1', name: 'Supply', buildingName: 'Harbor House' }],
      receivingRoom: { id: 'receiving-1', name: 'Receiving' },
    });

    expect(result).toEqual({
      deliveries: [
        {
          id: 'rec-1',
          inventoryItemId: 'item-1',
          productName: 'Nitrile gloves',
          expectedQuantity: null,
          category: 'PPE',
        },
      ],
      receivingStock: [
        {
          id: 'stock-1',
          productName: 'Soap',
          quantityOnHand: 7,
          category: null,
          canPlace: true,
        },
      ],
      destinations: [{ id: 'room-1', roomName: 'Supply', buildingName: 'Harbor House' }],
      receivingRoom: { id: 'receiving-1', name: 'Receiving' },
    });
    expect(JSON.stringify(result)).not.toMatch(/purchase.?order|vendor|unit.?price/i);
  });
});

describe('mobile receiving detail builders', () => {
  it('serializes an exact awaiting-receipt delivery without list context', () => {
    expect(
      buildMobileReceivingDeliveryDetail({
        recId: 'rec-51',
        inventoryItemId: 'item-51',
        name: 'Adult briefs',
        expectedQty: 18,
        category: null,
      }),
    ).toEqual({
      kind: 'delivery',
      delivery: {
        id: 'rec-51',
        inventoryItemId: 'item-51',
        productName: 'Adult briefs',
        expectedQuantity: 18,
        category: null,
      },
    });
  });

  it('returns the exact receiving stock item with placement context', () => {
    const page = buildMobileReceiving({
      deliveries: [],
      receivingStock: [
        {
          id: 'stock-8',
          name: 'Soap',
          quantityOnHand: 7,
          category: 'Hygiene',
          canPlace: true,
        },
      ],
      rooms: [{ id: 'room-1', name: 'Supply', buildingName: 'Harbor House' }],
      receivingRoom: { id: 'receiving-1', name: 'Receiving' },
    });

    expect(buildMobileReceivingStockDetail(page, 'stock-8')).toEqual({
      kind: 'stock',
      stock: {
        id: 'stock-8',
        productName: 'Soap',
        quantityOnHand: 7,
        category: 'Hygiene',
        canPlace: true,
      },
      receivingRoom: { id: 'receiving-1', name: 'Receiving' },
      destinations: [{ id: 'room-1', roomName: 'Supply', buildingName: 'Harbor House' }],
    });
  });

  it('does not manufacture a stock detail for a missing item', () => {
    const page = buildMobileReceiving({
      deliveries: [],
      receivingStock: [],
      rooms: [],
      receivingRoom: { id: 'receiving-1', name: 'Receiving' },
    });

    expect(buildMobileReceivingStockDetail(page, 'missing')).toBeNull();
  });
});
