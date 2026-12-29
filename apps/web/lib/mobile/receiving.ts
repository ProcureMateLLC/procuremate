import type { MobileReceivingDetail, MobileReceivingPage } from '@procuremate/shared-types';
import type { DeliveryToCheckIn, loadReceivingData } from '@/lib/receiving/deliveries-load';

type ReceivingData = Awaited<ReturnType<typeof loadReceivingData>>;

function buildMobileReceivingDelivery(delivery: DeliveryToCheckIn) {
  return {
    id: delivery.recId,
    inventoryItemId: delivery.inventoryItemId,
    productName: delivery.name,
    expectedQuantity: delivery.expectedQty,
    category: delivery.category,
  };
}

export function buildMobileReceiving(input: ReceivingData): MobileReceivingPage {
  return {
    deliveries: input.deliveries.map(buildMobileReceivingDelivery),
    receivingStock: input.receivingStock.map((item) => ({
      id: item.id,
      productName: item.name,
      quantityOnHand: item.quantityOnHand,
      category: item.category,
      canPlace: item.canPlace,
    })),
    destinations: input.rooms.map((room) => ({
      id: room.id,
      roomName: room.name,
      buildingName: room.buildingName,
    })),
    receivingRoom: input.receivingRoom,
  };
}

export function buildMobileReceivingDeliveryDetail(
  delivery: DeliveryToCheckIn,
): MobileReceivingDetail {
  return { kind: 'delivery', delivery: buildMobileReceivingDelivery(delivery) };
}

export function buildMobileReceivingStockDetail(
  page: MobileReceivingPage,
  stockId: string,
): MobileReceivingDetail | null {
  const stock = page.receivingStock.find((item) => item.id === stockId);
  if (!stock) return null;
  if (!page.receivingRoom) {
    throw new Error('Receiving stock exists without a receiving room');
  }
  return {
    kind: 'stock',
    stock,
    receivingRoom: page.receivingRoom,
    destinations: page.destinations,
  };
}
