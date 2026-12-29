/**
 * Buildings (the `locations` table): the Argus tools behind /api/buildings/**.
 * `list-buildings` grounds the writes. Add and remove go through the shared
 * `building-command` seam — the RPC and audit exactly as the routes — while
 * rename and the delivery address call the same `building-writes` functions
 * the routes do. Every write is admin-only, as every building route refuses
 * staff.
 */
import { z } from 'zod';
import { audit } from '@/lib/audit/log';
import { ToolError } from '@/lib/chat/sanitize';
import { pluralizeUnit } from '@/lib/inventory/units';
import { createBuildingCommand, deleteBuildingCommand } from '@/lib/locations/building-command';
import { listBuildings, type BuildingRow } from '@/lib/locations/building-reads';
import {
  renameBuilding as renameBuildingRpc,
  updateBuildingShipTo,
  type BuildingShipTo,
} from '@/lib/locations/building-writes';
import { toTitleCase } from '@/lib/text/title-case';
import type { ActionContext, ActionDefinition, ReadDefinition } from './index';
import { refusalToToolError } from './refusal';

/** The building by id, org-scoped, or a not-found ToolError that names the read to ground it with. */
export async function findBuilding(ctx: ActionContext, buildingId: string): Promise<BuildingRow> {
  const building = (await listBuildings(ctx.sb, ctx.session.organizationId)).find(
    (b) => b.id === buildingId,
  );
  if (!building)
    throw new ToolError('not found', 'No such building — list-buildings shows the ids.');
  return building;
}

// The routes title-case a name inside their Zod schema (`buildingCreateSchema`'s
// `.transform(toTitleCase)`). The tool schema keeps `name` a bare string and
// build title-cases instead: the tool-to-JSON-schema converter renders a
// transformed field as an untyped {} for the model, losing the one type that
// matters here. Both surfaces still store the same thing.
const NAME = z.string().trim().min(1).max(120);

export const listBuildingsRead: ReadDefinition<Record<string, never>> = {
  tool: {
    name: 'list-buildings',
    description:
      "The workspace's buildings (id, name, address, roomCount). Use for 'what buildings do we have', and to ground rename-building, remove-building, set-building-address, and add-room by id. Rooms live inside buildings — use list-rooms for those.",
    inputSchema: z.object({}),
  },
  async run(ctx) {
    const buildings = (await listBuildings(ctx.sb, ctx.session.organizationId)).map(
      ({ id, name, address, roomCount }) => ({ id, name, address, roomCount }),
    );
    return { data: { buildings }, resultCount: buildings.length };
  },
};

// The same limits as the route's buildingCreateSchema.
const addInput = z.object({ name: NAME, address: z.string().trim().max(240).optional() });
type AddBuildingInput = z.infer<typeof addInput>;

export const addBuilding: ActionDefinition<AddBuildingInput, AddBuildingInput> = {
  kind: 'building.add',
  tool: {
    name: 'add-building',
    adminOnly: true,
    description:
      'Add a building (a site that holds rooms) by name, with an optional free-text address. Refuses a name already in use. Owners and managers only. Stages a card the user confirms; does not add rooms — use add-room after.',
    inputSchema: addInput,
  },
  // The payload is the name as the card showed it — already title-cased.
  payloadSchema: addInput,

  async build(ctx, { name: typed, address }) {
    const name = toTitleCase(typed);
    // The RPC refuses a duplicate name case-insensitively; checking here lets the
    // model say so instead of staging a card that would fail on confirm.
    const buildings = await listBuildings(ctx.sb, ctx.session.organizationId);
    const clash = buildings.find((b) => b.name.toLowerCase() === name.toLowerCase());
    if (clash)
      throw new ToolError('invalid input', `A building named ${clash.name} already exists`);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'building.add',
        display: {
          title: `Add building ${name}`,
          rows: [
            { label: 'Name', value: name },
            ...(address ? [{ label: 'Address', value: address }] : []),
          ],
        },
        payload: address ? { name, address } : { name },
      },
    };
  },

  async confirm(ctx, payload) {
    try {
      await createBuildingCommand(ctx.sb, ctx.session, payload);
    } catch (err) {
      throw refusalToToolError(err);
    }
    return `✓ Added building ${payload.name}.`;
  },
};

const renameInput = z.object({
  buildingId: z.string().uuid().describe('From list-buildings.'),
  name: NAME,
});
type RenameInput = z.infer<typeof renameInput>;

export const renameBuilding: ActionDefinition<RenameInput, RenameInput> = {
  kind: 'building.rename',
  tool: {
    name: 'rename-building',
    adminOnly: true,
    description:
      'Rename a building. Ground the buildingId with list-buildings first. Leaves the address and rooms as they are. Owners and managers only. Stages a card the user confirms.',
    inputSchema: renameInput,
  },
  payloadSchema: renameInput,

  async build(ctx, { buildingId, name: typed }) {
    const building = await findBuilding(ctx, buildingId);
    const name = toTitleCase(typed);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'building.rename',
        display: {
          title: `Rename ${building.name} to ${name}`,
          rows: [
            { label: 'From', value: building.name },
            { label: 'To', value: name },
          ],
        },
        payload: { buildingId, name },
      },
    };
  },

  async confirm(ctx, { buildingId, name }) {
    // Read fresh rather than carried in the payload: the receipt names the
    // building as it is now, and an id that is not this org's stops here.
    const building = await findBuilding(ctx, buildingId);
    try {
      await renameBuildingRpc(ctx.sb, buildingId, name);
    } catch (err) {
      throw refusalToToolError(err);
    }
    await audit(ctx.session, 'building_renamed', {
      target_type: 'building',
      target_id: buildingId,
      metadata: { name },
    });
    return `✓ Renamed ${building.name} to ${name}.`;
  },
};

