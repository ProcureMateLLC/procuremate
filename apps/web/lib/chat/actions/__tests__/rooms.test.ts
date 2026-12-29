import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import { addRoom, listRoomsRead, removeRoom, renameRoom, roomQrLinkRead } from '../rooms';
import type { ActionContext } from '../index';
import type * as RoomQrManage from '@/lib/room-qr/manage';

/** A field as the tool-schema converter sees it: only a bare ZodString reaches the model typed. */
function field(schema: z.ZodType, key: string): unknown {
  return (schema as unknown as z.ZodObject).shape[key];
}

vi.mock('@/lib/locations/reads', () => ({ listLocations: vi.fn() }));
vi.mock('@/lib/locations/building-reads', () => ({ listBuildings: vi.fn() }));
vi.mock('@/lib/locations/writes', () => ({
  createLocation: vi.fn(),
  renameLocation: vi.fn(),
  deleteLocation: vi.fn(),
}));
// RoomQrError and roomQrUrl stay real; only the read is faked.
vi.mock('@/lib/room-qr/manage', async (importOriginal) => ({
  ...(await importOriginal<typeof RoomQrManage>()),
  loadRoomQr: vi.fn(),
}));
vi.mock('@/lib/env', () => ({ getEnv: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ audit: vi.fn().mockResolvedValue(undefined) }));

import { listLocations } from '@/lib/locations/reads';
import { listBuildings } from '@/lib/locations/building-reads';
import { createLocation, deleteLocation, renameLocation } from '@/lib/locations/writes';
import { loadRoomQr, RoomQrError } from '@/lib/room-qr/manage';
import { getEnv } from '@/lib/env';
import { audit } from '@/lib/audit/log';

const MAIN = '11111111-1111-4111-8111-111111111111';
const ANNEX = '22222222-2222-4222-8222-222222222222';
const KITCHEN = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PANTRY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const UNASSIGNED = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

const session = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as ActionContext['session'];

const ctx = {
  sb: { from: vi.fn(), rpc: vi.fn() },
  session,
  origin: 'http://test',
} as unknown as ActionContext;

function buildings(rows: { id: string; name: string }[]) {
  vi.mocked(listBuildings).mockResolvedValue(
    rows.map((r, i) => ({ ...r, address: null, sortOrder: i, roomCount: 0 })),
  );
}
function rooms(rows: { id: string; name: string; buildingId: string | null }[]) {
  vi.mocked(listLocations).mockResolvedValue(
    rows.map((r, i) => ({
      ...r,
      sortOrder: i,
      cameraIds: [],
      cameraLive: false,
      cameraLastSeenAt: null,
    })),
  );
}

/** An `inventory_items` count answering `count`, recording the filters applied. */
function ctxWithItemCount(count: number) {
  const filters: [string, unknown[]][] = [];
  const chain: Record<string, unknown> = {
    then: (resolve: (r: { count: number; error: null }) => unknown) =>
      resolve({ count, error: null }),
  };
  for (const fn of ['select', 'eq', 'is'] as const) {
    chain[fn] = vi.fn((...args: unknown[]) => {
      filters.push([fn, args]);
      return chain;
    });
  }
  const sb = { from: vi.fn(() => chain), rpc: vi.fn() };
  return { ctx: { sb, session, origin: 'http://test' } as unknown as ActionContext, sb, filters };
}

beforeEach(() => {
  vi.clearAllMocks();
  buildings([
    { id: MAIN, name: 'Main Building' },
    { id: ANNEX, name: 'Annex' },
  ]);
  rooms([
    { id: KITCHEN, name: 'Kitchen', buildingId: MAIN },
    { id: PANTRY, name: 'Pantry', buildingId: ANNEX },
    { id: UNASSIGNED, name: 'Unassigned', buildingId: null },
  ]);
  vi.mocked(getEnv).mockReturnValue({ NEXT_PUBLIC_APP_URL: '' } as ReturnType<typeof getEnv>);
});

