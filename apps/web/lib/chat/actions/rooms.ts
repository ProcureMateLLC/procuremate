/**
 * Rooms (the `rooms` table, behind the legacy /api/locations/** URLs): the
 * Argus tools for the room routes. `list-rooms` grounds the writes and flags
 * the reserved system rooms (Unassigned, Receiving) so the model never offers
 * to rename or remove them; `room-qr-link` mirrors GET /api/rooms/[id]/qr.
 * Writes call the same `lib/locations/writes` RPC wrappers and audit exactly
 * as the routes do; every one is admin-only, as every room route refuses staff.
 */
import { z } from 'zod';
import { audit } from '@/lib/audit/log';
import { ToolError } from '@/lib/chat/sanitize';
import { getEnv } from '@/lib/env';
import { pluralizeUnit } from '@/lib/inventory/units';
import { listBuildings } from '@/lib/locations/building-reads';
import { listLocations } from '@/lib/locations/reads';
import { reservedRoomKind } from '@/lib/locations/reserved';
import { createLocation, deleteLocation, renameLocation } from '@/lib/locations/writes';
import { loadRoomQr, RoomQrError, roomQrUrl } from '@/lib/room-qr/manage';
import { toTitleCase } from '@/lib/text/title-case';
import { findBuilding } from './buildings';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

interface RoomInfo {
  id: string;
  name: string;
  buildingId: string | null;
  buildingName: string | null;
  /** Unassigned / Receiving: never renamed or removed. */
  reserved: boolean;
}

/** Every room with its building's name, in the Locations page's own order. */
async function loadRooms(ctx: ActionContext): Promise<RoomInfo[]> {
  const orgId = ctx.session.organizationId;
  const [rooms, buildings] = await Promise.all([
    listLocations(ctx.sb, orgId),
    listBuildings(ctx.sb, orgId),
  ]);
  const names = new Map(buildings.map((b) => [b.id, b.name]));
  return rooms.map((r) => ({
    id: r.id,
    name: r.name,
    buildingId: r.buildingId,
    buildingName: r.buildingId ? (names.get(r.buildingId) ?? null) : null,
    reserved: reservedRoomKind(r.name) !== null,
  }));
}

async function findRoom(ctx: ActionContext, roomId: string): Promise<RoomInfo> {
  const room = (await loadRooms(ctx)).find((r) => r.id === roomId);
  if (!room) throw new ToolError('not found', 'No such room — list-rooms shows the ids.');
  return room;
}

function buildingRow(room: RoomInfo): { label: string; value: string }[] {
  return room.buildingName ? [{ label: 'Building', value: room.buildingName }] : [];
}

const listRoomsInput = z.object({
  building: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Only rooms in the building whose name contains this (case-insensitive).'),
});

export const listRoomsRead: ReadDefinition<z.infer<typeof listRoomsInput>> = {
  tool: {
    name: 'list-rooms',
    description:
      "The workspace's rooms (id, name, buildingId, buildingName, reserved), optionally filtered to one building. Use for 'what rooms are in X', and to ground rename-room, remove-room, and room-qr-link by id. A room with reserved: true (Unassigned, Receiving) is a system room — never offer to rename or remove it.",
    inputSchema: listRoomsInput,
  },
  async run(ctx, { building }) {
    const needle = building?.toLowerCase();
    const rooms = (await loadRooms(ctx)).filter(
      (r) => !needle || (r.buildingName?.toLowerCase().includes(needle) ?? false),
    );
    return { data: { rooms }, resultCount: rooms.length };
  },
};

const roomIdInput = z.object({ roomId: z.string().uuid().describe('From list-rooms.') });
type RoomIdInput = z.infer<typeof roomIdInput>;

