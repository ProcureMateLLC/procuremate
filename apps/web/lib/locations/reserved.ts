/**
 * Reserved system rooms. These are auto-created, always present, and can't be
 * renamed, moved, deleted, or assigned a camera — the UI hides those actions and
 * the DB guards (delete_room / rename_room / set_room_camera) reject them.
 *
 * - "Unassigned" — the generic catch-all for unplaced stock.
 * - "Receiving"  — invoice check-in intake; new deliveries land here to be placed
 *   (PM-275).
 *
 * Matched by lowercased name (the same key the DB helpers use), so this stays the
 * single source of truth for "is this a system room" across every surface.
 */
export type ReservedRoomKind = 'unassigned' | 'receiving' | null;

export function reservedRoomKind(name: string): ReservedRoomKind {
  const normalized = name.trim().toLowerCase();
  if (normalized === 'unassigned') return 'unassigned';
  if (normalized === 'receiving') return 'receiving';
  return null;
}

export function isReservedRoomName(name: string): boolean {
  return reservedRoomKind(name) !== null;
}
