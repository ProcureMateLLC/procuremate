/**
 * Pure grouping for the dashboard QR room picker. Takes the room + building
 * reads and returns buildings each carrying their real supply rooms. The
 * reserved rooms (Unassigned, Receiving) are dropped — you don't hang a QR code
 * on a holding area, and the QR route refuses to create one for them, so the
 * picker and "Print all" must never offer one — as are buildings left with no
 * rooms. Input order is preserved — callers pass already-sorted
 * `listLocations` / `listBuildings` output.
 */
import { reservedRoomKind } from './reserved';

export interface RoomForPicker {
  id: string;
  name: string;
  buildingId: string | null;
}
export interface BuildingForPicker {
  id: string;
  name: string;
}
export interface PickerBuilding {
  id: string;
  name: string;
  rooms: { id: string; name: string }[];
}

export function groupRoomsForPicker(
  rooms: RoomForPicker[],
  buildings: BuildingForPicker[],
): PickerBuilding[] {
  return buildings
    .map((b) => ({
      id: b.id,
      name: b.name,
      rooms: rooms
        .filter((r) => r.buildingId === b.id && reservedRoomKind(r.name) === null)
        .map((r) => ({ id: r.id, name: r.name })),
    }))
    .filter((b) => b.rooms.length > 0);
}
