/**
 * IO shell for "what supply requests are open" as one flat list — what Argus
 * grounds every request action on. The hub inbox (hub-run-load) tells each ask
 * against hub stock; this read wants only the rows and their names, so it is
 * the same open-status set and the same viewer narrowing (PM-363) without the
 * reorder-engine pass, newest first and capped so a busy org cannot flood the
 * model's context.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import type { RequestStatus } from './hub-run';
import { OPEN_STATUSES, recipientVisibilityFilter, type HubRunViewer } from './hub-run-load';

interface Sb {
  from: SupabaseClient['from'];
}

/** The most recent open requests the read returns; older ones stay in the Requests page. */
export const OPEN_REQUEST_LIMIT = 100;

export interface OpenRequest {
  id: string;
  itemName: string;
  quantity: number;
  /** Null on a freeform ask (PM-366) — nothing on the Buy board can stand in for it. */
  canonicalItemId: string | null;
  requestedBy: string;
  roomName: string;
  buildingName: string;
  status: RequestStatus;
  createdAt: string;
}

type Embedded<T> = T | T[] | null;

interface RawOpenRequestRow {
  id: string;
  canonical_item_id: string | null;
  display_name: string;
  quantity: number;
  requested_by_name: string | null;
  status: string;
  created_at: string;
  rooms: Embedded<{ name: string; locations: Embedded<{ name: string }> }>;
}

/** PostgREST hands a to-one embed back as an object, or a one-element array on some joins. */
function one<T>(embedded: Embedded<T>): T | null {
  return Array.isArray(embedded) ? (embedded[0] ?? null) : embedded;
}

export async function loadOpenRequests(
  sb: Sb,
  organizationId: string,
  viewer?: HubRunViewer,
  status?: RequestStatus,
): Promise<{ requests: OpenRequest[] }> {
  let query = sb
    .from('stock_requests')
    .select(
      'id, canonical_item_id, display_name, quantity, requested_by_name, status, created_at, rooms(name, locations(name))',
    )
    .eq('organization_id', organizationId)
    // One status narrows the read itself so the cap falls after the filter:
    // an org whose oldest open asks are its only approved ones still sees them.
    .in('status', status ? [status] : OPEN_STATUSES);

  // Same narrowing as the inbox (PM-363) — the shared filter keeps the two in lockstep.
  if (viewer?.homeLocationId) {
    query = query.or(recipientVisibilityFilter(viewer.userId, viewer.homeLocationId));
  }

  const { data, error } = await query
    .order('created_at', { ascending: false })
    .limit(OPEN_REQUEST_LIMIT);
  if (error) throw new Error(error.message);

  return {
    requests: ((data ?? []) as RawOpenRequestRow[]).map((r) => {
      const room = one(r.rooms);
      return {
        id: r.id,
        itemName: r.display_name,
        quantity: r.quantity,
        canonicalItemId: r.canonical_item_id,
        requestedBy: r.requested_by_name ?? 'Someone',
        roomName: room?.name ?? 'a room',
        buildingName: one(room?.locations ?? null)?.name ?? 'a building',
        // Only OPEN_STATUSES were read, so the cast is safe.
        status: r.status as RequestStatus,
        createdAt: r.created_at,
      };
    }),
  };
}