export const roomQrLinkRead: ReadDefinition<RoomIdInput> = {
  tool: {
    name: 'room-qr-link',
    adminOnly: true,
    description:
      "A room's guest QR link — the page a scanned code opens for counting and requesting stock without signing in. Ground the roomId with list-rooms first. Read-only: when the room has no code yet this says so; a code is created from the room page, not here. Owners and managers only.",
    inputSchema: roomIdInput,
  },
  async run(ctx, { roomId }) {
    let room;
    try {
      room = await loadRoomQr(ctx.sb, ctx.session.organizationId, roomId);
    } catch (err) {
      if (err instanceof RoomQrError)
        throw new ToolError('not found', 'No such room — list-rooms shows the ids.');
      throw err;
    }
    const exists = room.qr_token !== null;
    return {
      data: {
        roomName: room.name,
        exists,
        enabled: room.qr_enabled,
        // The same origin rule as the GET route: the configured public URL, else the request's.
        url:
          room.qr_token === null
            ? null
            : roomQrUrl(getEnv().NEXT_PUBLIC_APP_URL || ctx.origin, room.qr_token),
        ...(exists
          ? {}
          : { note: 'This room has no QR code yet; one is created from the room page.' }),
      },
      resultCount: exists ? 1 : 0,
    };
  },
};

// The route title-cases a name inside its Zod schema (`locationCreateSchema`'s
// `.transform(toTitleCase)`). The tool schema keeps `name` a bare string and
// build title-cases instead: the tool-to-JSON-schema converter renders a
// transformed field as an untyped {} for the model, losing the one type that
// matters here. Both surfaces still store the same thing.
const roomName = z.string().trim().min(1).max(120);

const addRoomInput = z.object({
  name: roomName,
  buildingId: z
    .string()
    .uuid()
    .optional()
    .describe('From list-buildings. May be omitted when the workspace has one building.'),
});
const addRoomPayload = z.object({ name: roomName, buildingId: z.string().uuid() });

export const addRoom: ActionDefinition<
  z.infer<typeof addRoomInput>,
  z.infer<typeof addRoomPayload>
> = {
  kind: 'room.add',
  tool: {
    name: 'add-room',
    adminOnly: true,
    description:
      'Add a room to a building. Ground the buildingId with list-buildings; with more than one building and none given, this asks which. Refuses a reserved name (Unassigned, Receiving) and a name already used in that building. Owners and managers only. Stages a card the user confirms; does not add items or a camera.',
    inputSchema: addRoomInput,
  },
  payloadSchema: addRoomPayload,

  async build(ctx, { name: typed, buildingId }) {
    const name = toTitleCase(typed);
    if (reservedRoomKind(name) !== null)
      throw new ToolError('invalid input', `${name} is a reserved room name`);
    const orgId = ctx.session.organizationId;
    const [rooms, buildings] = await Promise.all([
      listLocations(ctx.sb, orgId),
      listBuildings(ctx.sb, orgId),
    ]);
    let building;
    if (buildingId) {
      building = buildings.find((b) => b.id === buildingId);
      if (!building)
        throw new ToolError('not found', 'No such building — list-buildings shows the ids.');
    } else if (buildings.length > 1) {
      // Not a guess: the model asks, then calls again with the id.
      throw new ToolError(
        'invalid input',
        `Which building? ${buildings.map((b) => b.name).join(', ')}`,
      );
    } else {
      building = buildings[0];
      if (!building) throw new ToolError('invalid input', 'Add a building first');
    }
    // create_room refuses a duplicate within the building; said here so the
    // model can relay it before the card.
    const target = building;
    const clash = rooms.find(
      (r) => r.buildingId === target.id && r.name.toLowerCase() === name.toLowerCase(),
    );
    if (clash)
      throw new ToolError('invalid input', `${target.name} already has a room named ${clash.name}`);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'room.add',
        display: {
          title: `Add room ${name}`,
          rows: [
            { label: 'Room', value: name },
            { label: 'Building', value: target.name },
          ],
        },
        payload: { name, buildingId: target.id },
      },
    };
  },

  async confirm(ctx, { name, buildingId }) {
    const building = await findBuilding(ctx, buildingId);
    let id: string;
    try {
      id = await createLocation(ctx.sb, name, buildingId);
    } catch (err) {
      throw refusalToToolError(err);
    }
    await audit(ctx.session, 'room_created', {
      target_type: 'room',
      target_id: id,
      metadata: { name },
    });
    return `✓ Added room ${name} to ${building.name}.`;
  },
};

