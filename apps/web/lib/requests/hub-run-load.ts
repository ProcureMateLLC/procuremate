/**
 * IO shell for the hub run (PM-341). Reads the org's open stock requests, the
 * reorder-engine records (reused via loadProductRoomRecords), and room/building
 * names, then runs the SAME pure buildHubRun / groupHubRunByAsker the demo does.
 *
 * Picking the hub room: each routed request is first constrained to its authoritative
 * `fulfilling_location_id`, then the deepest stocked room in that building is used as
 * the de-facto warehouse. Unrouted legacy requests retain the org-wide fallback. When
 * a `rooms.is_hub` designation lands, `pickHubRoomId` remains the one place to change.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { loadProductRoomRecords } from '@/lib/buy/reorder-board-load';
import type { ProductRoomRecord } from '@/lib/inventory/reorder-engine';
import {
  buildHubRun,
  groupHubRunByAsker,
  type HubRunGroup,
  type RequestStatus,
  type StockRequest,
} from './hub-run';

interface Sb {
  from: SupabaseClient['from'];
}

/** Statuses that still hold hub stock and so belong in the run (see hub-run.ts).
 *  Exported as the single source of truth for "an open request" — the Home
 *  "Open requests" count reads the same set, so Home and the requests hub can
 *  never disagree about what still counts as open. */
export const OPEN_STATUSES: RequestStatus[] = ['requested', 'approved', 'in_transit'];

/** The reserved catch-all room never acts as the hub. */
const UNASSIGNED = 'none';

/**
 * The hub room within the supplied record scope: the one holding the most total stock.
 * Callers pass one fulfilling building's records for routed requests and all org records
 * only for legacy unrouted requests. Null when that scope has no stocked room to lend from.
 */
export function pickHubRoomId(records: ProductRoomRecord[]): string | null {
  const byRoom = new Map<string, number>();
  for (const r of records) {
    if (r.roomId === UNASSIGNED || r.roomName === 'Unassigned') continue;
    byRoom.set(r.roomId, (byRoom.get(r.roomId) ?? 0) + Math.max(0, r.onhand));
  }
  let hub: string | null = null;
  let most = -1;
  for (const [roomId, total] of byRoom) {
    if (total > most) {
      most = total;
      hub = roomId;
    }
  }
  return hub;
}

export interface RawRequestRow {
  id: string;
  canonical_item_id: string | null;
  display_name: string;
  quantity: number;
  requested_by_name: string | null;
  room_id: string;
  status: string;
  created_at: string;
  fulfilling_location_id?: string | null;
}

/** The asking room's name + building, resolved from the rooms table. */
interface RoomMeta {
  name: string;
  buildingId?: string;
  buildingName?: string;
}

/**
 * Shape a raw stock_requests row into a StockRequest. Freeform-ness is derived HERE,
 * in one place: a null canonical_item_id becomes a synthetic `freeform:<id>` product
 * key (so it matches no hub stock and can never be auto-covered) and sets isFreeform.
 * Pure, so the mapping is unit-testable without a DB.
 */
export function toStockRequest(r: RawRequestRow, meta: RoomMeta | undefined): StockRequest {
  return {
    requestId: r.id,
    productKey: r.canonical_item_id ?? `freeform:${r.id}`,
    productName: r.display_name,
    isFreeform: r.canonical_item_id == null,
    toRoomId: r.room_id,
    toRoomName: meta?.name ?? 'a room',
    toBuildingId: meta?.buildingId,
    toBuildingName: meta?.buildingName,
    fulfillingLocationId: r.fulfilling_location_id ?? undefined,
    quantity: r.quantity,
    requestedBy: r.requested_by_name ?? 'Someone',
    // Only open statuses were read, so the cast is safe.
    requestedAt: r.created_at,
    status: r.status as RequestStatus,
  };
}

interface RawRoomRow {
  id: string;
  name: string;
  location_id: string | null;
  locations: { name: string } | { name: string }[] | null;
}

/**
 * Who is looking at the inbox. When they have a home building, the run is narrowed
 * to the asks addressed to them (PM-363): to them by name, to their building, or
 * unaddressed (nobody was named — those stay visible to everyone, today's default).
 * A person-addressed ask always carries a fallback building too, so one named to
 * someone who is out is still caught by whoever covers that building. A viewer with
 * no home building sees the whole org, unchanged — the safe default.
 */
