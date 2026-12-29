/**
 * IO shell for the pick list (PM-347). Reads the org's approved + in-transit requests
 * and the room/building names, then runs the pure buildPickList.
 *
 * Narrowed to the viewer the same way the inbox is (PM-363): what's addressed to them or
 * their building, so the person packing sees the asks they're responsible for. A viewer
 * with no home building sees the whole org, unchanged.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { buildPickList, type PickGroup, type PickStatus, type RawPickRow } from './pick-list';
import { recipientVisibilityFilter, type HubRunViewer } from './hub-run-load';

interface Sb {
  from: SupabaseClient['from'];
}

/** Statuses on the pick list: approved is still to send, in_transit has left and awaits
 *  the asker's confirmation. Received/denied/cancelled are done and don't belong here. */
const PICK_STATUSES: PickStatus[] = ['approved', 'in_transit'];

interface RawRoomRow {
  id: string;
  name: string;
  location_id: string | null;
  locations: { name: string } | { name: string }[] | null;
}

export async function loadPickList(
  sb: Sb,
  organizationId: string,
  viewer?: HubRunViewer,
): Promise<PickGroup[]> {
  let query = sb
    .from('stock_requests')
    .select('id, display_name, quantity, requested_by_name, room_id, status, created_at')
    .eq('organization_id', organizationId)
    .in('status', PICK_STATUSES);

  // Same narrowing as the inbox (PM-363) — the shared filter keeps the two in lockstep.
  if (viewer?.homeLocationId) {
    query = query.or(recipientVisibilityFilter(viewer.userId, viewer.homeLocationId));
  }

  const [requestsRes, roomsRes] = await Promise.all([
    query,
    sb
      .from('rooms')
      .select('id, name, location_id, locations(name)')
      .eq('organization_id', organizationId),
  ]);
  if (requestsRes.error) throw new Error(requestsRes.error.message);
  if (roomsRes.error) throw new Error(roomsRes.error.message);

  const roomMeta = new Map<string, { name: string; buildingName: string | null }>();
  for (const r of (roomsRes.data ?? []) as RawRoomRow[]) {
    const loc = Array.isArray(r.locations) ? r.locations[0] : r.locations;
    roomMeta.set(r.id, { name: r.name, buildingName: loc?.name ?? null });
  }

  const rows: RawPickRow[] = (requestsRes.data ?? []).map((r) => {
    const meta = roomMeta.get(r.room_id);
    return {
      requestId: r.id,
      productName: r.display_name,
      quantity: r.quantity,
      requestedByName: r.requested_by_name,
      toRoomId: r.room_id,
      roomName: meta?.name ?? 'a room',
      buildingName: meta?.buildingName ?? null,
      // Only PICK_STATUSES were read, so the cast is safe.
      status: r.status as PickStatus,
      requestedAt: r.created_at,
    };
  });

  return buildPickList(rows);
}
