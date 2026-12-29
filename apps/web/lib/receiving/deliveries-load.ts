// Data for the Receiving page: (1) awaiting-receipt orders to check in,
// (2) stock sitting in the Receiving room to place, (3) the rooms a user can
// place into. IO only — the page passes these as plain props to client bits.
import type { SupabaseClient } from '@supabase/supabase-js';
import { reservedRoomKind } from '@/lib/locations/reserved';
import { readOrderedSelection } from '@/lib/inventory/selected-product';

export interface DeliveryToCheckIn {
  recId: string;
  inventoryItemId: string;
  name: string;
  expectedQty: number | null;
  category: string | null;
  selectedDescription?: string;
}
export interface ReceivingStockItem {
  id: string;
  name: string;
  quantityOnHand: number;
  category: string | null;
  canPlace: boolean;
}
export interface PlaceRoomOption {
  id: string;
  name: string;
  buildingName: string;
}

interface RoomRow {
  id: string;
  name: string | null;
  location_id: string | null;
}
interface StockRow {
  id: string;
  display_name: string | null;
  quantity_on_hand: number | null;
  category: string | null;
  canonical_item_id: string | null;
}

export async function loadReceivingData(
  sb: SupabaseClient,
  orgId: string,
): Promise<{
  deliveries: DeliveryToCheckIn[];
  receivingStock: ReceivingStockItem[];
  rooms: PlaceRoomOption[];
  receivingRoom: { id: string; name: string } | null;
}> {
  // The rooms query used to pull `inventory_items(...)` for every room — the
  // whole org's inventory — to render a placement list that only needs a name and
  // to read stock from ONE room. That was the page's slowness. Rooms now fetch
  // three columns; the Receiving room's stock is a separate scoped read below.
  const [recsRes, roomsRes, buildingsRes] = await Promise.all([
    sb
      .from('recommendations')
      .select(
        'id, inventory_item_id, expected_qty, selected_product, inventory_items(display_name, category)',
      )
      .eq('organization_id', orgId)
      .eq('status', 'awaiting_receipt')
      .order('updated_at', { ascending: false })
      .limit(50),
    sb.from('rooms').select('id, name, location_id').eq('organization_id', orgId),
    sb.from('locations').select('id, name').eq('organization_id', orgId),
  ]);
  if (recsRes.error) throw new Error(recsRes.error.message);
  if (roomsRes.error) throw new Error(roomsRes.error.message);
  if (buildingsRes.error) throw new Error(buildingsRes.error.message);

  const deliveries: DeliveryToCheckIn[] = (recsRes.data ?? []).map((r) => {
    const item = Array.isArray(r.inventory_items) ? r.inventory_items[0] : r.inventory_items;
    const selected = readOrderedSelection(r.selected_product);
    return {
      recId: r.id,
      inventoryItemId: r.inventory_item_id,
      name: selected?.displayName ?? item?.display_name ?? 'Item',
      ...(selected
        ? {
            selectedDescription: `${selected.title} · ${selected.packSize} ${selected.unit} per listing`,
          }
        : {}),
      expectedQty: r.expected_qty,
      category: item?.category ?? null,
    };
  });

  const rows = (roomsRes.data ?? []) as unknown as RoomRow[];
  const buildingNames = new Map<string, string>();
  for (const b of buildingsRes.data ?? []) buildingNames.set(b.id, b.name ?? 'Building');

  const receivingRow = rows.find((r) => (r.name ?? '').trim().toLowerCase() === 'receiving');

  // Only the Receiving room's live stock, and the removed/zero filtering happens
  // in the query rather than after transferring every row. Skipped entirely when
  // there is no Receiving room — nothing to place, nothing to fetch.
  let receivingStock: ReceivingStockItem[] = [];
  if (receivingRow) {
    const stockRes = await sb
      .from('inventory_items')
      .select('id, display_name, quantity_on_hand, category, canonical_item_id')
      .eq('organization_id', orgId)
      .eq('room_id', receivingRow.id)
      .is('removed_at', null)
      .gt('quantity_on_hand', 0);
    if (stockRes.error) throw new Error(stockRes.error.message);
    receivingStock = ((stockRes.data ?? []) as unknown as StockRow[]).map((it) => ({
      id: it.id,
      name: it.display_name ?? 'Item',
      quantityOnHand: it.quantity_on_hand ?? 0,
      category: it.category ?? null,
      canPlace: it.canonical_item_id !== null,
    }));
  }

  const rooms: PlaceRoomOption[] = rows
    .filter((r) => reservedRoomKind(r.name ?? '') === null)
    .map((r) => ({
      id: r.id,
      name: r.name ?? 'Room',
      buildingName: (r.location_id ? buildingNames.get(r.location_id) : undefined) ?? 'Building',
    }))
    .sort((a, b) => a.buildingName.localeCompare(b.buildingName) || a.name.localeCompare(b.name));

  const receivingRoom = receivingRow
    ? { id: receivingRow.id, name: receivingRow.name ?? 'Receiving' }
    : null;

  return { deliveries, receivingStock, rooms, receivingRoom };
}
