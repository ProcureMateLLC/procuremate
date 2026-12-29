import type { SupabaseClient } from '@supabase/supabase-js';
import type { MobileReceivingDetail } from '@procuremate/shared-types';
import { reservedRoomKind } from '@/lib/locations/reserved';
import { readOrderedSelection } from '@/lib/inventory/selected-product';
import { loadReceivingData, type DeliveryToCheckIn } from '@/lib/receiving/deliveries-load';
import {
  buildMobileReceiving,
  buildMobileReceivingDeliveryDetail,
  buildMobileReceivingStockDetail,
} from './receiving';

interface DeliveryRow {
  selected_product?: unknown;
  id: string;
  inventory_item_id: string;
  expected_qty: number | null;
  inventory_items:
    | { display_name: string | null; category: string | null }
    | { display_name: string | null; category: string | null }[]
    | null;
}

interface ReceivingRoomRow {
  id: string;
  name: string | null;
}

function deliveryFromRow(row: DeliveryRow): DeliveryToCheckIn {
  const item = Array.isArray(row.inventory_items) ? row.inventory_items[0] : row.inventory_items;
  return {
    recId: row.id,
    inventoryItemId: row.inventory_item_id,
    name: readOrderedSelection(row.selected_product)?.displayName ?? item?.display_name ?? 'Item',
    expectedQty: row.expected_qty,
    category: item?.category ?? null,
  };
}

export async function loadMobileReceiving(sb: SupabaseClient, organizationId: string) {
  return buildMobileReceiving(await loadReceivingData(sb, organizationId));
}

export async function loadMobileReceivingCount(
  sb: SupabaseClient,
  organizationId: string,
): Promise<number> {
  const [deliveries, rooms] = await Promise.all([
    sb
      .from('recommendations')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', organizationId)
      .eq('status', 'awaiting_receipt'),
    sb.from('rooms').select('id, name').eq('organization_id', organizationId),
  ]);
  if (deliveries.error) throw new Error(deliveries.error.message);
  if (rooms.error) throw new Error(rooms.error.message);

  const receivingRoom = ((rooms.data ?? []) as unknown as ReceivingRoomRow[]).find(
    (room) => reservedRoomKind(room.name ?? '') === 'receiving',
  );
  if (!receivingRoom) return deliveries.count ?? 0;

  const stock = await sb
    .from('inventory_items')
    .select('id', { count: 'exact', head: true })
    .eq('organization_id', organizationId)
    .eq('room_id', receivingRoom.id)
    .is('removed_at', null)
    .gt('quantity_on_hand', 0);
  if (stock.error) throw new Error(stock.error.message);
  return (deliveries.count ?? 0) + (stock.count ?? 0);
}

export async function loadMobileReceivingDetail(
  sb: SupabaseClient,
  organizationId: string,
  id: string,
): Promise<MobileReceivingDetail | null> {
  const { data, error } = await sb
    .from('recommendations')
    .select(
      'id, inventory_item_id, expected_qty, selected_product, inventory_items(display_name, category)',
    )
    .eq('organization_id', organizationId)
    .eq('id', id)
    .eq('status', 'awaiting_receipt')
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (data) {
    return buildMobileReceivingDeliveryDetail(deliveryFromRow(data));
  }

  const page = await loadMobileReceiving(sb, organizationId);
  return buildMobileReceivingStockDetail(page, id);
}
