// Building (the "Location" tier) reads — the org's sites, each holding rooms.
import type { SupabaseClient } from '@supabase/supabase-js';

interface Sb {
  from: SupabaseClient['from'];
}

const LOCATION_READ_BATCH_SIZE = 500;

export interface BuildingRow {
  id: string;
  name: string;
  address: string | null;
  sortOrder: number;
  roomCount: number;
}

/** Buildings for the org, ordered by admin sort_order then name, with room counts. */
export async function listBuildings(sb: Sb, organizationId: string): Promise<BuildingRow[]> {
  const [buildings, rooms] = await Promise.all([
    listAllBuildings(sb, organizationId),
    listAllBuildingRooms(sb, organizationId),
  ]);

  const counts = new Map<string, number>();
  for (const r of rooms) {
    if (r.location_id) counts.set(r.location_id, (counts.get(r.location_id) ?? 0) + 1);
  }

  return buildings
    .map((b) => ({
      id: b.id,
      name: b.name,
      address: b.address,
      sortOrder: b.sort_order,
      roomCount: counts.get(b.id) ?? 0,
    }))
    .sort(
      (left, right) =>
        left.sortOrder - right.sortOrder ||
        left.name.localeCompare(right.name) ||
        left.id.localeCompare(right.id),
    );
}

interface RawBuilding {
  id: string;
  name: string;
  address: string | null;
  sort_order: number;
}

interface RawBuildingRoom {
  id: string;
  location_id: string | null;
}

async function listAllBuildings(sb: Sb, organizationId: string): Promise<RawBuilding[]> {
  const rows: RawBuilding[] = [];
  let cursor: string | null = null;

  for (;;) {
    let query = sb
      .from('locations')
      .select('id, name, address, sort_order')
      .eq('organization_id', organizationId)
      .order('id', { ascending: true })
      .limit(LOCATION_READ_BATCH_SIZE);
    if (cursor) query = query.gt('id', cursor);

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const page = (data ?? []) as RawBuilding[];
    rows.push(...page);
    if (page.length < LOCATION_READ_BATCH_SIZE) return rows;
    cursor = nextCursor(page, cursor, 'Building');
  }
}

async function listAllBuildingRooms(sb: Sb, organizationId: string): Promise<RawBuildingRoom[]> {
  const rows: RawBuildingRoom[] = [];
  let cursor: string | null = null;

  for (;;) {
    let query = sb
      .from('rooms')
      .select('id, location_id')
      .eq('organization_id', organizationId)
      .order('id', { ascending: true })
      .limit(LOCATION_READ_BATCH_SIZE);
    if (cursor) query = query.gt('id', cursor);

    const { data, error } = await query;
    if (error) throw new Error(error.message);
    const page = (data ?? []) as RawBuildingRoom[];
    rows.push(...page);
    if (page.length < LOCATION_READ_BATCH_SIZE) return rows;
    cursor = nextCursor(page, cursor, 'Building room');
  }
}

function nextCursor(
  rows: readonly { id: string }[],
  previous: string | null,
  label: string,
): string {
  const next = rows.at(-1)?.id;
  if (!next || next === previous) {
    throw new Error(`${label} read pagination did not advance`);
  }
  return next;
}
