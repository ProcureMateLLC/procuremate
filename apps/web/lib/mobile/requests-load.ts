import type { SupabaseClient } from '@supabase/supabase-js';
import type { MobileRequestDetail, MobileRequestStatus } from '@procuremate/shared-types';
import { loadRequestComposeSeed } from '@/lib/requests/compose-load';
import {
  loadHubRun,
  OPEN_STATUSES,
  recipientVisibilityFilter,
  type HubRunViewer,
} from '@/lib/requests/hub-run-load';
import { loadPickList } from '@/lib/requests/pick-list-load';
import { loadWaitingRequestCount } from '@/lib/requests/waiting-count-load';
import {
  buildMobileRequestDetail,
  buildMobileRequests,
  type MobileTerminalRequest,
} from './requests';

interface Sb {
  from: SupabaseClient['from'];
}

interface TerminalRow {
  id: string;
  display_name: string;
  quantity: number;
  requested_by_name: string | null;
  created_at: string;
  status: string;
  denial_reason: string | null;
  received_quantity: number | null;
  rooms:
    | { name: string; locations: { name: string } | { name: string }[] | null }
    | { name: string; locations: { name: string } | { name: string }[] | null }[]
    | null;
}

interface AuthorityRow {
  id: string;
  fulfilling_location_id: string | null;
}

interface ReceivableRow {
  id: string;
  requested_by: string | null;
  rooms: { location_id: string | null } | { location_id: string | null }[] | null;
}

interface RequestDetailRow {
  id: string;
  canonical_item_id: string | null;
  display_name: string;
  quantity: number;
  requested_by_name: string | null;
  created_at: string;
  status: string;
  denial_reason: string | null;
  received_quantity: number | null;
  note: string | null;
  room_id: string;
  fulfilling_location_id: string | null;
  decided_at: string | null;
  sent_at: string | null;
  received_at: string | null;
  requested_by: string | null;
  rooms:
    | {
        id: string;
        name: string;
        location_id: string | null;
        locations: { id: string; name: string } | { id: string; name: string }[] | null;
      }
    | {
        id: string;
        name: string;
        location_id: string | null;
        locations: { id: string; name: string } | { id: string; name: string }[] | null;
      }[]
    | null;
}

function canReceiveRequest(
  viewer: HubRunViewer,
  requestedBy: string | null,
  roomLocationId: string | null,
): boolean {
  return (
    requestedBy === viewer.userId ||
    viewer.homeLocationId === null ||
    roomLocationId === viewer.homeLocationId
  );
}

async function loadReceivableRequestIds(
  sb: Sb,
  organizationId: string,
  viewer: HubRunViewer,
): Promise<Set<string>> {
  let query = sb
    .from('stock_requests')
    .select('id, requested_by, rooms(location_id)')
    .eq('organization_id', organizationId)
    .eq('status', 'in_transit');
  if (viewer.homeLocationId) {
    query = query.or(recipientVisibilityFilter(viewer.userId, viewer.homeLocationId));
  }
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return new Set(
    ((data ?? []) as unknown as ReceivableRow[])
      .filter((row) => {
        const room = Array.isArray(row.rooms) ? row.rooms[0] : row.rooms;
        return canReceiveRequest(viewer, row.requested_by, room?.location_id ?? null);
      })
      .map((row) => row.id),
  );
}

const requestStatuses = new Set<MobileRequestStatus>([
  'requested',
  'approved',
  'in_transit',
  'received',
  'denied',
  'cancelled',
]);

function requestStatus(value: string): MobileRequestStatus {
  if (!requestStatuses.has(value as MobileRequestStatus)) {
    throw new Error(`Unsupported request status: ${value}`);
  }
  return value as MobileRequestStatus;
}

function canActOnRequest(viewer: HubRunViewer, fulfillingLocationId: string | null): boolean {
  return (
    viewer.homeLocationId === null ||
    fulfillingLocationId === null ||
    viewer.homeLocationId === fulfillingLocationId
  );
}

export async function loadMobileRequestViewer(
  sb: Sb,
  organizationId: string,
  userId: string,
): Promise<HubRunViewer> {
  const { data: user, error: userError } = await sb
    .from('users')
    .select('home_location_id')
    .eq('id', userId)
    .eq('organization_id', organizationId)
    .maybeSingle();
  if (userError) throw new Error(userError.message);
  if (!user) throw new Error('Request viewer is unavailable');

  return {
    userId,
    homeLocationId: (user.home_location_id as string | null) ?? null,
  };
}

async function loadAuthorizedRequestIds(
  sb: Sb,
  organizationId: string,
  viewer: HubRunViewer,
): Promise<Set<string>> {
  let query = sb
    .from('stock_requests')
    .select('id, fulfilling_location_id')
    .eq('organization_id', organizationId)
    .in('status', OPEN_STATUSES);
  if (viewer.homeLocationId) {
    query = query.or(recipientVisibilityFilter(viewer.userId, viewer.homeLocationId));
  }
  const { data, error } = await query;
  if (error) throw new Error(error.message);
  return new Set(
    ((data ?? []) as AuthorityRow[])
      .filter((row) => canActOnRequest(viewer, row.fulfilling_location_id))
      .map((row) => row.id),
  );
}

