import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import {
  addBuilding,
  findBuilding,
  listBuildingsRead,
  removeBuilding,
  renameBuilding,
  setBuildingAddress,
} from '../buildings';
import type { ActionContext } from '../index';

/** A field as the tool-schema converter sees it: only a bare ZodString reaches the model typed. */
function field(schema: z.ZodType, key: string): unknown {
  return (schema as unknown as z.ZodObject).shape[key];
}

vi.mock('@/lib/locations/building-reads', () => ({ listBuildings: vi.fn() }));
vi.mock('@/lib/locations/building-command', () => ({
  createBuildingCommand: vi.fn(),
  deleteBuildingCommand: vi.fn(),
}));
vi.mock('@/lib/locations/building-writes', () => ({
  renameBuilding: vi.fn(),
  updateBuildingShipTo: vi.fn(),
}));
vi.mock('@/lib/audit/log', () => ({ audit: vi.fn().mockResolvedValue(undefined) }));

import { listBuildings } from '@/lib/locations/building-reads';
import { createBuildingCommand, deleteBuildingCommand } from '@/lib/locations/building-command';
import {
  renameBuilding as renameBuildingRpc,
  updateBuildingShipTo,
} from '@/lib/locations/building-writes';
import { audit } from '@/lib/audit/log';

const MAIN = '11111111-1111-4111-8111-111111111111';
const ANNEX = '22222222-2222-4222-8222-222222222222';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

const session = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'owner',
} as ActionContext['session'];

const ctx = {
  sb: { from: vi.fn(), rpc: vi.fn() },
  session,
  origin: 'http://test',
} as unknown as ActionContext;

function buildings(
  rows: { id: string; name: string; address?: string | null; roomCount?: number }[],
) {
  vi.mocked(listBuildings).mockResolvedValue(
    rows.map((r, i) => ({
      id: r.id,
      name: r.name,
      address: r.address ?? null,
      sortOrder: i,
      roomCount: r.roomCount ?? 0,
    })),
  );
}

/** A `locations` ship-to lookup answering `row`, recording the filters applied. */
function ctxWithLocation(row: Record<string, unknown> | null) {
  const filters: [string, unknown[]][] = [];
  const chain: Record<string, unknown> = {
    maybeSingle: vi.fn().mockResolvedValue({ data: row, error: null }),
  };
  for (const fn of ['select', 'eq'] as const) {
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
    { id: MAIN, name: 'Main Building', address: '1 Main St', roomCount: 3 },
    { id: ANNEX, name: 'Annex', roomCount: 0 },
  ]);
});

describe('listBuildingsRead', () => {
  it('returns the buildings trimmed to what the model needs, with the count', async () => {
    await expect(listBuildingsRead.run(ctx, {})).resolves.toEqual({
      data: {
        buildings: [
          { id: MAIN, name: 'Main Building', address: '1 Main St', roomCount: 3 },
          { id: ANNEX, name: 'Annex', address: null, roomCount: 0 },
        ],
      },
      resultCount: 2,
    });
    expect(listBuildings).toHaveBeenCalledWith(ctx.sb, 'org-1');
  });
});

describe('findBuilding', () => {
  it('tells the model which read grounds an id it cannot find', async () => {
    await expect(findBuilding(ctx, UNKNOWN)).rejects.toMatchObject({
      category: 'not found',
      detail: 'No such building — list-buildings shows the ids.',
    });
  });
});

