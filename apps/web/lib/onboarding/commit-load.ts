/**
 * IO shell for the onboarding commit.
 *
 * The first building and its rooms go through the existing atomic
 * `create_org_with_locations`, which also creates the owner membership,
 * org_settings defaults, and marks onboarding complete. Additional buildings
 * follow through `create_building` / `create_room`.
 *
 * Ordering is load-bearing: those RPCs resolve the org through
 * `current_organization_id()`, which reads `users.organization_id` by
 * `auth.uid()` — a row the first RPC has already committed. The caller's RLS
 * client is therefore sufficient; do NOT reach for the service role here.
 *
 * A failure on an extra building, a failed rename, or a building whose rooms
 * ALL failed to create is reported in `failed`, never thrown: the org already
 * exists and is usable, and the client retries only the remainder. The org
 * itself failing to create IS thrown — nothing else has happened yet, and the
 * caller (the confirm route) maps that through `fromRpcError` for a real
 * message instead of an opaque 500.
 *
 * `create_org_with_locations` returns only the org id — never the ids of the
 * rooms it just created under the first building. A prior version of the
 * confirm route papered over this with a second `GET /api/locations` request
 * once the client got the response back, which raced the very transaction
 * that just committed and regularly won, returning an empty room list (the
 * items/gaps onboarding steps then had nothing to show). Fix: read the first
 * building's rooms back HERE, inside this same request, where "the org that
 * was just created" is unambiguous, and hand every created room back to the
 * caller directly — no second request, no race.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Vertical } from '@procuremate/shared-types';
import { logger } from '@/lib/logger';
import { renameBuilding } from '@/lib/locations/building-writes';
import { isReservedRoomName } from '@/lib/locations/reserved';

type Sb = Pick<SupabaseClient, 'rpc' | 'from'>;

export interface BuildingInput {
  name: string;
  rooms: string[];
}

export interface CommitOrgStructureInput {
  facilityName: string;
  vertical: Vertical;
  verticalSubtype: string;
  optimizationMode: string;
  buildings: BuildingInput[];
}

export interface CreatedRoom {
  id: string;
  name: string;
  /**
   * The building the room is in. Two buildings left without a room both get
   * the same default area name, so the item step shows this beside it.
   * Web-only: the phone's onboarding route strips it from its own payload.
   */
  buildingName: string;
}

interface RoomRow {
  id: string;
  name: string;
}

const FIRST_BUILDING_DEFAULT_NAME = 'Main building';

export interface CommitResult {
  organizationId: string;
  buildingsCreated: number;
  /**
   * Names of buildings the caller cannot treat as fully set up: an extra
   * building that failed to create, the first building if renaming it to the
   * caller's chosen name failed (it still exists as "Main building"), or any
   * building whose rooms ALL failed to create (created but unusable — every
   * other surface assumes a building has at least one room).
   */
  failed: string[];
  /**
   * Every room actually created, across every building, with its real id.
   * The caller (the confirm route) hands these straight back to the client
   * so the item-capture/gap-filling steps never have to re-read them — see
   * the module doc for why that second read was a race, not a retry.
   */
  createdRooms: CreatedRoom[];
}

/**
 * Finds the org's first building (lowest sort order, then oldest) — the one
 * `create_org_with_locations` always creates as "Main building". Shared by
 * the rename path and the room-readback path so there is one lookup, not two.
 */
async function findFirstBuildingId(sb: Sb, orgId: string): Promise<string | null> {
  const { data: mainBuilding, error } = await sb
    .from('locations')
    .select('id')
    .eq('organization_id', orgId)
    .order('sort_order', { ascending: true })
    .order('created_at', { ascending: true })
    .limit(1)
    .maybeSingle();
  if (error || !mainBuilding) return null;
  return mainBuilding.id as string;
}

/**
 * `create_org_with_locations` has no name parameter for the first building —
 * it always creates it as "Main building". Rename it to what the caller
 * actually chose, when that differs. The building already exists and is
 * usable even if the rename fails, so a failure here is reported like any
 * other partial failure, never thrown.
 */
async function renameFirstBuilding(sb: Sb, buildingId: string, name: string): Promise<void> {
  await renameBuilding(sb, buildingId, name);
}

/**
 * Reads back the rooms `create_org_with_locations` just created under the
 * first building. A failure here is logged and reported as no rooms —
 * annoying (the operator lands on the item-capture no-rooms fallback for the
 * first building only) but never fatal: the org and its rooms already exist
 * and are fully usable from Locations.
 */