function terminalRequest(row: TerminalRow): MobileTerminalRequest {
  const room = Array.isArray(row.rooms) ? row.rooms[0] : row.rooms;
  const location = Array.isArray(room?.locations) ? room.locations[0] : room?.locations;
  const requestedBy = row.requested_by_name?.trim();
  return {
    requestId: row.id,
    productName: row.display_name,
    destination: location?.name
      ? `${location.name} · ${room?.name ?? 'a room'}`
      : (room?.name ?? 'a room'),
    requestedQuantity: row.quantity,
    requestedBy: requestedBy?.length ? requestedBy : 'Someone',
    requestedAt: row.created_at,
    status: row.status as MobileTerminalRequest['status'],
    denialReason: row.denial_reason,
    receivedQuantity: row.received_quantity,
  };
}

export async function loadMobileRequests(sb: Sb, organizationId: string, userId: string) {
  const viewer = await loadMobileRequestViewer(sb, organizationId, userId);

  let terminalQuery = sb
    .from('stock_requests')
    .select(
      'id, display_name, quantity, requested_by_name, created_at, status, denial_reason, received_quantity, rooms(name, locations(name))',
    )
    .eq('organization_id', organizationId)
    .in('status', ['received', 'denied', 'cancelled']);
  if (viewer.homeLocationId) {
    terminalQuery = terminalQuery.or(
      recipientVisibilityFilter(viewer.userId, viewer.homeLocationId),
    );
  }

  const [
    hubRun,
    pickGroups,
    compose,
    waiting,
    terminalResult,
    actionableRequestIds,
    receivableRequestIds,
  ] = await Promise.all([
    loadHubRun(sb, organizationId, viewer),
    loadPickList(sb, organizationId, viewer),
    loadRequestComposeSeed(sb, organizationId, userId),
    loadWaitingRequestCount(sb, organizationId, viewer),
    terminalQuery.order('updated_at', { ascending: false }).limit(20),
    loadAuthorizedRequestIds(sb, organizationId, viewer),
    loadReceivableRequestIds(sb, organizationId, viewer),
  ]);
  if (terminalResult.error) throw new Error(terminalResult.error.message);

  const requested = hubRun.groups.flatMap((group) => group.lines);

  return buildMobileRequests({
    waiting,
    requested,
    pickGroups,
    terminal: ((terminalResult.data ?? []) as unknown as TerminalRow[]).map(terminalRequest),
    actionableRequestIds,
    receivableRequestIds,
    compose,
  });
}

export async function loadMobileRequestDetail(
  sb: Sb,
  organizationId: string,
  userId: string,
  requestId: string,
): Promise<MobileRequestDetail | null> {
  const viewer = await loadMobileRequestViewer(sb, organizationId, userId);
  let query = sb
    .from('stock_requests')
    .select(
      'id, canonical_item_id, display_name, quantity, requested_by, requested_by_name, created_at, status, denial_reason, received_quantity, note, room_id, fulfilling_location_id, decided_at, sent_at, received_at, rooms(id, name, location_id, locations(id, name))',
    )
    .eq('organization_id', organizationId)
    .eq('id', requestId);
  if (viewer.homeLocationId) {
    query = query.or(recipientVisibilityFilter(viewer.userId, viewer.homeLocationId));
  }
  const { data, error } = await query.maybeSingle();
  if (error) throw new Error(error.message);
  if (!data) return null;

  const row = data as unknown as RequestDetailRow;
  const status = requestStatus(row.status);
  const hubRun = status === 'requested' ? await loadHubRun(sb, organizationId, viewer) : null;
  const line = hubRun?.groups
    .flatMap((group) => group.lines)
    .find((candidate) => candidate.requestId === row.id);
  const room = Array.isArray(row.rooms) ? row.rooms[0] : row.rooms;
  const location = Array.isArray(room?.locations) ? room.locations[0] : room?.locations;

  return buildMobileRequestDetail({
    id: row.id,
    productName: row.display_name,
    requestedQuantity: row.quantity,
    requestedBy: row.requested_by_name,
    requestedAt: row.created_at,
    status,
    coverage:
      line === undefined ? null : { available: line.hubAvailable, shortfall: line.shortfall },
    authorized: canActOnRequest(viewer, row.fulfilling_location_id),
    approvable: line?.approvable ?? false,
    denialReason: row.denial_reason,
    receivedQuantity: row.received_quantity,
    note: row.note,
    canonicalItemId: row.canonical_item_id,
    roomId: row.room_id,
    roomName: room?.name ?? 'a room',
    buildingId: room?.location_id ?? null,
    buildingName: location?.name ?? null,
    decidedAt: row.decided_at,
    sentAt: row.sent_at,
    receivedAt: row.received_at,
    receivable: canReceiveRequest(viewer, row.requested_by, room?.location_id ?? null),
  });
}