describe('addBuilding', () => {
  // A transformed name would reach the model as an untyped {}: the schema keeps
  // it a bare string (trimmed, never blank) and build title-cases instead.
  it('keeps the name a bare string for the model, on add and rename alike', () => {
    expect(field(addBuilding.tool.inputSchema, 'name')).toBeInstanceOf(z.ZodString);
    expect(field(renameBuilding.tool.inputSchema, 'name')).toBeInstanceOf(z.ZodString);
    expect(addBuilding.tool.inputSchema.safeParse({ name: '  north  WAREHOUSE ' })).toMatchObject({
      success: true,
      data: { name: 'north  WAREHOUSE' },
    });
    expect(addBuilding.tool.inputSchema.safeParse({ name: '  ' }).success).toBe(false);
  });

  it('title-cases the name in build, as POST /api/buildings stores it', async () => {
    const r = await addBuilding.build(ctx, { name: 'north  WAREHOUSE' });
    expect(r.kind === 'write' && r.proposal.tool === 'action' && r.proposal).toMatchObject({
      display: {
        title: 'Add building North Warehouse',
        rows: [{ label: 'Name', value: 'North Warehouse' }],
      },
      payload: { name: 'North Warehouse' },
    });
  });

  // Buildings are included in every plan since #740, so neither the card nor
  // the model's description may say adding or removing one costs anything.
  it('stages the card with the name and the address when given, and no billing consequence', async () => {
    const r = await addBuilding.build(ctx, { name: 'Warehouse', address: '9 Dock Rd' });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'building.add',
        display: {
          title: 'Add building Warehouse',
          rows: [
            { label: 'Name', value: 'Warehouse' },
            { label: 'Address', value: '9 Dock Rd' },
          ],
        },
        payload: { name: 'Warehouse', address: '9 Dock Rd' },
      },
    });
  });

  it('describes adding and removing a building to the model without a charge', () => {
    const billing = /add-on|bill|charge|paid|subscription|\$/i;
    expect(addBuilding.tool.description).not.toMatch(billing);
    expect(removeBuilding.tool.description).not.toMatch(billing);
  });

  it('omits the address row and key when none was given', async () => {
    const r = await addBuilding.build(ctx, { name: 'Warehouse' });
    expect(r.kind === 'write' && r.proposal.tool === 'action' && r.proposal).toMatchObject({
      display: { rows: [{ label: 'Name', value: 'Warehouse' }] },
      payload: { name: 'Warehouse' },
    });
    expect(
      r.kind === 'write' && r.proposal.tool === 'action' && r.proposal.payload,
    ).not.toHaveProperty('address');
  });

  it('refuses a name already in use, case-insensitively, so the model can say so', async () => {
    await expect(addBuilding.build(ctx, { name: 'ANNEX' })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'A building named Annex already exists',
    });
  });

  it('confirms through the shared create command and names the building on the receipt', async () => {
    vi.mocked(createBuildingCommand).mockResolvedValueOnce('b-new');
    await expect(
      addBuilding.confirm(ctx, { name: 'Warehouse', address: '9 Dock Rd' }),
    ).resolves.toBe('✓ Added building Warehouse.');
    expect(createBuildingCommand).toHaveBeenCalledWith(ctx.sb, session, {
      name: 'Warehouse',
      address: '9 Dock Rd',
    });
  });

  it("relays the RPC's refusal as its sentence", async () => {
    vi.mocked(createBuildingCommand).mockRejectedValueOnce(
      new Error('invalid: a location with that name already exists'),
    );
    await expect(addBuilding.confirm(ctx, { name: 'Warehouse' })).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'a location with that name already exists',
    });
  });

  it('leaves a raw failure untouched, to collapse to a category', async () => {
    const raw = new Error('connection reset');
    vi.mocked(createBuildingCommand).mockRejectedValueOnce(raw);
    await expect(addBuilding.confirm(ctx, { name: 'Warehouse' })).rejects.toBe(raw);
  });
});