async function loadFirstBuildingRooms(sb: Sb, buildingId: string): Promise<RoomRow[]> {
  const { data, error } = await sb
    .from('rooms')
    .select('id, name')
    .eq('location_id', buildingId)
    .order('name', { ascending: true });
  if (error || !data) {
    logger.warn('onboarding: could not read back first building rooms', {
      buildingId,
      error: error?.message ?? 'no rows returned',
    });
    return [];
  }
  return data;
}

/**
 * The rooms of a workspace that already exists, for a confirm that arrives
 * after onboarding finished (a retry whose first response was lost). Nothing
 * is created on that path; handing the existing rooms back keeps the person
 * on the item step instead of the no-rooms fallback. System rooms
 * (Unassigned, Receiving) are holding areas, not places to stock, so they are
 * left out. Best-effort like the readback above: a failed read is no rooms.
 */
export async function loadOnboardingRooms(sb: Sb, organizationId: string): Promise<CreatedRoom[]> {
  const { data, error } = await sb
    .from('rooms')
    .select('id, name, locations(name)')
    .eq('organization_id', organizationId)
    .order('name', { ascending: true });
  if (error || !data) {
    logger.warn('onboarding: could not read existing rooms for a repeated confirm', {
      organizationId,
      error: error?.message ?? 'no rows returned',
    });
    return [];
  }
  type Row = RoomRow & { locations: { name: string } | { name: string }[] | null };
  return (data as Row[])
    .filter((room) => !isReservedRoomName(room.name))
    .map((room) => {
      const building = Array.isArray(room.locations) ? room.locations[0] : room.locations;
      return { id: room.id, name: room.name, buildingName: building?.name ?? '' };
    });
}

export async function commitOrgStructure(
  sb: Sb,
  input: CommitOrgStructureInput,
): Promise<CommitResult> {
  const [first, ...rest] = input.buildings;
  if (!first) throw new Error('At least one building is required');

  const { data: orgId, error } = await sb.rpc('create_org_with_locations', {
    p_name: input.facilityName,
    p_vertical: input.vertical,
    p_location_names: first.rooms,
    p_vertical_subtype: input.verticalSubtype,
    p_optimization_mode: input.optimizationMode,
  });
  if (error || !orgId) throw new Error(error?.message ?? 'Could not create your facility');

  const failed: string[] = [];
  let buildingsCreated = 1;
  let firstRooms: RoomRow[] = [];

  const firstBuildingId = await findFirstBuildingId(sb, orgId as string);
  if (firstBuildingId) {
    firstRooms = await loadFirstBuildingRooms(sb, firstBuildingId);
  } else {
    logger.warn('onboarding: could not find first building to read back rooms', {
      orgId: orgId as string,
      building: first.name,
    });
  }

  // The first building's actual name: the chosen one once the rename lands,
  // otherwise still the RPC's "Main building".
  let firstBuildingName = FIRST_BUILDING_DEFAULT_NAME;
  if (first.name !== FIRST_BUILDING_DEFAULT_NAME) {
    if (!firstBuildingId) {
      failed.push(first.name);
    } else {
      try {
        await renameFirstBuilding(sb, firstBuildingId, first.name);
        firstBuildingName = first.name;
      } catch (renameError) {
        logger.warn('onboarding: rename first building failed', {
          orgId: orgId as string,
          building: first.name,
          error: renameError instanceof Error ? renameError.message : String(renameError),
        });
        failed.push(first.name);
      }
    }
  }
  const createdRooms: CreatedRoom[] = firstRooms.map((room) => ({
    id: room.id,
    name: room.name,
    buildingName: firstBuildingName,
  }));

  for (const building of rest) {
    const { data: buildingId, error: buildingError } = await sb.rpc('create_building', {
      p_name: building.name,
    });
    if (buildingError || !buildingId) {
      logger.warn('onboarding: extra building failed', {
        orgId: orgId as string,
        building: building.name,
        error: buildingError?.message ?? 'no id returned',
      });
      failed.push(building.name);
      continue;
    }

    const buildingRooms: CreatedRoom[] = [];
    for (const room of building.rooms) {
      const { data: roomId, error: roomError } = await sb.rpc('create_room', {
        p_name: room,
        p_location_id: buildingId as string,
      });
      if (roomError || !roomId) {
        logger.warn('onboarding: room failed', {
          orgId: orgId as string,
          building: building.name,
          room,
          error: roomError?.message ?? 'no id returned',
        });
      } else {
        buildingRooms.push({ id: roomId as string, name: room, buildingName: building.name });
      }
    }

    if (buildingRooms.length === 0) {
      logger.warn('onboarding: building created but every room failed', {
        orgId: orgId as string,
        building: building.name,
      });
      failed.push(building.name);
      continue;
    }

    createdRooms.push(...buildingRooms);
    buildingsCreated += 1;
  }

  return { organizationId: orgId as string, buildingsCreated, failed, createdRooms };
}