describe('listRoomsRead', () => {
  it('joins rooms to their building names and flags the reserved rooms', async () => {
    await expect(listRoomsRead.run(ctx, {})).resolves.toEqual({
      data: {
        rooms: [
          {
            id: KITCHEN,
            name: 'Kitchen',
            buildingId: MAIN,
            buildingName: 'Main Building',
            reserved: false,
          },
          { id: PANTRY, name: 'Pantry', buildingId: ANNEX, buildingName: 'Annex', reserved: false },
          {
            id: UNASSIGNED,
            name: 'Unassigned',
            buildingId: null,
            buildingName: null,
            reserved: true,
          },
        ],
      },
      resultCount: 3,
    });
    expect(listLocations).toHaveBeenCalledWith(ctx.sb, 'org-1');
    expect(listBuildings).toHaveBeenCalledWith(ctx.sb, 'org-1');
  });

  it('filters to one building by name, case-insensitively', async () => {
    const r = await listRoomsRead.run(ctx, { building: 'annex' });
    expect(r.resultCount).toBe(1);
    expect(r.data).toEqual({
      rooms: [
        { id: PANTRY, name: 'Pantry', buildingId: ANNEX, buildingName: 'Annex', reserved: false },
      ],
    });
  });
});

describe('roomQrLinkRead', () => {
  it('is admin-only, like GET /api/rooms/[id]/qr', () => {
    expect(roomQrLinkRead.tool.adminOnly).toBe(true);
  });

  it('builds the guest URL from the configured public URL, like the route', async () => {
    vi.mocked(getEnv).mockReturnValue({
      NEXT_PUBLIC_APP_URL: 'https://www.procuremateai.com',
    } as ReturnType<typeof getEnv>);
    vi.mocked(loadRoomQr).mockResolvedValueOnce({
      id: KITCHEN,
      name: 'Kitchen',
      qr_token: 'tok1',
      qr_enabled: true,
      updated_at: '2026-09-11T00:00:00Z',
    });
    await expect(roomQrLinkRead.run(ctx, { roomId: KITCHEN })).resolves.toEqual({
      data: {
        roomName: 'Kitchen',
        exists: true,
        enabled: true,
        url: 'https://www.procuremateai.com/r/tok1',
      },
      resultCount: 1,
    });
    expect(loadRoomQr).toHaveBeenCalledWith(ctx.sb, 'org-1', KITCHEN);
  });

  it('falls back to the request origin when no public URL is configured', async () => {
    vi.mocked(loadRoomQr).mockResolvedValueOnce({
      id: KITCHEN,
      name: 'Kitchen',
      qr_token: 'tok1',
      qr_enabled: false,
      updated_at: '2026-09-11T00:00:00Z',
    });
    await expect(roomQrLinkRead.run(ctx, { roomId: KITCHEN })).resolves.toMatchObject({
      data: { url: 'http://test/r/tok1', enabled: false },
    });
  });

  it('says a room has no code yet, and where one is made, instead of a link', async () => {
    vi.mocked(loadRoomQr).mockResolvedValueOnce({
      id: PANTRY,
      name: 'Pantry',
      qr_token: null,
      qr_enabled: false,
      updated_at: '2026-09-11T00:00:00Z',
    });
    await expect(roomQrLinkRead.run(ctx, { roomId: PANTRY })).resolves.toEqual({
      data: {
        roomName: 'Pantry',
        exists: false,
        enabled: false,
        url: null,
        note: 'This room has no QR code yet; one is created from the room page.',
      },
      resultCount: 0,
    });
  });

  it("turns the loader's not-found into guidance for the model", async () => {
    vi.mocked(loadRoomQr).mockRejectedValueOnce(
      new RoomQrError('Room not found', 404, 'not_found'),
    );
    await expect(roomQrLinkRead.run(ctx, { roomId: UNKNOWN })).rejects.toMatchObject({
      category: 'not found',
      detail: 'No such room — list-rooms shows the ids.',
    });
  });
});

