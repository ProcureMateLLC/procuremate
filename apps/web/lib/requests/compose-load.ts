/**
 * IO shell for the signed-in "Ask" compose sheet (PM-361 / PM-340).
 *
 * The shelf QR covers someone standing in a supply closet; it does not cover the
 * manager at a desk who needs stock for a satellite. This feeds their compose sheet
 * (#397): the buildings they can ask on behalf of, and what those buildings usually
 * ask for, each pre-filled with its habitual quantity.
 *
 * On-behalf-of, hub fulfils: the picker is the satellite building the request is FOR;
 * the hub always fulfils, exactly like the guest QR flow. So the write path reuses the
 * existing `room_qr_request_stock` writer (see app/api/requests/route.ts) — no second
 * ask primitive.
 *
 * The shaping (`scopeSources`, `toUsualHistory`) is pure and unit-tested; the reads are
 * a thin wrapper, keeping the pure/IO seam the rest of lib/requests follows.
 */
import type { SupabaseClient } from '@supabase/supabase-js';
import { logger } from '@/lib/logger';
import type { ComposeSource } from '@/components/requests/request-compose';
import { buildUsuals, type RoomHistoryEntry, type UsualItem } from './usuals';

interface Sb {
  from: SupabaseClient['from'];
}

/**
 * All of a building's inbound history is aggregated under one synthetic room key so
 * `buildUsuals` (which keys by destination room) yields the building's habit per
 * product. The building is the unit the compose asks in — it never picks a room.
 */
const BUILDING_KEY = 'building';

interface LocationRow {
  id: string;
  name: string;
}

/**
 * Which buildings a signed-in user may ask on behalf of, and which to start on.
 *
 * Home building set → only that one (`home_location_id`, the user's own building); unset →
 * every building. The hub is always dropped: it fulfils requests, it never makes them. Pure
 * so the scoping is tested without a database.
 */
export function scopeSources(
  locations: LocationRow[],
  opts: { homeLocationId: string | null; hubLocationId: string | null },
): { sources: ComposeSource[]; defaultSourceId?: string } {
  const askable = locations.filter((l) => l.id !== opts.hubLocationId);
  const scoped = opts.homeLocationId
    ? askable.filter((l) => l.id === opts.homeLocationId)
    : askable;
  const sources = scoped.map((l) => ({ id: l.id, name: l.name }));
  const defaultSourceId =
    opts.homeLocationId && sources.some((s) => s.id === opts.homeLocationId)
      ? opts.homeLocationId
      : sources[0]?.id;
  return { sources, defaultSourceId };
}

interface TransferRow {
  canonical_item_id: string | null;
  display_name: string | null;
  quantity: number | null;
  created_at: string;
}

/**
 * Shape a building's inbound transfers into `buildUsuals` history. Only canonically-keyed
 * products survive: the request writer needs a real product id, so a usual we could not
 * actually fulfil would be a dead-end chip. All rows collapse onto BUILDING_KEY so the
 * habit is read at the building level. Pure.
 */
export function toUsualHistory(rows: TransferRow[]): RoomHistoryEntry[] {
  const history: RoomHistoryEntry[] = [];
  for (const t of rows) {
    if (!t.canonical_item_id) continue;
    history.push({
      productKey: t.canonical_item_id,
      productName: t.display_name ?? '—',
      toRoomId: BUILDING_KEY,
      quantity: t.quantity ?? 0,
      at: t.created_at,
    });
  }
  return history;
}

async function loadSources(
  sb: Sb,
  organizationId: string,
  opts: { homeLocationId: string | null; hubLocationId: string | null },
): Promise<{ sources: ComposeSource[]; defaultSourceId?: string }> {
  const { data, error } = await sb
    .from('locations')
    .select('id, name')
    .eq('organization_id', organizationId)
    .order('name');
  if (error) {
    logger.error('requests: loadSources failed', { error });
    throw new Error(error.message);
  }
  return scopeSources(data ?? [], opts);
}

