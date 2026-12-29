/**
 * The two bulk stock tools — relocating rows into one room, and setting one
 * target level across rows. Both are the Inventory list's own selection bar:
 * the user filters the grid by room, category, or name and acts on what is
 * selected, so these tools take the SAME filters (`listInventory`) and resolve
 * them to concrete stock-row ids in `build`. There is no new scope concept here.
 *
 * Neither route carries a role check: the gate lives in the RPCs, which both
 * demand `inventory.adjust` — a capability staff hold — so an admin-only tool
 * here would refuse people the bulk bar admits. `relocate-items` leaves no audit
 * row because its route leaves none (apply_transfer writes the real ledger);
 * `set-item-targets` goes through `lib/inventory/bulk-targets`, which owns the
 * rolled-back check and the `bulk_inventory_action` row for the route too.
 */
import { z } from 'zod';
import { ToolError } from '@/lib/chat/sanitize';
import { BULK_TARGET_MAX_ROWS, setItemTargets } from '@/lib/inventory/bulk-targets';
import { listInventory } from '@/lib/inventory/reads';
import { pluralizeUnit } from '@/lib/inventory/units';
import { bulkMoveToRoom } from '@/lib/inventory/writes';
import { listBuildings } from '@/lib/locations/building-reads';
import { listLocations } from '@/lib/locations/reads';
import type { ActionContext, ActionDefinition } from './index';
import { refusalToToolError } from './refusal';

/** `inventoryBulkTransferSchema`'s `item_ids` cap — one order carries this many rows. */
export const RELOCATE_MAX_ROWS = 200;

/** Item rows named on the card before it starts counting the rest instead. */
const NAMED_ITEM_ROWS = 5;

const NO_SUCH_ROOM = 'No such room — list-rooms shows the ids.';

interface DisplayRow {
  label: string;
  value: string;
}

interface RoomInfo {
  id: string;
  name: string;
  buildingName: string | null;
}

/**
 * Every room by id with its building's name. Mirrors what `rooms.ts` does for
 * its own cards; that helper is private to that module, and reaching for it
 * would be the only reason to widen its exports.
 */
async function loadRooms(ctx: ActionContext): Promise<Map<string, RoomInfo>> {
  const orgId = ctx.session.organizationId;
  const [rooms, buildings] = await Promise.all([
    listLocations(ctx.sb, orgId),
    listBuildings(ctx.sb, orgId),
  ]);
  const names = new Map(buildings.map((b) => [b.id, b.name]));
  return new Map(
    rooms.map((r) => [
      r.id,
      {
        id: r.id,
        name: r.name,
        buildingName: r.buildingId ? (names.get(r.buildingId) ?? null) : null,
      },
    ]),
  );
}

function roomLabel(room: RoomInfo): string {
  return room.buildingName ? `${room.name} · ${room.buildingName}` : room.name;
}

/** The columns the cards need, narrowed the way `lib/locations/load.ts` narrows this read. */
interface RawInventoryRow {
  id: string;
  display_name: string | null;
  quantity_on_hand: number | null;
  unit: string | null;
  reorder_point: number | null;
  room_id: string | null;
}

interface StockRow {
  id: string;
  name: string;
  quantity: number;
  unit: string | null;
  /** Null or 0 both mean "no target" — PM-432 reads either as unmeasured. */
  reorderPoint: number | null;
  roomId: string | null;
}

function toStockRow(r: RawInventoryRow): StockRow {
  return {
    id: r.id,
    name: r.display_name ?? 'Unnamed item',
    quantity: r.quantity_on_hand ?? 0,
    unit: r.unit,
    reorderPoint: r.reorder_point,
    roomId: r.room_id,
  };
}

const scopeShape = {
  roomId: z.string().uuid().optional().describe('Only rows in this room. From list-rooms.'),
  category: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('Only rows in this category, spelled as search-inventory reports it. Exact match.'),
  nameContains: z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe(
      'Only rows whose name contains this, case-insensitive — "glove" for every glove row.',
    ),
};

interface ScopeInput {
  roomId?: string;
  category?: string;
  nameContains?: string;
}

interface Scope {
  rows: StockRow[];
  /** The room the scope names, for a title that reads like the user's sentence. */
  room: RoomInfo | undefined;
  /** One display row per filter the user actually gave. */
  display: DisplayRow[];
}

/**
 * The selection, resolved the way the Inventory grid resolves its own: the same
 * `listInventory` filters, ANDed. Acting on an unfiltered workspace is refused
 * rather than defaulted — a bulk write over every row in the org is never what
 * someone meant to ask for in passing.
 */