describe('addRoom', () => {
  // A transformed name would reach the model as an untyped {}: the schema keeps
  // it a bare string (trimmed, never blank) and build title-cases instead.
  it('keeps the name a bare string for the model, on add and rename alike', () => {
    expect(field(addRoom.tool.inputSchema, 'name')).toBeInstanceOf(z.ZodString);
    expect(field(renameRoom.tool.inputSchema, 'name')).toBeInstanceOf(z.ZodString);
    expect(addRoom.tool.inputSchema.safeParse({ name: ' break  ROOM ' })).toMatchObject({
      success: true,
      data: { name: 'break  ROOM' },
    });
    expect(addRoom.tool.inputSchema.safeParse({ name: '  ' }).success).toBe(false);
  });

  it('title-cases the name in build, as POST /api/locations stores it', async () => {
    const r = await addRoom.build(ctx, { name: 'break  ROOM', buildingId: ANNEX });
    expect(r.kind === 'write' && r.proposal.tool === 'action' && r.proposal).toMatchObject({
      display: { title: 'Add room Break Room' },
      payload: { name: 'Break Room', buildingId: ANNEX },
    });
  });

  it('stages the room in the named building', async () => {
    const r = await addRoom.build(ctx, { name: 'Break Room', buildingId: ANNEX });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'room.add',
        display: {
          title: 'Add room Break Room',
          rows: [
            { label: 'Room', value: 'Break Room' },
            { label: 'Building', value: 'Annex' },
          ],
        },
        payload: { name: 'Break Room', buildingId: ANNEX },
      },
    });
  });

  it('uses the only building when none is named', async () => {
    buildings([{ id: MAIN, name: 'Main Building' }]);
    const r = await addRoom.build(ctx, { name: 'Break Room' });
    expect(r.kind === 'write' && r.proposal.tool === 'action' && r.proposal).toMatchObject({
      display: {
        rows: [
          { label: 'Room', value: 'Break Room' },
          { label: 'Building', value: 'Main Building' },
        ],
      },
      payload: { name: 'Break Room', buildingId: MAIN },
    });
  });

  it('asks which building when there are several and none is named', async () => {
    await expect(addRoom.build(ctx, { name: 'Break Room' })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Which building? Main Building, Annex',
    });
  });

  it('refuses when there is no building at all', async () => {
    buildings([]);
    await expect(addRoom.build(ctx, { name: 'Break Room' })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Add a building first',
    });
  });

  it('refuses a reserved name before any read', async () => {
    await expect(addRoom.build(ctx, { name: 'Receiving', buildingId: MAIN })).rejects.toMatchObject(
      {
        category: 'invalid input',
        detail: 'Receiving is a reserved room name',
      },
    );
    expect(listLocations).not.toHaveBeenCalled();
  });

  it('refuses a name already used in that building, case-insensitively, but not in another', async () => {
    await expect(addRoom.build(ctx, { name: 'KITCHEN', buildingId: MAIN })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Main Building already has a room named Kitchen',
    });
    await expect(addRoom.build(ctx, { name: 'Kitchen', buildingId: ANNEX })).resolves.toMatchObject(
      {
        kind: 'write',
      },
    );
  });

  it('refuses a building id that is not here', async () => {
    await expect(
      addRoom.build(ctx, { name: 'Break Room', buildingId: UNKNOWN }),
    ).rejects.toMatchObject({
      category: 'not found',
    });
  });

  it('creates through the RPC wrapper, audits as POST /api/locations does, and names both on the receipt', async () => {
    vi.mocked(createLocation).mockResolvedValueOnce('room-new');
    await expect(addRoom.confirm(ctx, { name: 'Break Room', buildingId: ANNEX })).resolves.toBe(
      '✓ Added room Break Room to Annex.',
    );
    expect(createLocation).toHaveBeenCalledWith(ctx.sb, 'Break Room', ANNEX);
    expect(audit).toHaveBeenCalledWith(session, 'room_created', {
      target_type: 'room',
      target_id: 'room-new',
      metadata: { name: 'Break Room' },
    });
  });

  it("relays the RPC's refusal as its sentence, without auditing", async () => {
    vi.mocked(createLocation).mockRejectedValueOnce(
      new Error('invalid: a room with that name already exists in this location'),
    );
    await expect(addRoom.confirm(ctx, { name: 'Pantry', buildingId: ANNEX })).rejects.toMatchObject(
      {
        name: 'ToolError',
        category: 'invalid input',
        detail: 'a room with that name already exists in this location',
      },
    );
    expect(audit).not.toHaveBeenCalled();
  });

  // The org-scoped re-read at confirm is what stops a foreign id before any
  // write, and what names the building fresh on the receipt.
  it('refuses before writing when the building is not here', async () => {
    await expect(
      addRoom.confirm(ctx, { name: 'Break Room', buildingId: UNKNOWN }),
    ).rejects.toMatchObject({ category: 'not found' });
    expect(createLocation).not.toHaveBeenCalled();
  });
});