const renameRoomInput = z.object({
  roomId: z.string().uuid().describe('From list-rooms.'),
  name: roomName,
});
type RenameRoomInput = z.infer<typeof renameRoomInput>;

export const renameRoom: ActionDefinition<RenameRoomInput, RenameRoomInput> = {
  kind: 'room.rename',
  tool: {
    name: 'rename-room',
    adminOnly: true,
    description:
      'Rename a room. Ground the roomId with list-rooms first. Refuses the reserved rooms (Unassigned, Receiving) and a reserved name. Keeps the room’s items and cameras. Owners and managers only. Stages a card the user confirms.',
    inputSchema: renameRoomInput,
  },
  payloadSchema: renameRoomInput,

  async build(ctx, { roomId, name: typed }) {
    const room = await findRoom(ctx, roomId);
    const name = toTitleCase(typed);
    if (room.reserved)
      throw new ToolError('invalid input', `${room.name} is a reserved room and can't be renamed`);
    if (reservedRoomKind(name) !== null)
      throw new ToolError('invalid input', `${name} is a reserved room name`);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'room.rename',
        display: {
          title: `Rename ${room.name} to ${name}`,
          rows: [
            { label: 'From', value: room.name },
            { label: 'To', value: name },
            ...buildingRow(room),
          ],
        },
        payload: { roomId, name },
      },
    };
  },

  async confirm(ctx, { roomId, name }) {
    // Read fresh rather than carried in the payload: the receipt names the
    // room as it is now, and an id that is not this org's stops here.
    const room = await findRoom(ctx, roomId);
    try {
      await renameLocation(ctx.sb, roomId, name);
    } catch (err) {
      throw refusalToToolError(err);
    }
    await audit(ctx.session, 'room_renamed', {
      target_type: 'room',
      target_id: roomId,
      metadata: { name },
    });
    return `✓ Renamed ${room.name} to ${name}.`;
  },
};

export const removeRoom: ActionDefinition<RoomIdInput, RoomIdInput> = {
  kind: 'room.remove',
  tool: {
    name: 'remove-room',
    adminOnly: true,
    description:
      'Remove a room. Ground the roomId with list-rooms first. Its items are moved to Unassigned (never lost) and its cameras detached; the reserved rooms (Unassigned, Receiving) are refused. Owners and managers only. Stages a card the user confirms.',
    inputSchema: roomIdInput,
  },
  payloadSchema: roomIdInput,

  async build(ctx, { roomId }) {
    const room = await findRoom(ctx, roomId);
    if (room.reserved)
      throw new ToolError('invalid input', `${room.name} is a reserved room and can't be removed`);
    // delete_room moves every live item to Unassigned; the card says how many
    // so the user knows what will move before confirming.
    const { count, error } = await ctx.sb
      .from('inventory_items')
      .select('id', { count: 'exact', head: true })
      .eq('organization_id', ctx.session.organizationId)
      .eq('room_id', roomId)
      .is('removed_at', null);
    if (error) throw new Error(error.message);
    const items = count ?? 0;
    const moving =
      items === 0
        ? 'The room is empty.'
        : `${items} ${pluralizeUnit('item', items)} ${items === 1 ? 'moves' : 'move'} to Unassigned; a product already in Unassigned merges into that row.`;
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'room.remove',
        display: {
          title: `Remove room ${room.name}`,
          rows: [
            { label: 'Room', value: room.name },
            ...buildingRow(room),
            { label: 'Items', value: String(items) },
          ],
          consequence: `${moving} Cameras in the room are detached.`,
        },
        payload: { roomId },
      },
    };
  },

  async confirm(ctx, { roomId }) {
    const room = await findRoom(ctx, roomId);
    let result;
    try {
      result = await deleteLocation(ctx.sb, roomId);
    } catch (err) {
      throw refusalToToolError(err);
    }
    await audit(ctx.session, 'room_deleted', {
      target_type: 'room',
      target_id: roomId,
      metadata: { reassigned_items: result.reassigned, consolidated: result.merged },
    });
    return `✓ Removed room ${room.name} — moved ${result.reassigned} ${pluralizeUnit('item', result.reassigned)} to Unassigned (${result.merged} merged).`;
  },
};
