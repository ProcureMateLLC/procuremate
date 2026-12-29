/**
 * The pick list (PM-347): everything approved and on its way OUT of the hub, grouped by
 * where it's going. Approval is a promise; this is the promise made physical — what to
 * put in a box, where it goes, who asked, and how long they've waited.
 *
 * Pure + Supabase-free. The IO shell (pick-list-load.ts) reads the rows and the room
 * names, then calls buildPickList. Two statuses live here: `approved` is still on the
 * shelf waiting to be sent; `in_transit` has left and is waiting on the asker to confirm
 * arrival. Marking sent flips the first to the second and moves no counts.
 */

export type PickStatus = 'approved' | 'in_transit';

export interface PickLine {
  requestId: string;
  productName: string;
  quantity: number;
  /** Who asked — a person, not a ticket. */
  requestedBy: string;
  status: PickStatus;
  /** When the ask was made, for "how long they've waited". */
  requestedAt: string;
}

export interface PickGroup {
  /** Where it's going — the asking room and its building, so two "Storage" rooms in
   *  different buildings never blur together. */
  toRoomId: string;
  roomName: string;
  buildingName: string | null;
  lines: PickLine[];
  /** Still-to-send count, so the group can lead with what needs doing. */
  toSend: number;
}

export interface RawPickRow {
  requestId: string;
  productName: string;
  quantity: number;
  requestedByName: string | null;
  toRoomId: string;
  roomName: string;
  buildingName: string | null;
  status: PickStatus;
  requestedAt: string;
}

/**
 * Group the approved/in-transit rows by destination room. Rooms with something still to
 * send lead; within a group the still-to-send lines come first, then oldest-first so the
 * longest wait is on top. A group that is entirely in-transit still shows (you're waiting
 * on the asker to confirm), but sinks below the ones that need packing.
 */
export function buildPickList(rows: RawPickRow[]): PickGroup[] {
  const byRoom = new Map<string, PickGroup>();
  for (const r of rows) {
    let g = byRoom.get(r.toRoomId);
    if (!g) {
      g = {
        toRoomId: r.toRoomId,
        roomName: r.roomName,
        buildingName: r.buildingName,
        lines: [],
        toSend: 0,
      };
      byRoom.set(r.toRoomId, g);
    }
    const asker = (r.requestedByName ?? '').trim();
    g.lines.push({
      requestId: r.requestId,
      productName: r.productName,
      quantity: r.quantity,
      requestedBy: asker || 'Someone',
      status: r.status,
      requestedAt: r.requestedAt,
    });
    if (r.status === 'approved') g.toSend += 1;
  }

  const oldestFirst = (a: PickLine, b: PickLine) =>
    Date.parse(a.requestedAt) - Date.parse(b.requestedAt);

  for (const g of byRoom.values()) {
    g.lines.sort((a, b) => {
      // To-send before already-sent; then the longest wait on top.
      if (a.status !== b.status) return a.status === 'approved' ? -1 : 1;
      return oldestFirst(a, b);
    });
  }

  // Groups with packing to do lead; ties broken by name for a stable order.
  return [...byRoom.values()].sort((a, b) => {
    if ((b.toSend > 0 ? 1 : 0) !== (a.toSend > 0 ? 1 : 0)) return b.toSend - a.toSend;
    return a.roomName.localeCompare(b.roomName);
  });
}
