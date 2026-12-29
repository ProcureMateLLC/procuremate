import type {
  MobileBuilding,
  MobileLocationsResponse,
  MobileRoom,
} from '@procuremate/shared-types';
import type { BuildingRow } from '@/lib/locations/building-reads';
import type { LocationRollup } from '@/lib/locations/aggregate';
import type { LocationRow } from '@/lib/locations/reads';
import { reservedRoomKind } from '@/lib/locations/reserved';

export interface MobileLocationsInput {
  buildings: BuildingRow[];
  locations: LocationRow[];
  rollups: LocationRollup[];
}

const NO_BUILDING_NAME = 'No building';

export function buildMobileLocations(input: MobileLocationsInput): MobileLocationsResponse {
  const rollups = new Map(input.rollups.map((rollup) => [rollup.locationId, rollup] as const));
  const sortedLocations = [...input.locations].sort(compareLocations);
  const rooms = sortedLocations.map((location) => buildRoom(location, rollups.get(location.id)));
  const roomsByBuilding = new Map<string, MobileRoom[]>();
  const roomsWithoutBuilding: MobileRoom[] = [];

  for (const room of rooms) {
    if (!room.buildingId) {
      roomsWithoutBuilding.push(room);
      continue;
    }
    const grouped = roomsByBuilding.get(room.buildingId) ?? [];
    grouped.push(room);
    roomsByBuilding.set(room.buildingId, grouped);
  }

  const buildings = [...input.buildings].sort(compareBuildings).map((building) =>
    buildBuilding({
      id: building.id,
      name: building.name,
      address: building.address,
      rooms: roomsByBuilding.get(building.id) ?? [],
    }),
  );

  // A non-null room FK should always resolve through the database FK. Preserve
  // malformed legacy rows instead of dropping them if the relation drifts.
  const knownBuildingIds = new Set(input.buildings.map((building) => building.id));
  for (const [buildingId, unmatchedRooms] of roomsByBuilding) {
    if (!knownBuildingIds.has(buildingId)) roomsWithoutBuilding.push(...unmatchedRooms);
  }

  if (roomsWithoutBuilding.length > 0) {
    buildings.push(
      buildBuilding({
        id: null,
        name: NO_BUILDING_NAME,
        address: null,
        rooms: roomsWithoutBuilding.sort(compareMobileRooms),
      }),
    );
  }

  return { buildings };
}

function buildRoom(location: LocationRow, rollup: LocationRollup | undefined): MobileRoom {
  const reservedKind = reservedRoomKind(location.name);
  const criticalCount = rollup?.criticalCount ?? 0;
  const moveCount = rollup?.moveCount ?? 0;
  const lowCount = rollup?.lowCount ?? 0;

  return {
    id: location.id,
    name: location.name,
    buildingId: location.buildingId,
    reservedKind,
    canCapture: reservedKind === null,
    cameraLive: location.cameraLive,
    inventoryCount: rollup?.itemCount ?? 0,
    criticalCount,
    moveCount,
    lowCount,
    attentionCount: criticalCount + moveCount + lowCount,
  };
}

function buildBuilding(input: {
  id: string | null;
  name: string;
  address: string | null;
  rooms: MobileRoom[];
}): MobileBuilding {
  const totals = input.rooms.reduce(
    (sum, room) => ({
      inventoryCount: sum.inventoryCount + room.inventoryCount,
      criticalCount: sum.criticalCount + room.criticalCount,
      moveCount: sum.moveCount + room.moveCount,
      lowCount: sum.lowCount + room.lowCount,
      attentionCount: sum.attentionCount + room.attentionCount,
    }),
    {
      inventoryCount: 0,
      criticalCount: 0,
      moveCount: 0,
      lowCount: 0,
      attentionCount: 0,
    },
  );

  return { ...input, ...totals };
}

function compareBuildings(left: BuildingRow, right: BuildingRow): number {
  return (
    left.sortOrder - right.sortOrder ||
    left.name.localeCompare(right.name) ||
    left.id.localeCompare(right.id)
  );
}

function compareLocations(left: LocationRow, right: LocationRow): number {
  const reservedOrder =
    Number(reservedRoomKind(left.name) !== null) - Number(reservedRoomKind(right.name) !== null);
  return (
    reservedOrder ||
    left.sortOrder - right.sortOrder ||
    left.name.localeCompare(right.name) ||
    left.id.localeCompare(right.id)
  );
}

function compareMobileRooms(left: MobileRoom, right: MobileRoom): number {
  const reservedOrder = Number(left.reservedKind !== null) - Number(right.reservedKind !== null);
  return reservedOrder || left.name.localeCompare(right.name) || left.id.localeCompare(right.id);
}
