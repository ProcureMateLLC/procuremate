/**
 * How the item step names a room. Two buildings left without a room both get
 * the same default area name, so once the rooms span more than one building
 * the building goes beside it ("Main supply area · North wing"). A one-building
 * workspace is named after the business, so there the room stands alone.
 */
export function roomLabel(
  room: { name: string; buildingName?: string },
  rooms: readonly { name: string; buildingName?: string }[],
): string {
  const buildings = new Set(rooms.map((r) => r.buildingName).filter(Boolean));
  return buildings.size > 1 && room.buildingName
    ? `${room.name} · ${room.buildingName}`
    : room.name;
}

/**
 * Adds typed room names to the picked rooms, one per building. Used by the
 * "Add" button and by Continue, so a name typed but never added is kept rather
 * than silently replaced by the default area. In the one-area flow a new name
 * replaces the pick (there is one first area); in the multi-building flow it
 * joins the building's list. Blank text and names the building already has
 * (any case) change nothing.
 */
export function applyPendingRooms(
  roomsByBuilding: Readonly<Record<string, readonly string[]>>,
  pending: Readonly<Record<string, string>>,
  multiple: boolean,
): Record<string, string[]> {
  const next: Record<string, string[]> = {};
  for (const [id, rooms] of Object.entries(roomsByBuilding)) next[id] = [...rooms];
  for (const [id, raw] of Object.entries(pending)) {
    const name = raw.trim();
    if (!name) continue;
    const current = next[id] ?? [];
    if (current.some((room) => room.toLowerCase() === name.toLowerCase())) continue;
    next[id] = multiple ? [...current, name] : [name];
  }
  return next;
}

/**
 * The building list the onboarding commit sends to `/api/onboarding/confirm`.
 *
 * Every building must hold at least one room (the confirm route requires it and
 * every stock surface assumes it), but picking one is not a required step
 * (PM-638). A building the person left empty gets the business type's neutral
 * default area ('Main area'), which the rooms step names before the commit and
 * which can be renamed later in Locations. The id → name resolution happens here
 * because the id is client-only bookkeeping that keeps rooms attached across a
 * rename.
 */
export function buildConfirmBuildings(
  buildings: readonly { id: string; name: string }[],
  roomsByBuilding: Readonly<Record<string, readonly string[]>>,
  defaultArea: string,
): { name: string; rooms: string[] }[] {
  return buildings.map((building) => {
    const rooms = (roomsByBuilding[building.id] ?? [])
      .map((room) => room.trim())
      .filter((room) => room.length > 0);
    return { name: building.name.trim(), rooms: rooms.length > 0 ? rooms : [defaultArea] };
  });
}