async function resolveScope(
  ctx: ActionContext,
  input: ScopeInput,
  rooms: Map<string, RoomInfo>,
): Promise<Scope> {
  if (!input.roomId && !input.category && !input.nameContains) {
    throw new ToolError(
      'invalid input',
      'say which rows first — a room (roomId from list-rooms), a category, or a name to match',
    );
  }
  const room = input.roomId ? rooms.get(input.roomId) : undefined;
  if (input.roomId && !room) throw new ToolError('not found', NO_SUCH_ROOM);
  const raw = (await listInventory(ctx.sb, ctx.session.organizationId, {
    ...(input.roomId ? { locationId: input.roomId } : {}),
    ...(input.category ? { category: input.category } : {}),
    ...(input.nameContains ? { search: input.nameContains } : {}),
  })) as RawInventoryRow[];
  return {
    rows: raw.map(toStockRow),
    room,
    display: [
      ...(room ? [{ label: 'Room', value: roomLabel(room) }] : []),
      ...(input.category ? [{ label: 'Category', value: input.category }] : []),
      ...(input.nameContains ? [{ label: 'Matching', value: input.nameContains }] : []),
    ],
  };
}

/**
 * The staged rows as they are NOW, org-scoped. Both confirms run this before
 * writing: a row removed since the card was staged would otherwise roll the
 * whole atomic batch back and leave the user with "try again" instead of the
 * reason, and an id from another org dies here rather than inside the RPC.
 */
async function requireLiveRows(ctx: ActionContext, itemIds: string[]): Promise<StockRow[]> {
  const { data, error } = await ctx.sb
    .from('inventory_items')
    .select('id, display_name, quantity_on_hand, unit, reorder_point, room_id')
    .eq('organization_id', ctx.session.organizationId)
    .in('id', itemIds)
    .is('removed_at', null);
  if (error) throw new Error(error.message);
  const rows = (data ?? []) as RawInventoryRow[];
  const gone = itemIds.length - rows.length;
  if (gone > 0) {
    throw new ToolError(
      'not found',
      `${gone} of those ${pluralizeUnit('item', gone)} ${gone === 1 ? 'is' : 'are'} no longer there — ask for the card again`,
    );
  }
  return rows.map(toStockRow);
}

function namedRows(rows: StockRow[]): DisplayRow[] {
  const named = rows.slice(0, NAMED_ITEM_ROWS).map((r) => ({
    label: r.name,
    value: `${r.quantity} ${pluralizeUnit(r.unit, r.quantity)}`,
  }));
  const rest = rows.length - named.length;
  if (rest === 0) return named;
  // Counted, never silently dropped: the card has to account for the whole order.
  return [...named, { label: 'Not listed', value: `${rest} more ${pluralizeUnit('item', rest)}` }];
}

/** Rooms a spread names before it counts the rest instead. */
const NAMED_ROOM_ROWS = 3;

/**
 * Which rooms a selection actually spans, biggest share first — "Pantry (4),
 * Med Room (3), +2 more rooms".
 *
 * A scope given only as a category or a name matches every room in the org, and
 * the card used to show nothing but the filters the user typed: "Move 9 items
 * to Storeroom" reads like one room's spare cases when it is really every glove
 * in the building, the nurses' station cart included. The rooms the stock comes
 * OUT of are the blast radius, so they belong on the card next to the filters.
 */
function roomSpread(
  rows: StockRow[],
  rooms: Map<string, RoomInfo>,
): { count: number; text: string } {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const key = r.roomId ?? '';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const spread = [...counts.entries()]
    .map(([roomId, n]) => ({ name: rooms.get(roomId)?.name ?? 'No room', n }))
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name));
  const named = spread.slice(0, NAMED_ROOM_ROWS).map((r) => `${r.name} (${r.n})`);
  const rest = spread.length - named.length;
  return {
    count: spread.length,
    // Counted like namedRows, so the number of rooms survives the truncation.
    text:
      rest === 0
        ? named.join(', ')
        : `${named.join(', ')}, +${rest} more ${pluralizeUnit('room', rest)}`,
  };
}

const relocateInput = z.object({
  toRoomId: z.string().uuid().describe('The room everything moves into. From list-rooms.'),
  ...scopeShape,
});
const relocatePayload = z.object({
  toRoomId: z.string().uuid(),
  itemIds: z.array(z.string().uuid()).min(1).max(RELOCATE_MAX_ROWS),
});

