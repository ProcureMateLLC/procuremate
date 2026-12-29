import { buildUsuals, type RoomHistoryEntry } from '@/lib/requests/usuals';

/**
 * A product a guest can request into the scanned room (PM-341).
 *
 * `productKey` is ALWAYS a real `canonical_item_id`. That id is the key the hub
 * matches its own stock on when it fulfils the ask (`receive_request` joins on it),
 * and it is what the `room_qr_request_stock` RPC binds as a `uuid`. A product with
 * no canonical id is therefore both unfulfillable and un-writable, so it is never
 * offered — see `buildGuestRequestables`.
 */
export interface GuestRequestable {
  productKey: string;
  productName: string;
  suggested?: { quantity: number; basis: 'usual' | 'last' };
}

/** A past move into the scanned room, as read from `transfers`. */
export interface RequestableHistoryRow {
  canonical_item_id: string | null;
  display_name: string | null;
  quantity: number | null;
  to_room_id: string | null;
  created_at: string;
}

/** A distinct product in the org's catalogue, as read from `inventory_items`. */
export interface RequestableCatalogRow {
  canonical_item_id: string | null;
  display_name: string | null;
}

/**
 * Shape a room's move history + the org catalogue into requestable products: the
 * room's "usuals" (each pre-filled with the quantity it habitually gets) first,
 * then the rest of the org's distinct products name-sorted so search reaches
 * anything a satellite might need.
 *
 * Only products with a real `canonical_item_id` survive. Offering one without it
 * used to hand the client a `name:<name>` key, which then (a) crashed the request
 * RPC — its `p_canonical_item_id` is a `uuid`, and Postgres rejects the cast before
 * the body runs — and (b) could never be fulfilled, since the hub matches its stock
 * on that same canonical id. An un-requestable row is a dead end, so it must never
 * reach the screen.
 *
 * Pure + Supabase-free.
 */
export function buildGuestRequestables(
  historyRows: RequestableHistoryRow[],
  catalogRows: RequestableCatalogRow[],
  roomId: string,
): GuestRequestable[] {
  const history: RoomHistoryEntry[] = [];
  for (const t of historyRows) {
    if (t.canonical_item_id == null) continue;
    history.push({
      productKey: t.canonical_item_id,
      productName: t.display_name ?? '—',
      toRoomId: t.to_room_id ?? roomId,
      quantity: t.quantity ?? 0,
      at: t.created_at,
    });
  }

  const usuals = buildUsuals(history, roomId);
  const seen = new Set(usuals.map((u) => u.productKey));
  const out: GuestRequestable[] = usuals.map((u) => ({
    productKey: u.productKey,
    productName: u.productName,
    suggested: u.suggested
      ? { quantity: u.suggested.quantity, basis: u.suggested.basis }
      : undefined,
  }));

  // The rest of the org's distinct products, name-sorted, so search reaches anything
  // the usuals don't already offer.
  const catalog = new Map<string, string>();
  for (const r of catalogRows) {
    if (r.canonical_item_id == null) continue;
    if (seen.has(r.canonical_item_id) || catalog.has(r.canonical_item_id)) continue;
    catalog.set(r.canonical_item_id, r.display_name ?? '—');
  }
  for (const [productKey, productName] of [...catalog].sort((a, b) => a[1].localeCompare(b[1]))) {
    out.push({ productKey, productName });
  }
  return out;
}