const removeInput = z.object({ buildingId: z.string().uuid().describe('From list-buildings.') });
type RemoveInput = z.infer<typeof removeInput>;

export const removeBuilding: ActionDefinition<RemoveInput, RemoveInput> = {
  kind: 'building.remove',
  tool: {
    name: 'remove-building',
    adminOnly: true,
    description:
      'Remove an EMPTY building. Ground the buildingId with list-buildings first; a building that still has rooms is refused — move or remove its rooms first (this tool never removes rooms). Owners and managers only. Stages a card the user confirms.',
    inputSchema: removeInput,
  },
  payloadSchema: removeInput,

  async build(ctx, { buildingId }) {
    const building = await findBuilding(ctx, buildingId);
    // Mirrors delete_building's refusal so the model can relay it before the card.
    if (building.roomCount > 0) {
      throw new ToolError(
        'invalid input',
        `${building.name} still has ${building.roomCount} ${pluralizeUnit('room', building.roomCount)} — move or remove them first`,
      );
    }
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'building.remove',
        display: {
          title: `Remove building ${building.name}`,
          rows: [{ label: 'Building', value: building.name }],
          consequence: 'Removes the building and its delivery address.',
        },
        payload: { buildingId },
      },
    };
  },

  async confirm(ctx, { buildingId }) {
    const building = await findBuilding(ctx, buildingId);
    // Only the RPC refuses here (rooms added since the card was staged).
    try {
      await deleteBuildingCommand(ctx.sb, ctx.session, buildingId);
    } catch (err) {
      throw refusalToToolError(err);
    }
    return `✓ Removed building ${building.name}.`;
  },
};

const SHIP_TO_LABELS: Record<keyof BuildingShipTo, string> = {
  shipToName: 'Ship to',
  addressLine1: 'Address',
  addressLine2: 'Address line 2',
  city: 'City',
  state: 'State',
  postalCode: 'Postal code',
  phone: 'Phone',
};
const SHIP_TO_KEYS = Object.keys(SHIP_TO_LABELS) as (keyof BuildingShipTo)[];

// Same limits as the route's buildingShipToSchema. Unlike the route (a whole
// address per PUT), a field left out here means "keep what is there" and an
// empty string means "clear it" — so "set the city" never wipes the street.
const shipToField = (max: number) => z.string().trim().max(max).optional();
const addressInput = z
  .object({
    buildingId: z.string().uuid().describe('From list-buildings.'),
    shipToName: shipToField(120).describe('Who the delivery is addressed to.'),
    addressLine1: shipToField(200),
    addressLine2: shipToField(200),
    city: shipToField(120),
    state: shipToField(60),
    postalCode: shipToField(20),
    phone: shipToField(40),
  })
  .refine((v) => SHIP_TO_KEYS.some((key) => v[key] !== undefined), {
    message: 'give at least one address field',
  });
type AddressInput = z.infer<typeof addressInput>;

// The full merged address, so confirm writes exactly what the card showed.
const addressPayload = z.object({
  buildingId: z.string().uuid(),
  shipToName: z.string().max(120).nullable(),
  addressLine1: z.string().max(200).nullable(),
  addressLine2: z.string().max(200).nullable(),
  city: z.string().max(120).nullable(),
  state: z.string().max(60).nullable(),
  postalCode: z.string().max(20).nullable(),
  phone: z.string().max(40).nullable(),
});
type AddressPayload = z.infer<typeof addressPayload>;

export const setBuildingAddress: ActionDefinition<AddressInput, AddressPayload> = {
  kind: 'building.address',
  tool: {
    name: 'set-building-address',
    adminOnly: true,
    description:
      "Set or change a building's delivery address (where retailer orders ship): ship-to name, address lines, city, state, postal code, phone. Ground the buildingId with list-buildings first. Pass only the fields to change — the rest are kept; pass an empty string to clear one. This is not the free-text address shown on list-buildings. Owners and managers only. Stages a card the user confirms.",
    inputSchema: addressInput,
  },
  payloadSchema: addressPayload,

  async build(ctx, { buildingId, ...fields }) {
    const { data, error } = await ctx.sb
      .from('locations')
      .select('name, ship_to_name, address_line1, address_line2, city, state, postal_code, phone')
      .eq('organization_id', ctx.session.organizationId)
      .eq('id', buildingId)
      .maybeSingle();
    if (error) throw new Error(error.message);
    if (!data) throw new ToolError('not found', 'No such building — list-buildings shows the ids.');

    const merged: BuildingShipTo = {
      shipToName: data.ship_to_name,
      addressLine1: data.address_line1,
      addressLine2: data.address_line2,
      city: data.city,
      state: data.state,
      postalCode: data.postal_code,
      phone: data.phone,
    };
    for (const key of SHIP_TO_KEYS) {
      const given = fields[key];
      if (given !== undefined) merged[key] = given || null;
    }
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'building.address',
        display: {
          title: `Delivery address for ${data.name}`,
          rows: SHIP_TO_KEYS.flatMap((key) => {
            const value = merged[key];
            return value ? [{ label: SHIP_TO_LABELS[key], value }] : [];
          }),
        },
        payload: { buildingId, ...merged },
      },
    };
  },

  async confirm(ctx, { buildingId, ...shipTo }) {
    // The update is a silent no-op for an id outside the org; the org-scoped
    // read first turns that into a refusal, and gives the receipt its name.
    const building = await findBuilding(ctx, buildingId);
    // A direct UPDATE, not a gated RPC: it has no refusal sentence to map, so a
    // failure stays raw and collapses to a category.
    await updateBuildingShipTo(ctx.sb, buildingId, ctx.session.organizationId, shipTo);
    return `✓ Updated the delivery address for ${building.name}.`;
  },
};