export const relocateItems: ActionDefinition<
  z.infer<typeof relocateInput>,
  z.infer<typeof relocatePayload>
> = {
  kind: 'inventory.relocate',
  tool: {
    name: 'relocate-items',
    capability: 'inventory.adjust',
    description:
      "Move whole stock rows into one room in a single all-or-nothing order — the Inventory list's bulk move. Give the destination as toRoomId (from list-rooms) and say which rows to take with roomId, category, and/or nameContains, combined as an AND; at least one is required. Each row moves at its full on-hand count and merges into a matching row already in the destination, and rows already there are left out. At most 200 rows per order. Changes WHERE stock is, never how much of it there is — use adjust-quantity for a count. Stages a card the user confirms.",
    inputSchema: relocateInput,
  },
  payloadSchema: relocatePayload,

  async build(ctx, input) {
    const rooms = await loadRooms(ctx);
    const destination = rooms.get(input.toRoomId);
    if (!destination) throw new ToolError('not found', NO_SUCH_ROOM);
    const scope = await resolveScope(ctx, input, rooms);
    if (scope.rows.length === 0) {
      throw new ToolError('not found', 'nothing matches that — narrow it differently');
    }
    // bulk_move_to_room counts a row already in the destination as skipped, so
    // dropping them here makes the card's number the number that actually moves.
    const moving = scope.rows.filter((r) => r.roomId !== input.toRoomId);
    const alreadyThere = scope.rows.length - moving.length;
    if (moving.length === 0) {
      throw new ToolError(
        'invalid input',
        `all ${scope.rows.length} of those are already in ${destination.name}`,
      );
    }
    if (moving.length > RELOCATE_MAX_ROWS) {
      throw new ToolError(
        'invalid input',
        `that is ${moving.length} stock rows and one order carries at most ${RELOCATE_MAX_ROWS} — narrow it to one room or one category and move them in batches`,
      );
    }
    const n = moving.length;
    // A scope pinned to one room already names where the stock is leaving; any
    // other scope can reach across the whole org, so the card names the rooms.
    const leaving = scope.room ? null : roomSpread(moving, rooms);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'inventory.relocate',
        display: {
          title: `Move ${n} ${pluralizeUnit('item', n)} to ${destination.name}`,
          rows: [
            { label: 'Destination', value: roomLabel(destination) },
            ...scope.display,
            ...(leaving ? [{ label: 'Leaving', value: leaving.text }] : []),
            { label: 'Items', value: String(n) },
            ...namedRows(moving),
          ],
          consequence:
            `Each row moves whole and merges into a matching row already in ${destination.name}; if any line fails the whole order rolls back and nothing moves.` +
            (leaving && leaving.count > 1
              ? ` It takes every matching row out of ${leaving.count} rooms and leaves each of them with none.`
              : '') +
            (alreadyThere > 0
              ? ` ${alreadyThere} ${pluralizeUnit('item', alreadyThere)} ${alreadyThere === 1 ? 'is' : 'are'} already there and left out.`
              : '') +
            ' Facility totals stay the same — undoing this means moving them back.',
        },
        payload: { toRoomId: input.toRoomId, itemIds: moving.map((r) => r.id) },
      },
    };
  },

  async confirm(ctx, { toRoomId, itemIds }) {
    // Read fresh rather than carried on the card: the receipt names the room as
    // it is now, and a room that is not this org's stops before any write.
    const destination = (await loadRooms(ctx)).get(toRoomId);
    if (!destination) throw new ToolError('not found', 'that room is no longer here');
    await requireLiveRows(ctx, itemIds);
    let result;
    try {
      result = await bulkMoveToRoom(ctx.sb, toRoomId, itemIds);
    } catch (err) {
      throw refusalToToolError(err);
    }
    if (!result.ok) {
      // The RPC reports a rollback in its RESULT, not by throwing. Counts are
      // exactly as they were, which is what the route's 409 says too.
      throw new ToolError('temporary failure', 'nothing moved — the order rolled back, try again');
    }
    const moved = result.moved ?? 0;
    const skipped = result.skipped ?? 0;
    const sentence = `✓ Moved ${moved} ${pluralizeUnit('item', moved)} to ${destination.name}.`;
    return skipped === 0
      ? sentence
      : `${sentence} ${skipped} ${skipped === 1 ? 'was' : 'were'} already there.`;
  },
};

