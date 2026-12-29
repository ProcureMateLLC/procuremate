import { describe, it, expect, vi } from 'vitest';
import { commitOrgStructure, loadOnboardingRooms } from '../commit-load';

function fakeClient(
  overrides: Record<string, unknown> = {},
  options: {
    locations?: { data: unknown; error: unknown };
    rooms?: { data: unknown; error: unknown };
  } = {},
) {
  const calls: { fn: string; args: Record<string, unknown> }[] = [];
  const rpc = vi.fn((fn: string, args: Record<string, unknown>) => {
    calls.push({ fn, args });
    if (fn in overrides) return overrides[fn] as { data: unknown; error: unknown };
    if (fn === 'create_org_with_locations') return { data: 'org-1', error: null };
    if (fn === 'create_building') return { data: `bld-${calls.length}`, error: null };
    if (fn === 'create_room') return { data: `room-${calls.length}`, error: null };
    if (fn === 'rename_building') return { data: null, error: null };
    return { data: null, error: null };
  });

  // Fix 3: renaming the first building reads its id back from `locations`
  // before calling `rename_building`. Only the tests that pick a first
  // building name other than "Main building" exercise this chain.
  const locationsResult = options.locations ?? { data: { id: 'bld-main' }, error: null };
  // Bug fix (rooms readback): the first building's rooms come back from a
  // `rooms` select keyed off that building id — `create_org_with_locations`
  // never returns them itself.
  const roomsResult = options.rooms ?? {
    data: [{ id: 'room-main-1', name: 'Supply room' }],
    error: null,
  };

  const from = vi.fn((table: string) => {
    if (table === 'rooms') {
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => Promise.resolve(roomsResult),
      };
      return chain;
    }
    const chain = {
      select: () => chain,
      eq: () => chain,
      order: () => chain,
      limit: () => chain,
      maybeSingle: () => Promise.resolve(locationsResult),
    };
    return chain;
  });

  return { sb: { rpc, from } as never, calls, from };
}

const base = {
  facilityName: 'Maple Grove',
  vertical: 'nursing_home' as const,
  verticalSubtype: 'Nursing home / LTC',
  optimizationMode: 'smart',
};