export async function loadUsuals(
  sb: Sb,
  organizationId: string,
  homeLocationId: string | null,
): Promise<UsualItem[]> {
  // Whose inbound history counts: the home building's rooms, or every room when the
  // user has no home building set.
  let roomIds: string[] | null = null;
  if (homeLocationId) {
    const { data: rooms, error: roomsErr } = await sb
      .from('rooms')
      .select('id')
      .eq('organization_id', organizationId)
      .eq('location_id', homeLocationId);
    if (roomsErr) {
      logger.error('requests: loadUsuals rooms failed', { error: roomsErr });
      throw new Error(roomsErr.message);
    }
    roomIds = (rooms ?? []).map((r) => r.id as string);
    if (roomIds.length === 0) return [];
  }

  let query = sb
    .from('transfers')
    .select('canonical_item_id, display_name, quantity, created_at')
    .eq('organization_id', organizationId)
    .order('created_at', { ascending: false })
    .limit(500);
  if (roomIds) query = query.in('to_room_id', roomIds);

  const { data, error } = await query;
  if (error) {
    logger.error('requests: loadUsuals failed', { error });
    throw new Error(error.message);
  }
  return buildUsuals(toUsualHistory(data ?? []), BUILDING_KEY);
}

interface CatalogRow {
  canonical_item_id: string | null;
  display_name: string | null;
}

/**
 * Everything the signed-in compose sheet can search. Only canonical products are
 * included: `/api/requests` accepts canonical UUIDs and resolves the destination
 * room server-side, so name-only rows would be a search result that cannot be sent.
 */
export async function loadRequestCatalog(sb: Sb, organizationId: string): Promise<UsualItem[]> {
  const { data, error } = await sb
    .from('inventory_items')
    .select('canonical_item_id, display_name')
    .eq('organization_id', organizationId)
    .is('removed_at', null)
    .order('display_name');
  if (error) {
    logger.error('requests: loadRequestCatalog failed', { error });
    throw new Error(error.message);
  }

  const byProduct = new Map<string, string>();
  for (const row of (data ?? []) as CatalogRow[]) {
    if (!row.canonical_item_id || byProduct.has(row.canonical_item_id)) continue;
    byProduct.set(row.canonical_item_id, row.display_name ?? '—');
  }

  return [...byProduct].map(([productKey, productName]) => ({
    productKey,
    productName,
    suggested: null,
  }));
}

export interface RequestComposeSeed {
  usuals: UsualItem[];
  catalog: UsualItem[];
  sources: ComposeSource[];
  defaultSourceId?: string;
}

/**
 * Everything the compose launcher needs, in one read: what you can ask for, where you
 * can ask for it, and where to start. Empty `sources` disables the launcher with a
 * reason rather than hiding it — an org with no satellite yet can't request, and the
 * button says so.
 */
export async function loadRequestComposeSeed(
  sb: Sb,
  organizationId: string,
  userId: string,
): Promise<RequestComposeSeed> {
  const [meRes, orgRes] = await Promise.all([
    sb.from('users').select('home_location_id').eq('id', userId).maybeSingle(),
    sb.from('organizations').select('hub_location_id').eq('id', organizationId).maybeSingle(),
  ]);
  if (meRes.error) {
    logger.error('requests: compose seed user read failed', { error: meRes.error });
    throw new Error(meRes.error.message);
  }
  if (orgRes.error) {
    logger.error('requests: compose seed org read failed', { error: orgRes.error });
    throw new Error(orgRes.error.message);
  }
  const homeLocationId = (meRes.data?.home_location_id as string | null) ?? null;
  const hubLocationId = (orgRes.data?.hub_location_id as string | null) ?? null;

  const [sources, usuals, catalog] = await Promise.all([
    loadSources(sb, organizationId, { homeLocationId, hubLocationId }),
    loadUsuals(sb, organizationId, homeLocationId),
    loadRequestCatalog(sb, organizationId),
  ]);
  return { usuals, catalog, sources: sources.sources, defaultSourceId: sources.defaultSourceId };
}
