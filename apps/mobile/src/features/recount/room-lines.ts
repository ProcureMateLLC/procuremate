import { loadInventory as loadInventoryPage } from '../../lib/api/inventory';
import { dedupeInventoryItems } from '../inventory/presentation';

export type RecountLine = Readonly<{
  id: string;
  name: string;
  quantityOnHand: number;
  unit?: string;
}>;

/** The largest page `/api/mobile/inventory` serves (`limit` is clamped to 100). */
const ROOM_PAGE_LIMIT = 100;

/**
 * Every live item in a room, all pages followed before anything renders — a
 * room is counted whole or not at all, so a half-loaded list is never shown
 * as if it were the shelf. A failed page fails the load rather than trimming
 * the room.
 */
export async function loadRoomLines(
  roomId: string,
  {
    loadInventory = loadInventoryPage,
    signal,
  }: Readonly<{ loadInventory?: typeof loadInventoryPage; signal?: AbortSignal }> = {},
): Promise<RecountLine[]> {
  const pages = [];
  let cursor: string | undefined;
  do {
    const page = await loadInventory({ room: roomId, limit: ROOM_PAGE_LIMIT, cursor }, { signal });
    pages.push(page);
    cursor = page.nextCursor ?? undefined;
  } while (cursor !== undefined);
  return dedupeInventoryItems(pages.flatMap((page) => page.items)).map((item) => ({
    id: item.id,
    name: item.displayName,
    quantityOnHand: item.quantityOnHand,
    unit: item.unit ?? 'each',
  }));
}