// A target is only ever SET here. Clearing one needs the per-row RPC's `p_clear`,
// which the batch RPC has no parameter for — it coalesces nulls, so a null target
// silently means "leave it alone" — and a target of 0 reads as no target at all
// while still marking the row operator-set. Hence min 1, on the schema and on the
// editable number alike, so an edit cannot get past it either.
const targetLevel = z.number().int().min(1).max(1_000_000);

const setTargetsInput = z.object({
  target: targetLevel.describe('The target level for every one of those rows.'),
  ...scopeShape,
});
const setTargetsPayload = z.object({
  target: targetLevel,
  itemIds: z.array(z.string().uuid()).min(1).max(BULK_TARGET_MAX_ROWS),
});

export const setItemTargetsAction: ActionDefinition<
  z.infer<typeof setTargetsInput>,
  z.infer<typeof setTargetsPayload>
> = {
  kind: 'inventory.set-targets',
  tool: {
    name: 'set-item-targets',
    capability: 'inventory.adjust',
    description:
      'Set ONE target level (par) across a set of stock rows — the level a row is measured against, below which it reads as low. Choose the rows with roomId (from list-rooms), category, and/or nameContains, combined as an AND; at least one is required, and at most 500 rows per request. A target is per room, so the same product in three rooms is three rows with three targets. This only sets a target: it cannot clear one, and it never changes a count. A row with no target today is neutral at ANY quantity, so giving it one can turn it low or critical immediately, and it is marked operator-chosen for good — it will never be given a recommended target again. Stages a card the user confirms.',
    inputSchema: setTargetsInput,
  },
  payloadSchema: setTargetsPayload,

  async build(ctx, input) {
    const rooms = await loadRooms(ctx);
    const scope = await resolveScope(ctx, input, rooms);
    if (scope.rows.length === 0) {
      throw new ToolError('not found', 'nothing matches that — narrow it differently');
    }
    if (scope.rows.length > BULK_TARGET_MAX_ROWS) {
      throw new ToolError(
        'invalid input',
        `that is ${scope.rows.length} stock rows and one request carries at most ${BULK_TARGET_MAX_ROWS} — narrow it to one room or one category and set them in batches`,
      );
    }
    const n = scope.rows.length;
    const changing = scope.rows.filter((r) => r.reorderPoint !== input.target).length;
    // PM-432: null and 0 both read as "no target" — neutral at any quantity,
    // including zero. These are the rows a target can flip to low outright.
    const untargeted = scope.rows.filter((r) => (r.reorderPoint ?? 0) <= 0).length;
    const below = scope.rows.filter((r) => r.quantity < input.target).length;
    // Same blast radius as relocate: a target is per room, so a category- or
    // name-only scope sets one on rows in rooms the user never named.
    const spread = scope.room ? null : roomSpread(scope.rows, rooms);
    return {
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'inventory.set-targets',
        display: {
          // The target is the editable number, so it is in neither the title nor
          // a row — it would go stale the moment the user changed it.
          title: `Set the target level for ${n} ${pluralizeUnit('item', n)}${scope.room ? ` in ${scope.room.name}` : ''}`,
          rows: [
            ...scope.display,
            ...(spread ? [{ label: 'Rooms', value: spread.text }] : []),
            { label: 'Items', value: String(n) },
            { label: 'Getting a new target', value: String(changing) },
            { label: 'No target today', value: String(untargeted) },
            { label: 'Below the new target', value: String(below) },
          ],
          consequence:
            'The rows below that target read as low or critical the moment this lands, which can put work on the Buy board or the Move tab; change the number above and more or fewer will be below it. Setting a target is one-way: these rows count as operator-set from now on and are never given a recommended target again.',
        },
        payload: { target: input.target, itemIds: scope.rows.map((r) => r.id) },
        numbers: [{ key: 'target', label: 'Target level', value: input.target, min: 1 }],
      },
    };
  },

  async confirm(ctx, { target, itemIds }) {
    await requireLiveRows(ctx, itemIds);
    let outcome;
    try {
      outcome = await setItemTargets(ctx.sb, ctx.session, { itemIds, reorderPoint: target });
    } catch (err) {
      throw refusalToToolError(err);
    }
    if (!outcome.ok) {
      // The batch RPC returns its rollback rather than throwing it; reporting
      // `ok` here would claim a success for a write that undid itself.
      throw new ToolError(
        'temporary failure',
        'nothing changed — the batch rolled back, try again',
      );
    }
    const written = outcome.updated;
    return `✓ Set a target of ${target} on ${written} ${pluralizeUnit('item', written)}.`;
  },
};
