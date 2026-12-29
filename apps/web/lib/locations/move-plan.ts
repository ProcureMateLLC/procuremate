/**
 * Pure model behind the room-QR batch move screen (PM-333): validate a set of
 * {item, quantity} lines against what's on the shelf, present destinations so two
 * same-named rooms can't be confused, and describe the outcome honestly.
 *
 * Supabase-free, so it unit-tests without a DB; the IO lives in the caller
 * (`guest-move.tsx` fetches, `/api/room-qr/move` writes). Note the server does
 * NOT run `validateMoveLines` — the route re-validates with its own Zod schema
 * and the RPC re-checks on-hand per line, so this is the client's guard, not the
 * authority.
 *
 * Only `guest-move.tsx` uses it today. The other move surfaces each cover two of
 * the three things the hub needs and not the third — MoveQuantityDialog is one
 * item at a chosen quantity, bulk-transfer is many items at full on-hand — and
 * folding them onto this model is deliberately NOT done here: it changes their
 * prop contracts across several server pages. `groupRoomsByBuilding` is the piece
 * they most want (MoveQuantityDialog still renders the flat, building-less room
 * list that sent a Harbor order to the wrong facility).
 */

/** A row of stock in the source room, as offered to the mover. */
export interface MoveCandidate {
  itemId: string;
  displayName: string;
  quantityOnHand: number;
}

/** One "move this much of this" instruction. */
export interface MoveLine {
  itemId: string;
  quantity: number;
}

interface MoveLineError {
  itemId: string;
  message: string;
}

export type ValidateResult =
  | { ok: true; lines: MoveLine[]; errors: [] }
  | { ok: false; lines: MoveLine[]; errors: MoveLineError[] };

/**
 * Check every requested line against the room's stock. Returns *all* problems
 * rather than the first, so a 15-line order surfaces its mistakes in one pass
 * instead of one refused submit at a time.
 */
export function validateMoveLines(lines: MoveLine[], stock: MoveCandidate[]): ValidateResult {
  if (lines.length === 0) {
    return { ok: false, lines: [], errors: [{ itemId: '', message: 'Pick at least one item.' }] };
  }
  const byId = new Map(stock.map((s) => [s.itemId, s]));
  const errors: MoveLineError[] = [];
  for (const line of lines) {
    const candidate = byId.get(line.itemId);
    if (!candidate) {
      errors.push({ itemId: line.itemId, message: 'That item is no longer in this room.' });
      continue;
    }
    if (!Number.isInteger(line.quantity) || line.quantity <= 0) {
      errors.push({
        itemId: line.itemId,
        message: `Enter how many ${candidate.displayName} to move.`,
      });
      continue;
    }
    if (line.quantity > candidate.quantityOnHand) {
      errors.push({
        itemId: line.itemId,
        message: `Only ${candidate.quantityOnHand} of ${candidate.displayName} on hand.`,
      });
    }
  }
  return errors.length > 0 ? { ok: false, lines, errors } : { ok: true, lines, errors: [] };
}

/**
 * A destination room, carrying the building it sits in.
 *
 * `building` is one value, not a loose id/name pair: every room has one
 * (`rooms.location_id` is NOT NULL since migration 0077, and `create_room`
 * makes a "Main building" if the org has none). Keeping the pair atomic is what
 * stops `{id, name: null}` — which grouped under a real id but *labelled*
 * itself "Unassigned", producing two identically-named groups in the one picker
 * built to prevent identical names.
 */
export interface DestinationRoom {
  roomId: string;
  name: string;
  building: { id: string; name: string };
}

export interface DestinationGroup {
  buildingId: string;
  buildingName: string;
  rooms: DestinationRoom[];
}

/**
 * Group destinations under their building, both sorted by name. The flat
 * org-wide list this replaces rendered nothing but the room name, so two
 * facilities with a "Storage" room were indistinguishable — a real Harbor order
 * went to the wrong facility that way.
 */
export function groupRoomsByBuilding(rooms: DestinationRoom[]): DestinationGroup[] {
  const groups = new Map<string, DestinationGroup>();
  for (const room of rooms) {
    const existing = groups.get(room.building.id);
    if (existing) {
      existing.rooms.push(room);
      continue;
    }
    groups.set(room.building.id, {
      buildingId: room.building.id,
      buildingName: room.building.name,
      rooms: [room],
    });
  }
  return [...groups.values()]
    .map((g) => ({ ...g, rooms: [...g.rooms].sort((a, b) => a.name.localeCompare(b.name)) }))
    .sort((a, b) => a.buildingName.localeCompare(b.buildingName));
}