export interface HubRunViewer {
  userId: string;
  homeLocationId: string | null;
}

/**
 * The PostgREST `.or(...)` filter that narrows open requests to what a viewer with a home
 * building should see (PM-363): addressed to them by name, to their home building, to a
 * building they can DECIDE for (fulfilling = their home — this is what stops a stranded
 * ask, since approval authority keys on the fulfilling building), or unaddressed (both
 * recipient columns null → always visible). Shared by the inbox and the pick list so the
 * two can't drift. userId/homeLocationId are server-derived UUIDs, never client input.
 */
export function recipientVisibilityFilter(userId: string, homeLocationId: string): string {
  return (
    `recipient_user_id.eq.${userId},` +
    `recipient_location_id.eq.${homeLocationId},` +
    `fulfilling_location_id.eq.${homeLocationId},` +
    `and(recipient_user_id.is.null,recipient_location_id.is.null)`
  );
}

/**
 * Build the hub run for an org: what the satellites have asked for, grouped by the
 * building doing the asking, with each ask told against the hub's real stock.
 */
export async function loadHubRun(
  sb: Sb,
  organizationId: string,
  viewer?: HubRunViewer,
): Promise<{ groups: HubRunGroup[]; hubRoomId: string | null }> {
  const records = await loadProductRoomRecords(sb, organizationId);
  const hubRoomId = pickHubRoomId(records);

  let requestsQuery = sb
    .from('stock_requests')
    .select(
      'id, canonical_item_id, display_name, quantity, requested_by_name, room_id, status, created_at, fulfilling_location_id',
    )
    .eq('organization_id', organizationId)
    .in('status', OPEN_STATUSES);

  // Recipient addressing (PM-363). Only narrows when the viewer has a home building; a
  // viewer without one sees the whole org (the safe default). See recipientVisibilityFilter.
  if (viewer?.homeLocationId) {
    requestsQuery = requestsQuery.or(
      recipientVisibilityFilter(viewer.userId, viewer.homeLocationId),
    );
  }

  const [requestsRes, roomsRes] = await Promise.all([
    requestsQuery,
    sb
      .from('rooms')
      .select('id, name, location_id, locations(name)')
      .eq('organization_id', organizationId),
  ]);
  if (requestsRes.error) throw new Error(requestsRes.error.message);
  if (roomsRes.error) throw new Error(roomsRes.error.message);

  // Resolve every asking room to its name + building — from the rooms table, not the
  // records, so a satellite with no stock rows of its own still labels correctly.
  const roomMeta = new Map<string, { name: string; buildingId?: string; buildingName?: string }>();
  for (const r of (roomsRes.data ?? []) as RawRoomRow[]) {
    const loc = Array.isArray(r.locations) ? r.locations[0] : r.locations;
    roomMeta.set(r.id, {
      name: r.name,
      buildingId: r.location_id ?? undefined,
      buildingName: loc?.name,
    });
  }

  const requests: StockRequest[] = (requestsRes.data ?? []).map((r: RawRequestRow) =>
    toStockRequest(r, roomMeta.get(r.room_id)),
  );

  // Coverage is scoped to each request's authoritative fulfilling building. A deep
  // stockroom elsewhere in the organization must never make this request look covered.
  // Unrouted legacy requests retain the org-wide fallback until they acquire a fulfiller.
  const requestsByFulfiller = new Map<string | null, StockRequest[]>();
  for (const request of requests) {
    const key = request.fulfillingLocationId ?? null;
    const group = requestsByFulfiller.get(key) ?? [];
    group.push(request);
    requestsByFulfiller.set(key, group);
  }
  const lines = [...requestsByFulfiller].flatMap(([fulfillingLocationId, groupedRequests]) => {
    const eligibleRecords =
      fulfillingLocationId === null
        ? records
        : records.filter((record) => record.buildingId === fulfillingLocationId);
    const fulfillingHubRoomId = pickHubRoomId(eligibleRecords) ?? UNASSIGNED;
    return buildHubRun({
      hubRoomId: fulfillingHubRoomId,
      requests: groupedRequests,
      records: eligibleRecords,
    }).lines;
  });
  return { groups: groupHubRunByAsker({ lines, waiting: requests.length }), hubRoomId };
}
