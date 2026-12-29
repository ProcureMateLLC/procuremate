import { createServiceRoleClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { deriveUserName } from '@/components/design/format';
import type { DestinationRoom } from '@/lib/locations/move-plan';
import { buildGuestRequestables, type GuestRequestable } from './requestables';
import { rankStockByUsual, type TakeStat } from './rank';

export type { GuestRequestable };

export async function resolveRoomByToken(
  token: string,
): Promise<{ roomId: string; orgId: string; roomName: string } | null> {
  if (!token) return null;
  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from('rooms')
    .select('id, organization_id, name')
    .eq('qr_token', token)
    .eq('qr_enabled', true)
    .maybeSingle();
  if (error) {
    logger.error('room-qr: resolveRoomByToken failed', { error });
    return null;
  }
  if (!data) return null;
  return { roomId: data.id, orgId: data.organization_id, roomName: data.name };
}

export async function loadOrgVertical(orgId: string): Promise<string | null> {
  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from('organizations')
    .select('vertical')
    .eq('id', orgId)
    .maybeSingle();
  // Log a real query failure (like the siblings above) instead of laundering it into
  // the same null a legitimate "no vertical" returns — otherwise a transient DB error
  // silently mints the grant with the default vertical, mis-tuning labels with no trace.
  if (error) {
    logger.error('room-qr: loadOrgVertical failed', { error });
    return null;
  }
  return data?.vertical ?? null;
}

export interface GuestStockItem {
  itemId: string;
  displayName: string;
  quantityOnHand: number;
  unit: string | null;
  /** Taken from this room before → shown first and tagged "Usual". */
  usual: boolean;
}

/**
 * Stock in the scanned room for the guest "took stock out" screen, ordered so the
 * items this room usually gives up lead (see `rankStockByUsual`). Service-role read
 * scoped to the grant's org + room — the guest has no session to hit the org-scoped
 * REST endpoints with. Only rows with something on hand can be taken.
 */
export async function loadGuestRoomStock(orgId: string, roomId: string): Promise<GuestStockItem[]> {
  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from('inventory_items')
    // Gate on rooms.qr_enabled (inner join) so a room whose QR was turned off after
    // the guest scanned stops listing its stock — the same re-check the POST target
    // loader applies, so GET and POST can't disagree about whether the room is open.
    .select('id, display_name, quantity_on_hand, unit, rooms!inner(qr_enabled)')
    .eq('organization_id', orgId)
    .eq('room_id', roomId)
    .eq('rooms.qr_enabled', true)
    .is('removed_at', null)
    .gt('quantity_on_hand', 0);
  if (error) {
    logger.error('room-qr: loadGuestRoomStock failed', { error });
    throw new Error(error.message);
  }
  const rows = data ?? [];
  const stock = rows.map((r) => ({
    itemId: r.id,
    displayName: r.display_name,
    quantityOnHand: r.quantity_on_hand ?? 0,
    unit: r.unit,
  }));

  // Rank by how often each item is actually TAKEN from this room — a negative
  // change that isn't an internal move (transfer_id null) — so a scanner's usual
  // items surface at the top. Ranking is a nicety: a failed read just falls back
  // to alphabetical rather than blanking the list.
  const takes = new Map<string, TakeStat>();
  const ids = stock.map((s) => s.itemId);
  if (ids.length > 0) {
    const { data: changes, error: chErr } = await admin
      .from('inventory_changes')
      .select('inventory_item_id, created_at')
      .eq('organization_id', orgId)
      .in('inventory_item_id', ids)
      .lt('quantity_delta', 0)
      .is('transfer_id', null)
      .order('created_at', { ascending: false })
      .limit(500);
    if (chErr) {
      logger.error('room-qr: loadGuestRoomStock ranking read failed', { error: chErr });
    } else {
      for (const c of changes ?? []) {
        const prev = takes.get(c.inventory_item_id);
        // Rows arrive newest-first, so the first one seen per item is its latest take.
        if (prev) prev.count += 1;
        else takes.set(c.inventory_item_id, { count: 1, last: c.created_at });
      }
    }
  }

  return rankStockByUsual(stock, takes);
}

interface GuestMoveItem {
  itemId: string;
  displayName: string;
  quantityOnHand: number;
}
export interface GuestMoveOptions {
  items: GuestMoveItem[];
  rooms: DestinationRoom[];
}

/**
 * Options for the room-QR guest "move" screen (PM-274): the movable stock in the
 * scanned room and the rooms it can go to. Service-role read scoped to the grant's
 * org — the guest has no session to hit the org-scoped REST endpoints with. Only
 * rows with stock on hand are movable; destinations are every other room in the
 * org (the scanned room itself is excluded).
 *
 * Destinations carry their building so the picker can group and label them. A
 * flat name-only list is how a Harbor order went to the wrong facility: two
 * buildings each have a "Storage" room, and the list showed only "Storage".
 */
export async function loadGuestMoveOptions(
  orgId: string,
  roomId: string,
): Promise<GuestMoveOptions> {
  const admin = createServiceRoleClient();
  const [itemsRes, roomsRes] = await Promise.all([
    admin
      .from('inventory_items')
      .select('id, display_name, quantity_on_hand')
      .eq('organization_id', orgId)
      .eq('room_id', roomId)
      .is('removed_at', null)
      .gt('quantity_on_hand', 0)
      // Only canonicalised rows are movable: `room_qr_move_item` raises on a null
      // canonical_item_id, and because the batch is transactional one such line
      // rolls the WHOLE order back — a dead end the guest can't clear by retrying.
      // Never offer what the mover can't accept.
      .not('canonical_item_id', 'is', null)
      .order('display_name'),
    admin
      .from('rooms')
      .select('id, name, location_id, building:locations(name)')
      .eq('organization_id', orgId)
      .neq('id', roomId)
      .order('name'),
  ]);
  if (itemsRes.error) {
    logger.error('room-qr: loadGuestMoveOptions items failed', { error: itemsRes.error });
    throw new Error(itemsRes.error.message);
  }
  if (roomsRes.error) {
    logger.error('room-qr: loadGuestMoveOptions rooms failed', { error: roomsRes.error });
    throw new Error(roomsRes.error.message);
  }
  return {
    items: (itemsRes.data ?? []).map((r) => ({
      itemId: r.id,
      displayName: r.display_name,
      quantityOnHand: r.quantity_on_hand ?? 0,
    })),
    rooms: (roomsRes.data ?? []).map((r) => ({
      roomId: r.id,
      name: r.name,
      building: { id: r.location_id, name: r.building.name },
    })),
  };
}

/**
 * What the scanned room can ask the hub for (PM-341). The room's own move history
 * drives the "usuals" tap targets (buildUsuals → suggestMoveQuantity: the mode, and
 * silence rather than a bad guess); the rest of the org's distinct products follow,
 * name-sorted, so a brand-new satellite with no history can still search for and
 * request anything rather than hitting a dead end. Service-role read scoped to the
 * grant's org + room — the guest has no session to hit the org-scoped endpoints with.
 */
export async function loadGuestRequestables(
  orgId: string,
  roomId: string,
): Promise<GuestRequestable[]> {
  const admin = createServiceRoleClient();
  const [historyRes, catalogRes] = await Promise.all([
    admin
      .from('transfers')
      .select('canonical_item_id, display_name, quantity, to_room_id, created_at')
      .eq('organization_id', orgId)
      .eq('to_room_id', roomId)
      .order('created_at', { ascending: false })
      .limit(500),
    admin
      .from('inventory_items')
      .select('canonical_item_id, display_name')
      .eq('organization_id', orgId)
      .is('removed_at', null),
  ]);
  if (historyRes.error) {
    logger.error('room-qr: loadGuestRequestables history failed', { error: historyRes.error });
    throw new Error(historyRes.error.message);
  }
  if (catalogRes.error) {
    logger.error('room-qr: loadGuestRequestables catalog failed', { error: catalogRes.error });
    throw new Error(catalogRes.error.message);
  }

  return buildGuestRequestables(historyRes.data ?? [], catalogRes.data ?? [], roomId);
}

export interface GuestArrival {
  requestId: string;
  displayName: string;
  /** How many were sent — the confirm screen starts here and lets a short delivery
   *  record what actually landed. */
  quantity: number;
}

/**
 * What's on its way to the scanned room (PM-347): the requests marked sent (in_transit)
 * and not yet received. The asker confirms arrival by rescanning, and this is what that
 * screen offers to confirm. Service-role read scoped to the grant's org + room — the
 * asker has no session, only a fresh grant on this room.
 */
export async function loadGuestArrivals(orgId: string, roomId: string): Promise<GuestArrival[]> {
  const admin = createServiceRoleClient();
  const { data, error } = await admin
    .from('stock_requests')
    .select('id, display_name, quantity')
    .eq('organization_id', orgId)
    .eq('room_id', roomId)
    .eq('status', 'in_transit')
    .order('sent_at', { ascending: true });
  if (error) {
    logger.error('room-qr: loadGuestArrivals failed', { error });
    throw new Error(error.message);
  }
  return (data ?? []).map((r) => ({
    requestId: r.id,
    displayName: r.display_name,
    quantity: r.quantity,
  }));
}

interface GuestRecipientOption {
  id: string;
  name: string;
}
export interface GuestRecipients {
  /** People who can actually answer (owner + manager) — the ones "who handle supplies". */
  people: GuestRecipientOption[];
  /** Buildings the ask can be sent to (every building but the asker's own). */
  buildings: GuestRecipientOption[];
  /** A sensible pre-fill so nobody is forced to choose: the last recipient this room
   *  used, else the hub building. Null when there is nothing to default to. */
  default: { kind: 'user' | 'building'; id: string } | null;
}

/**
 * Who the scanned room can address an ask to (PM-363): named people and buildings, for
 * the grouped picker. Service-role read scoped to the grant's org — the guest has no
 * session — and it returns names only, nothing about the org beyond what the QR flow
 * already shows. People are the admins who can answer; a staff member can't approve, so
 * offering them would be a dead end. The default prefers the last recipient this room
 * used, then the hub, so the common case needs no choice at all.
 */
export async function loadGuestRecipients(orgId: string, roomId: string): Promise<GuestRecipients> {
  const admin = createServiceRoleClient();
  const [roomRes, orgRes, peopleRes, buildingsRes, lastRes] = await Promise.all([
    admin.from('rooms').select('location_id').eq('id', roomId).maybeSingle(),
    admin.from('organizations').select('hub_location_id').eq('id', orgId).maybeSingle(),
    admin
      .from('users')
      .select('id, name, email')
      .eq('organization_id', orgId)
      .in('role', ['owner', 'manager'])
      .is('removed_at', null),
    admin.from('locations').select('id, name').eq('organization_id', orgId).order('name'),
    admin
      .from('stock_requests')
      .select('recipient_user_id, recipient_location_id')
      .eq('organization_id', orgId)
      .eq('room_id', roomId)
      .or('recipient_user_id.not.is.null,recipient_location_id.not.is.null')
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle(),
  ]);
  // A failed recipient read must not dead-end the ask — the picker just falls back to
  // "unaddressed" (the ask still lands at the hub). Log, don't throw. `lastRes` is
  // included so a failed "last recipient used" read (which silently drops the default
  // pre-fill) still leaves a trace.
  for (const [which, r] of [
    ['room', roomRes],
    ['org', orgRes],
    ['people', peopleRes],
    ['buildings', buildingsRes],
    ['last', lastRes],
  ] as const) {
    if (r.error)
      logger.error('room-qr: loadGuestRecipients read failed', { which, error: r.error });
  }

  const ownLocation = roomRes.data?.location_id ?? null;
  const people: GuestRecipientOption[] = (peopleRes.data ?? []).map((u) => ({
    id: u.id,
    name: (u.name ?? '').trim() || deriveUserName(u.email),
  }));
  // Every building but the asker's own — you ask another building for stock, not yourself.
  const buildings: GuestRecipientOption[] = (buildingsRes.data ?? [])
    .filter((b) => b.id !== ownLocation)
    .map((b) => ({ id: b.id, name: b.name }));

  const peopleIds = new Set(people.map((p) => p.id));
  const buildingIds = new Set(buildings.map((b) => b.id));

  // Default: the last recipient this room actually used, if it's still offerable; else
  // the hub building; else nothing.
  let dflt: GuestRecipients['default'] = null;
  const lastUser = lastRes.data?.recipient_user_id ?? null;
  const lastBuilding = lastRes.data?.recipient_location_id ?? null;
  if (lastUser && peopleIds.has(lastUser)) dflt = { kind: 'user', id: lastUser };
  else if (lastBuilding && buildingIds.has(lastBuilding))
    dflt = { kind: 'building', id: lastBuilding };
  else {
    const hub = orgRes.data?.hub_location_id ?? null;
    if (hub && buildingIds.has(hub)) dflt = { kind: 'building', id: hub };
  }

  return { people, buildings, default: dflt };
}