describe('renameBuilding', () => {
  it('grounds the id and stages from/to, the new name title-cased', async () => {
    const r = await renameBuilding.build(ctx, { buildingId: ANNEX, name: 'east  WING' });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'building.rename',
        display: {
          title: 'Rename Annex to East Wing',
          rows: [
            { label: 'From', value: 'Annex' },
            { label: 'To', value: 'East Wing' },
          ],
        },
        payload: { buildingId: ANNEX, name: 'East Wing' },
      },
    });
  });

  it('refuses an id that is not a building here', async () => {
    await expect(
      renameBuilding.build(ctx, { buildingId: UNKNOWN, name: 'East Wing' }),
    ).rejects.toMatchObject({ category: 'not found' });
  });

  it('renames through the RPC wrapper, audits as PATCH /api/buildings/[id] does, and names both on the receipt', async () => {
    vi.mocked(renameBuildingRpc).mockResolvedValueOnce(undefined);
    await expect(
      renameBuilding.confirm(ctx, { buildingId: ANNEX, name: 'East Wing' }),
    ).resolves.toBe('✓ Renamed Annex to East Wing.');
    expect(renameBuildingRpc).toHaveBeenCalledWith(ctx.sb, ANNEX, 'East Wing');
    expect(audit).toHaveBeenCalledWith(session, 'building_renamed', {
      target_type: 'building',
      target_id: ANNEX,
      metadata: { name: 'East Wing' },
    });
  });

  it("relays the RPC's refusal as its sentence, without auditing", async () => {
    vi.mocked(renameBuildingRpc).mockRejectedValueOnce(
      new Error('invalid: a location with that name already exists'),
    );
    await expect(
      renameBuilding.confirm(ctx, { buildingId: ANNEX, name: 'Main Building' }),
    ).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'a location with that name already exists',
    });
    expect(audit).not.toHaveBeenCalled();
  });

  // The org-scoped re-read at confirm is what stops a foreign id before any
  // write, and what names the building fresh on the receipt.
  it('refuses before writing when the id is not a building here', async () => {
    await expect(
      renameBuilding.confirm(ctx, { buildingId: UNKNOWN, name: 'East Wing' }),
    ).rejects.toMatchObject({ category: 'not found' });
    expect(renameBuildingRpc).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('removeBuilding', () => {
  it('refuses a building that still has rooms, mirroring the RPC', async () => {
    await expect(removeBuilding.build(ctx, { buildingId: MAIN })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Main Building still has 3 rooms — move or remove them first',
    });
    buildings([{ id: MAIN, name: 'Main Building', roomCount: 1 }]);
    await expect(removeBuilding.build(ctx, { buildingId: MAIN })).rejects.toMatchObject({
      detail: 'Main Building still has 1 room — move or remove them first',
    });
  });

  it('stages the removal of an empty building with its consequence', async () => {
    const r = await removeBuilding.build(ctx, { buildingId: ANNEX });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'building.remove',
        display: {
          title: 'Remove building Annex',
          rows: [{ label: 'Building', value: 'Annex' }],
          consequence: 'Removes the building and its delivery address.',
        },
        payload: { buildingId: ANNEX },
      },
    });
  });

  it('confirms through the shared delete command and names the building on the receipt', async () => {
    vi.mocked(deleteBuildingCommand).mockResolvedValueOnce(undefined);
    await expect(removeBuilding.confirm(ctx, { buildingId: ANNEX })).resolves.toBe(
      '✓ Removed building Annex.',
    );
    expect(deleteBuildingCommand).toHaveBeenCalledWith(ctx.sb, session, ANNEX);
  });

  it("relays the RPC's refusal when rooms were added since the card was staged", async () => {
    vi.mocked(deleteBuildingCommand).mockRejectedValueOnce(
      new Error('invalid: this location still has rooms — move or delete them first'),
    );
    await expect(removeBuilding.confirm(ctx, { buildingId: ANNEX })).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'this location still has rooms — move or delete them first',
    });
  });

  it('refuses before writing when the id is not a building here', async () => {
    await expect(removeBuilding.confirm(ctx, { buildingId: UNKNOWN })).rejects.toMatchObject({
      category: 'not found',
    });
    expect(deleteBuildingCommand).not.toHaveBeenCalled();
  });
});

