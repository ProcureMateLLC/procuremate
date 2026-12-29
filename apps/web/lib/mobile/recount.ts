/**
 * The handheld's recount plan (sub-project C, PM-410). Pure: takes the room
 * list the phone already reads and the per-room count freshness, and returns
 * which rooms to count next and in what order. Nothing here decides a count —
 * every write still goes through `commit_scan_count`; this only suggests.
 *
 * Today's "N rooms need a count" card and the plan itself are built from the
 * SAME input through the SAME functions, so the two surfaces can never
 * disagree about which rooms are suggested.
 */
import type {
  MobileLocationsResponse,
  MobileRecountPlan,
  MobileRecountRoom,
  MobileReservedRoomKind,
} from '@procuremate/shared-types';
import {
  deriveCountFreshness,
  type CountFreshness,
  type CountFreshnessTier,
} from '@/lib/inventory/count-freshness';

export interface MobileRecountRoomInput {
  id: string;
  name: string;
  buildingName: string;
  /** Active inventory rows in the room — `MobileRoom.inventoryCount`. */
  itemCount: number;
  reservedKind: MobileReservedRoomKind;
}

export interface MobileRecountPlanInput {
  rooms: MobileRecountRoomInput[];
  /** Keyed by room id; a room missing here reads as never counted. */
  freshness: Record<string, CountFreshness>;
  generatedAt: string;
}

/** Never → stale → aging → fresh: the rooms most in need of a count come first. */
const TIER_ORDER: Record<CountFreshnessTier, number> = {
  never: 0,
  stale: 1,
  aging: 2,
  fresh: 3,
};

/**
 * A count is suggested when the room has never been counted or its last count
 * is stale — AND there is something stocked there to count. A room with no
 * items stays in the plan (a single-room count of it still shows "Nothing is
 * stocked here yet"), but Today and the Rooms nudge never send anyone to
 * count an empty room.
 */
export function isRecountSuggested(tier: CountFreshnessTier, itemCount: number): boolean {
  return (tier === 'never' || tier === 'stale') && itemCount > 0;
}

/**
 * The rooms of the org from the room list the handheld already reads — one
 * flat row per room with its building's name (the "No building" bucket keeps
 * that label). Reserved rooms are kept here and dropped by the builder, so
 * every caller excludes them by the same rule.
 */
export function recountRoomsFromLocations(
  locations: MobileLocationsResponse,
): MobileRecountRoomInput[] {
  return locations.buildings.flatMap((building) =>
    building.rooms.map((room) => ({
      id: room.id,
      name: room.name,
      buildingName: building.name,
      itemCount: room.inventoryCount,
      reservedKind: room.reservedKind,
    })),
  );
}

function freshnessFor(input: MobileRecountPlanInput, roomId: string): CountFreshness {
  return (
    input.freshness[roomId] ??
    deriveCountFreshness({ lastCountedAt: null, lastCountDrift: null, now: input.generatedAt })
  );
}

function compareRecountRooms(left: MobileRecountRoom, right: MobileRecountRoom): number {
  return (
    TIER_ORDER[left.freshness.tier] - TIER_ORDER[right.freshness.tier] ||
    left.name.localeCompare(right.name) ||
    left.id.localeCompare(right.id)
  );
}

export function buildMobileRecountPlan(input: MobileRecountPlanInput): MobileRecountPlan {
  const rooms = input.rooms
    // Reserved rooms (Unassigned, Receiving) are never counted — the same rule
    // as `canCapture` on the room list.
    .filter((room) => room.reservedKind === null)
    .map((room): MobileRecountRoom => {
      const freshness = freshnessFor(input, room.id);
      return {
        id: room.id,
        name: room.name,
        buildingName: room.buildingName,
        itemCount: room.itemCount,
        lastCountedAt: freshness.lastCountedAt,
        freshness: {
          tier: freshness.tier,
          label: freshness.label,
          sublabel: freshness.sublabel,
        },
        suggested: isRecountSuggested(freshness.tier, room.itemCount),
      };
    })
    .sort(compareRecountRooms);

  return { generatedAt: input.generatedAt, rooms };
}

/** How many rooms the plan suggests — Today's count, derived from the plan itself. */
export function countSuggestedRecountRooms(input: MobileRecountPlanInput): number {
  return buildMobileRecountPlan(input).rooms.filter((room) => room.suggested).length;
}