describe('renameRoom', () => {
  it('grounds the id and stages from/to with the building, the new name title-cased', async () => {
    const r = await renameRoom.build(ctx, { roomId: KITCHEN, name: 'main  KITCHEN' });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'room.rename',
        display: {
          title: 'Rename Kitchen to Main Kitchen',
          rows: [
            { label: 'From', value: 'Kitchen' },
            { label: 'To', value: 'Main Kitchen' },
            { label: 'Building', value: 'Main Building' },
          ],
        },
        payload: { roomId: KITCHEN, name: 'Main Kitchen' },
      },
    });
  });

  it('refuses a reserved room and a reserved target name', async () => {
    await expect(
      renameRoom.build(ctx, { roomId: UNASSIGNED, name: 'Spare' }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: "Unassigned is a reserved room and can't be renamed",
    });
    await expect(
      renameRoom.build(ctx, { roomId: KITCHEN, name: 'Unassigned' }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Unassigned is a reserved room name',
    });
  });

  it('refuses an id that is not a room here', async () => {
    await expect(renameRoom.build(ctx, { roomId: UNKNOWN, name: 'Spare' })).rejects.toMatchObject({
      category: 'not found',
      detail: 'No such room — list-rooms shows the ids.',
    });
  });

  it('renames through the RPC wrapper, audits as PATCH /api/locations/[id] does, and names both on the receipt', async () => {
    vi.mocked(renameLocation).mockResolvedValueOnce(undefined);
    await expect(renameRoom.confirm(ctx, { roomId: KITCHEN, name: 'Main Kitchen' })).resolves.toBe(
      '✓ Renamed Kitchen to Main Kitchen.',
    );
    expect(renameLocation).toHaveBeenCalledWith(ctx.sb, KITCHEN, 'Main Kitchen');
    expect(audit).toHaveBeenCalledWith(session, 'room_renamed', {
      target_type: 'room',
      target_id: KITCHEN,
      metadata: { name: 'Main Kitchen' },
    });
  });

  it("relays the RPC's refusal as its sentence, without auditing", async () => {
    vi.mocked(renameLocation).mockRejectedValueOnce(
      new Error('forbidden: a reserved room cannot be renamed'),
    );
    await expect(renameRoom.confirm(ctx, { roomId: KITCHEN, name: 'Spare' })).rejects.toMatchObject(
      {
        name: 'ToolError',
        category: 'permission denied',
        detail: 'a reserved room cannot be renamed',
      },
    );
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses before writing when the id is not a room here', async () => {
    await expect(renameRoom.confirm(ctx, { roomId: UNKNOWN, name: 'Spare' })).rejects.toMatchObject(
      { category: 'not found' },
    );
    expect(renameLocation).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('removeRoom', () => {
  it('counts the live items in the room, org-scoped, and says what will move', async () => {
    const { ctx, sb, filters } = ctxWithItemCount(4);
    const r = await removeRoom.build(ctx, { roomId: KITCHEN });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'room.remove',
        display: {
          title: 'Remove room Kitchen',
          rows: [
            { label: 'Room', value: 'Kitchen' },
            { label: 'Building', value: 'Main Building' },
            { label: 'Items', value: '4' },
          ],
          consequence:
            '4 items move to Unassigned; a product already in Unassigned merges into that row. Cameras in the room are detached.',
        },
        payload: { roomId: KITCHEN },
      },
    });
    expect(sb.from).toHaveBeenCalledWith('inventory_items');
    expect(filters).toContainEqual(['select', ['id', { count: 'exact', head: true }]]);
    expect(filters).toContainEqual(['eq', ['organization_id', 'org-1']]);
    expect(filters).toContainEqual(['eq', ['room_id', KITCHEN]]);
    expect(filters).toContainEqual(['is', ['removed_at', null]]);
  });

  it('reads as one item moving, and as empty', async () => {
    const one = await removeRoom.build(ctxWithItemCount(1).ctx, { roomId: KITCHEN });
    expect(
      one.kind === 'write' && one.proposal.tool === 'action' && one.proposal.display.consequence,
    ).toBe(
      '1 item moves to Unassigned; a product already in Unassigned merges into that row. Cameras in the room are detached.',
    );
    const none = await removeRoom.build(ctxWithItemCount(0).ctx, { roomId: KITCHEN });
    const display =
      none.kind === 'write' && none.proposal.tool === 'action' ? none.proposal.display : null;
    expect(display?.rows).toContainEqual({ label: 'Items', value: '0' });
    expect(display?.consequence).toBe('The room is empty. Cameras in the room are detached.');
  });

  it('refuses a reserved room before counting anything', async () => {
    const { ctx, sb } = ctxWithItemCount(0);
    await expect(removeRoom.build(ctx, { roomId: UNASSIGNED })).rejects.toMatchObject({
      category: 'invalid input',
      detail: "Unassigned is a reserved room and can't be removed",
    });
    expect(sb.from).not.toHaveBeenCalled();
  });

  it("deletes through the RPC wrapper, audits the RPC's counts as DELETE /api/locations/[id] does, and reports them", async () => {
    vi.mocked(deleteLocation).mockResolvedValueOnce({
      reassigned: 4,
      merged: 1,
      to_room: UNASSIGNED,
    });
    await expect(removeRoom.confirm(ctx, { roomId: KITCHEN })).resolves.toBe(
      '✓ Removed room Kitchen — moved 4 items to Unassigned (1 merged).',
    );
    expect(deleteLocation).toHaveBeenCalledWith(ctx.sb, KITCHEN);
    expect(audit).toHaveBeenCalledWith(session, 'room_deleted', {
      target_type: 'room',
      target_id: KITCHEN,
      metadata: { reassigned_items: 4, consolidated: 1 },
    });
  });

  it('pluralises the receipt for one item', async () => {
    vi.mocked(deleteLocation).mockResolvedValueOnce({
      reassigned: 1,
      merged: 0,
      to_room: UNASSIGNED,
    });
    await expect(removeRoom.confirm(ctx, { roomId: KITCHEN })).resolves.toBe(
      '✓ Removed room Kitchen — moved 1 item to Unassigned (0 merged).',
    );
  });

  it("relays the RPC's refusal as its sentence, without auditing", async () => {
    vi.mocked(deleteLocation).mockRejectedValueOnce(
      new Error('conflict: camera assignment changed; retry'),
    );
    await expect(removeRoom.confirm(ctx, { roomId: KITCHEN })).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'camera assignment changed; retry',
    });
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses before writing when the id is not a room here', async () => {
    await expect(removeRoom.confirm(ctx, { roomId: UNKNOWN })).rejects.toMatchObject({
      category: 'not found',
    });
    expect(deleteLocation).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});
