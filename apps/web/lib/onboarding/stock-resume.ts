import { isReservedRoomName } from '@/lib/locations/reserved';

/**
 * "Rooms still to stock" (PM-639): the rooms that have no items yet, so a person who
 * skipped a room during setup ("I'll do this later") finds it again on Home. Derived
 * from what is stored (rooms and their active items); nothing remembers the skip.
 * Pure — the dashboard passes in rooms, buildings and which rooms already hold items.
 */

/** Rows shown on Home before "See all in Locations". */
export const STOCK_RESUME_LIMIT = 5;

export interface StockResumeRow {
  roomId: string;
  roomName: string;
  buildingName: string | null;
  /** A live-view camera is assigned here, but it has no item list to match yet. */
  hasCamera: boolean;
  /** The room page with its add-from-photo panel open. */
  href: string;
}

export interface StockResume {
  /** Up to STOCK_RESUME_LIMIT rooms, by building then the rooms' own order. */
  rows: StockResumeRow[];
  /** Every room still to stock, including those past the limit. */
  total: number;
  /** More than one building, so a room name alone could be ambiguous. */
  showBuilding: boolean;
}

export function buildStockResume({
  rooms,
  buildings,
  stockedRoomIds,
  cameraRoomIds,
}: {
  /** In the rooms' own order (sort order, then name). */
  rooms: readonly { id: string; name: string; buildingId: string | null }[];
  /** In building order. */
  buildings: readonly { id: string; name: string }[];
  /** Rooms with at least one active item. */
  stockedRoomIds: ReadonlySet<string>;
  /** Rooms with a camera Home shows a live view for. */
  cameraRoomIds: ReadonlySet<string>;
}): StockResume {
  const buildingOrder = new Map(buildings.map((b, i) => [b.id, i] as const));
  const buildingNames = new Map(buildings.map((b) => [b.id, b.name] as const));
  const rank = (buildingId: string | null) =>
    (buildingId === null ? undefined : buildingOrder.get(buildingId)) ?? buildings.length;

  const waiting = rooms
    .map((room, position) => ({ room, position }))
    .filter(({ room }) => !isReservedRoomName(room.name) && !stockedRoomIds.has(room.id))
    .sort((a, b) => rank(a.room.buildingId) - rank(b.room.buildingId) || a.position - b.position);

  return {
    rows: waiting.slice(0, STOCK_RESUME_LIMIT).map(({ room }) => ({
      roomId: room.id,
      roomName: room.name,
      buildingName: room.buildingId === null ? null : (buildingNames.get(room.buildingId) ?? null),
      hasCamera: cameraRoomIds.has(room.id),
      href: `/locations/${room.id}?action=snap`,
    })),
    total: waiting.length,
    showBuilding: buildings.length > 1,
  };
}