describe('commitOrgStructure', () => {
  it('creates the org with the first building rooms, then the rest', async () => {
    const { sb, calls } = fakeClient(
      {},
      { rooms: { data: [{ id: 'room-main-1', name: 'Supply room' }], error: null } },
    );
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [
        { name: 'Main building', rooms: ['Supply room', 'Med room'] },
        { name: 'Warehouse', rooms: ['Bulk storage'] },
      ],
    });

    expect(result.organizationId).toBe('org-1');
    expect(result.buildingsCreated).toBe(2);
    expect(result.failed).toEqual([]);
    expect(calls[0]?.fn).toBe('create_org_with_locations');
    expect(calls[0]?.args.p_location_names).toEqual(['Supply room', 'Med room']);
    expect(calls[0]?.args.p_name).toBe('Maple Grove');
    expect(calls[1]).toEqual({ fn: 'create_building', args: { p_name: 'Warehouse' } });
    expect(calls[2]?.fn).toBe('create_room');
    expect(calls[2]?.args).toEqual({ p_name: 'Bulk storage', p_location_id: 'bld-2' });
  });

  // --- Bug fix: every created room, first building included, must come back
  // to the caller so the confirm route can hand real room ids to the
  // item-capture / gap-filling steps without a second, racy read. ---

  it('returns every created room across every building, with real ids', async () => {
    const { sb } = fakeClient(
      {},
      {
        rooms: {
          data: [
            { id: 'room-main-1', name: 'Med room' },
            { id: 'room-main-2', name: 'Supply room' },
          ],
          error: null,
        },
      },
    );
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [
        { name: 'Main building', rooms: ['Supply room', 'Med room'] },
        { name: 'Warehouse', rooms: ['Bulk storage'] },
      ],
    });

    // Each room carries its building, so two buildings' same-named default
    // areas stay tellable apart on the item step.
    expect(result.createdRooms).toEqual([
      { id: 'room-main-1', name: 'Med room', buildingName: 'Main building' },
      { id: 'room-main-2', name: 'Supply room', buildingName: 'Main building' },
      { id: 'room-3', name: 'Bulk storage', buildingName: 'Warehouse' },
    ]);
  });

  it('omits rooms from a building that failed to create', async () => {
    const { sb } = fakeClient({
      create_building: { data: null, error: { message: 'duplicate name' } },
    });
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [
        { name: 'Main building', rooms: ['A'] },
        { name: 'Warehouse', rooms: ['B'] },
      ],
    });
    expect(result.createdRooms).toEqual([
      { id: 'room-main-1', name: 'Supply room', buildingName: 'Main building' },
    ]);
  });

  it('reports no first-building rooms (but does not throw) when the readback fails', async () => {
    const { sb } = fakeClient({}, { rooms: { data: null, error: { message: 'read failed' } } });
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [{ name: 'Main building', rooms: ['Supply room'] }],
    });
    expect(result.createdRooms).toEqual([]);
    expect(result.organizationId).toBe('org-1');
  });

  it('makes no building calls for a single-building facility', async () => {
    const { sb, calls } = fakeClient();
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [{ name: 'Main building', rooms: ['Supply room'] }],
    });
    expect(result.buildingsCreated).toBe(1);
    // create_org_with_locations only — the first-building room readback goes
    // through `from`, not `rpc`.
    expect(calls).toHaveLength(1);
  });

  it('throws when the org itself cannot be created', async () => {
    const { sb } = fakeClient({
      create_org_with_locations: { data: null, error: { message: 'nope' } },
    });
    await expect(
      commitOrgStructure(sb, { ...base, buildings: [{ name: 'Main', rooms: ['A'] }] }),
    ).rejects.toThrow('nope');
  });

  it('reports a failed extra building without losing the org', async () => {
    const { sb } = fakeClient({
      create_building: { data: null, error: { message: 'duplicate name' } },
    });
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [
        { name: 'Main building', rooms: ['A'] },
        { name: 'Warehouse', rooms: ['B'] },
      ],
    });
    expect(result.organizationId).toBe('org-1');
    expect(result.buildingsCreated).toBe(1);
    expect(result.failed).toEqual(['Warehouse']);
  });

  it('rejects an empty building list before touching the database', async () => {
    const { sb, calls } = fakeClient();
    await expect(commitOrgStructure(sb, { ...base, buildings: [] })).rejects.toThrow(/building/i);
    expect(calls).toHaveLength(0);
  });

  // --- Fix 3: the first building's chosen name must not be discarded ---

  it('renames the first building when the caller chose a different name', async () => {
    const { sb, calls, from } = fakeClient(
      {},
      { locations: { data: { id: 'bld-main' }, error: null } },
    );
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [{ name: 'North Campus', rooms: ['Supply room'] }],
    });

    expect(result.failed).toEqual([]);
    expect(from).toHaveBeenCalledWith('locations');
    const renameCall = calls.find((c) => c.fn === 'rename_building');
    expect(renameCall?.args).toEqual({ p_id: 'bld-main', p_name: 'North Campus' });
  });

  it('still reads back rooms even when the first building keeps "Main building"', async () => {
    const { sb, from } = fakeClient();
    await commitOrgStructure(sb, {
      ...base,
      buildings: [{ name: 'Main building', rooms: ['Supply room'] }],
    });
    // No rename RPC needed, but the room readback (`from('locations')` to
    // find the building, then `from('rooms')`) always runs.
    expect(from).toHaveBeenCalledWith('locations');
    expect(from).toHaveBeenCalledWith('rooms');
  });

  it('reports a failed rename without losing the org or the building', async () => {
    const { sb } = fakeClient(
      { rename_building: { data: null, error: { message: 'duplicate name' } } },
      { locations: { data: { id: 'bld-main' }, error: null } },
    );
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [{ name: 'North Campus', rooms: ['Supply room'] }],
    });
    expect(result.organizationId).toBe('org-1');
    expect(result.buildingsCreated).toBe(1);
    expect(result.failed).toEqual(['North Campus']);
  });

  it('reports a failed rename when the first building cannot be found', async () => {
    const { sb } = fakeClient({}, { locations: { data: null, error: null } });
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [{ name: 'North Campus', rooms: ['Supply room'] }],
    });
    expect(result.failed).toEqual(['North Campus']);
  });

  it('reports no createdRooms for the first building when it cannot be found', async () => {
    const { sb } = fakeClient({}, { locations: { data: null, error: null } });
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [{ name: 'North Campus', rooms: ['Supply room'] }],
    });
    expect(result.createdRooms).toEqual([]);
  });

  // --- Fix 4: a building whose rooms ALL fail must not be reported as created ---

  it('reports a building whose rooms all failed to create, instead of counting it', async () => {
    const { sb } = fakeClient({
      create_room: { data: null, error: { message: 'duplicate room name' } },
    });
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [
        { name: 'Main building', rooms: ['A'] },
        { name: 'Warehouse', rooms: ['B', 'C'] },
      ],
    });
    expect(result.buildingsCreated).toBe(1);
    expect(result.failed).toEqual(['Warehouse']);
  });

  it('still counts a building where only SOME rooms failed', async () => {
    let roomCalls = 0;
    const rpc = vi.fn((fn: string) => {
      if (fn === 'create_org_with_locations') return { data: 'org-1', error: null };
      if (fn === 'create_building') return { data: 'bld-2', error: null };
      if (fn === 'create_room') {
        roomCalls += 1;
        return roomCalls === 1
          ? { data: null, error: { message: 'duplicate room name' } }
          : { data: 'room-ok', error: null };
      }
      return { data: null, error: null };
    });
    const from = vi.fn((table: string) => {
      if (table === 'rooms') {
        const chain = {
          select: () => chain,
          eq: () => chain,
          order: () => Promise.resolve({ data: [{ id: 'room-main-1', name: 'A' }], error: null }),
        };
        return chain;
      }
      const chain = {
        select: () => chain,
        eq: () => chain,
        order: () => chain,
        limit: () => chain,
        maybeSingle: () => Promise.resolve({ data: { id: 'bld-main' }, error: null }),
      };
      return chain;
    });
    const result = await commitOrgStructure({ rpc, from } as never, {
      ...base,
      buildings: [
        { name: 'Main building', rooms: ['A'] },
        { name: 'Warehouse', rooms: ['B', 'C'] },
      ],
    });
    expect(result.buildingsCreated).toBe(2);
    expect(result.failed).toEqual([]);
    expect(result.createdRooms).toEqual([
      { id: 'room-main-1', name: 'A', buildingName: 'Main building' },
      { id: 'room-ok', name: 'C', buildingName: 'Warehouse' },
    ]);
  });

  it('labels the first building’s rooms with its chosen name once the rename lands', async () => {
    const { sb } = fakeClient({}, { locations: { data: { id: 'bld-main' }, error: null } });
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [{ name: 'North Campus', rooms: ['Supply room'] }],
    });
    expect(result.createdRooms).toEqual([
      { id: 'room-main-1', name: 'Supply room', buildingName: 'North Campus' },
    ]);
  });

  it('labels them "Main building" when the rename fails, because that is its name', async () => {
    const { sb } = fakeClient(
      { rename_building: { data: null, error: { message: 'duplicate name' } } },
      { locations: { data: { id: 'bld-main' }, error: null } },
    );
    const result = await commitOrgStructure(sb, {
      ...base,
      buildings: [{ name: 'North Campus', rooms: ['Supply room'] }],
    });
    expect(result.createdRooms).toEqual([
      { id: 'room-main-1', name: 'Supply room', buildingName: 'Main building' },
    ]);
  });
});