describe('setBuildingAddress', () => {
  const stored = {
    name: 'Main Building',
    ship_to_name: 'Receiving Dock',
    address_line1: '1 Main St',
    address_line2: null,
    city: 'Brooklyn',
    state: 'NY',
    postal_code: '11218',
    phone: null,
  };

  it('needs at least one address field', () => {
    expect(setBuildingAddress.tool.inputSchema.safeParse({ buildingId: MAIN }).success).toBe(false);
    expect(
      setBuildingAddress.tool.inputSchema.safeParse({ buildingId: MAIN, city: ' Boston ' }),
    ).toMatchObject({ success: true, data: { buildingId: MAIN, city: 'Boston' } });
  });

  it('merges the given fields over the stored address, so setting the city keeps the street', async () => {
    const { ctx, sb, filters } = ctxWithLocation(stored);
    const r = await setBuildingAddress.build(ctx, {
      buildingId: MAIN,
      city: 'Boston',
      state: 'MA',
    });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'building.address',
        display: {
          title: 'Delivery address for Main Building',
          // Only the non-empty fields of the RESULT are shown.
          rows: [
            { label: 'Ship to', value: 'Receiving Dock' },
            { label: 'Address', value: '1 Main St' },
            { label: 'City', value: 'Boston' },
            { label: 'State', value: 'MA' },
            { label: 'Postal code', value: '11218' },
          ],
        },
        // All seven keys, null when empty, so confirm writes exactly what was shown.
        payload: {
          buildingId: MAIN,
          shipToName: 'Receiving Dock',
          addressLine1: '1 Main St',
          addressLine2: null,
          city: 'Boston',
          state: 'MA',
          postalCode: '11218',
          phone: null,
        },
      },
    });
    expect(sb.from).toHaveBeenCalledWith('locations');
    expect(filters).toContainEqual(['eq', ['organization_id', 'org-1']]);
    expect(filters).toContainEqual(['eq', ['id', MAIN]]);
  });

  it('clears a field given as an empty string', async () => {
    const { ctx } = ctxWithLocation(stored);
    const r = await setBuildingAddress.build(ctx, { buildingId: MAIN, shipToName: '' });
    expect(r.kind === 'write' && r.proposal.tool === 'action' && r.proposal).toMatchObject({
      payload: { shipToName: null, addressLine1: '1 Main St' },
    });
    expect(
      r.kind === 'write' && r.proposal.tool === 'action' && r.proposal.display.rows,
    ).not.toContainEqual(expect.objectContaining({ label: 'Ship to' }));
  });

  it('refuses an id that is not a building here', async () => {
    const { ctx } = ctxWithLocation(null);
    await expect(
      setBuildingAddress.build(ctx, { buildingId: UNKNOWN, city: 'Boston' }),
    ).rejects.toMatchObject({ category: 'not found' });
  });

  it('writes the whole merged address as PUT /api/buildings/[id]/ship-to does, and names the building', async () => {
    vi.mocked(updateBuildingShipTo).mockResolvedValueOnce(undefined);
    const shipTo = {
      shipToName: 'Receiving Dock',
      addressLine1: '1 Main St',
      addressLine2: null,
      city: 'Boston',
      state: 'MA',
      postalCode: '11218',
      phone: null,
    };
    await expect(setBuildingAddress.confirm(ctx, { buildingId: MAIN, ...shipTo })).resolves.toBe(
      '✓ Updated the delivery address for Main Building.',
    );
    expect(updateBuildingShipTo).toHaveBeenCalledWith(ctx.sb, MAIN, 'org-1', shipTo);
  });

  // The UPDATE is a silent no-op outside the org; the org-scoped read first
  // turns that into a refusal before any write.
  it('refuses before writing when the building is not in this org', async () => {
    await expect(
      setBuildingAddress.confirm(ctx, {
        buildingId: UNKNOWN,
        shipToName: null,
        addressLine1: null,
        addressLine2: null,
        city: 'Boston',
        state: null,
        postalCode: null,
        phone: null,
      }),
    ).rejects.toMatchObject({ category: 'not found' });
    expect(updateBuildingShipTo).not.toHaveBeenCalled();
  });
});