describe('loadOnboardingRooms', () => {
  function roomsClient(result: { data: unknown; error: unknown }) {
    const eq = vi.fn();
    const chain = {
      select: () => chain,
      eq: (...args: unknown[]) => {
        eq(...args);
        return chain;
      },
      order: () => Promise.resolve(result),
    };
    const from = vi.fn(() => chain);
    const rpc = vi.fn();
    return { sb: { rpc, from } as never, from, eq, rpc };
  }

  it('reads the workspace rooms back by organization, leaving out system rooms', async () => {
    const { sb, from, eq, rpc } = roomsClient({
      data: [
        { id: 'r1', name: 'Central supply', locations: { name: 'North wing' } },
        // PostgREST can hand a to-one embed back as a one-element list.
        { id: 'r4', name: 'Main supply area', locations: [{ name: 'South wing' }] },
        { id: 'r2', name: 'Unassigned', locations: { name: 'North wing' } },
        { id: 'r3', name: 'Receiving', locations: null },
      ],
      error: null,
    });
    await expect(loadOnboardingRooms(sb, 'org-1')).resolves.toEqual([
      { id: 'r1', name: 'Central supply', buildingName: 'North wing' },
      { id: 'r4', name: 'Main supply area', buildingName: 'South wing' },
    ]);
    expect(from).toHaveBeenCalledWith('rooms');
    expect(eq).toHaveBeenCalledWith('organization_id', 'org-1');
    expect(rpc).not.toHaveBeenCalled();
  });

  it('reports no rooms, without throwing, when the read fails', async () => {
    const { sb } = roomsClient({ data: null, error: { message: 'boom' } });
    await expect(loadOnboardingRooms(sb, 'org-1')).resolves.toEqual([]);
  });
});
