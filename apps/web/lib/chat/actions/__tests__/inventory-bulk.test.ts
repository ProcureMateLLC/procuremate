import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import type { ActionProposal } from '@procuremate/shared-types';
import { ToolError } from '@/lib/chat/sanitize';
import { inventoryBulkTransferSchema } from '@/lib/validation/schemas';
import { RELOCATE_MAX_ROWS, relocateItems, setItemTargetsAction } from '../inventory-bulk';
import type { ActionContext } from '../index';

// listInventory is the selection read and is faked; everything downstream of the
// card — bulk-targets, the batch RPC wrappers — stays real so the tests exercise
// the actual write path and its rolled-back envelope.
vi.mock('@/lib/inventory/reads', () => ({ listInventory: vi.fn() }));
vi.mock('@/lib/locations/reads', () => ({ listLocations: vi.fn() }));
vi.mock('@/lib/locations/building-reads', () => ({ listBuildings: vi.fn() }));
vi.mock('@/lib/audit/log', () => ({ audit: vi.fn().mockResolvedValue(undefined) }));

import { listInventory } from '@/lib/inventory/reads';
import { listLocations } from '@/lib/locations/reads';
import { listBuildings } from '@/lib/locations/building-reads';
import { audit } from '@/lib/audit/log';

const MAIN = '11111111-1111-4111-8111-111111111111';
const PANTRY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const STORE = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NURSES = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const MED = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const CART = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const UNKNOWN = '99999999-9999-4999-8999-999999999999';

const session = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as ActionContext['session'];

interface Row {
  id: string;
  display_name: string | null;
  quantity_on_hand: number | null;
  unit: string | null;
  reorder_point: number | null;
  room_id: string | null;
}

function row(id: string, name: string, qty: number, rp: number | null, extra?: Partial<Row>): Row {
  return {
    id,
    display_name: name,
    quantity_on_hand: qty,
    unit: null,
    reorder_point: rp,
    room_id: PANTRY,
    ...extra,
  };
}

const id = (n: number) => `${n}${'0'.repeat(7)}-0000-4000-8000-${'0'.repeat(12)}`;

/** The org's rooms, shaped the way `listLocations` hands them back. */
function roomList(entries: { id: string; name: string }[]) {
  return entries.map((r, i) => ({
    ...r,
    buildingId: MAIN,
    sortOrder: i,
    cameraIds: [],
    cameraLive: false,
    cameraLastSeenAt: null,
  }));
}

/** One same-named row per entry of `spec`, in the room that entry names. */
function rowsInRooms(spec: (string | null)[]): Row[] {
  return spec.map((roomId, i) =>
    row(
      `${(i + 20).toString().padStart(8, '0')}-0000-4000-8000-000000000000`,
      'Nitrile Gloves',
      1,
      null,
      { room_id: roomId },
    ),
  );
}

/** `[[room, howMany], …]` → the flat row spec `rowsInRooms` takes. */
const across = (counts: [string | null, number][]): (string | null)[] =>
  counts.flatMap(([roomId, n]) => Array.from({ length: n }, () => roomId));

/**
 * Six rows in the Pantry chosen so every derived count differs: at a target of
 * 12 that is 6 items, 5 getting a new number, 4 with no target today, 3 below.
 */
const PANTRY_ROWS: Row[] = [
  row(id(1), 'Nitrile Gloves', 4, null, { unit: 'box' }),
  row(id(2), 'Bleach', 20, 10),
  row(id(3), 'Paper Towels', 2, null),
  row(id(4), 'Masks', 30, 12),
  row(id(5), 'Gowns', 5, 0),
  row(id(6), 'Wipes', 40, null),
];

/** A Supabase stand-in: `from` answers the confirm-time liveness read, `rpc` the write. */
function makeSb(opts: { live?: Row[]; rpc?: (fn: string, args: unknown) => unknown } = {}) {
  const rpc = vi.fn((fn: string, args: unknown) => {
    const data = opts.rpc ? opts.rpc(fn, args) : { ok: true };
    return Promise.resolve({ data, error: null });
  });
  const filters: [string, unknown[]][] = [];
  const chain: Record<string, unknown> = {
    then: (resolve: (r: { data: Row[]; error: null }) => unknown) =>
      resolve({ data: opts.live ?? [], error: null }),
  };
  for (const fn of ['select', 'eq', 'in', 'is'] as const) {
    chain[fn] = vi.fn((...args: unknown[]) => {
      filters.push([fn, args]);
      return chain;
    });
  }
  const sb = { from: vi.fn(() => chain), rpc };
  return {
    ctx: { sb, session, origin: 'http://test' } as unknown as ActionContext,
    rpc,
    filters,
  };
}

function proposalOf(result: { kind: string; proposal?: unknown }): ActionProposal {
  expect(result.kind).toBe('write');
  return result.proposal as ActionProposal;
}

function valueOf(proposal: ActionProposal, label: string): string | undefined {
  return proposal.display.rows.find((r) => r.label === label)?.value;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(listBuildings).mockResolvedValue([
    { id: MAIN, name: 'Main Building', address: null, sortOrder: 0, roomCount: 2 },
  ]);
  vi.mocked(listLocations).mockResolvedValue(
    roomList([
      { id: PANTRY, name: 'Pantry' },
      { id: STORE, name: 'Storeroom' },
      { id: NURSES, name: 'Nurses Station' },
      { id: MED, name: 'Med Room' },
      { id: CART, name: 'Supply Cart' },
    ]),
  );
  vi.mocked(listInventory).mockResolvedValue(PANTRY_ROWS as never);
});

describe('the two bulk tools are gated exactly like the routes they wrap', () => {
  it('declares the capability the RPCs check, and no role gate the routes do not have', () => {
    for (const action of [relocateItems, setItemTargetsAction]) {
      // bulk_move_to_room and bulk_update_inventory_metadata both refuse without
      // inventory.adjust, which staff hold — an adminOnly here would refuse
      // people the Inventory list's own bulk bar admits.
      expect(action.tool.capability).toBe('inventory.adjust');
      expect(action.tool.adminOnly).toBeUndefined();
    }
  });

  it('keeps every tool input field a shape the model can actually see', () => {
    for (const action of [relocateItems, setItemTargetsAction]) {
      const shape = (action.tool.inputSchema as unknown as z.ZodObject).shape as Record<
        string,
        z.ZodType
      >;
      for (const [key, field] of Object.entries(shape)) {
        const inner: z.ZodType =
          field instanceof z.ZodOptional ? (field.unwrap() as z.ZodType) : field;
        expect(
          inner instanceof z.ZodString || inner instanceof z.ZodNumber,
          `${action.tool.name}.${key}`,
        ).toBe(true);
      }
    }
  });
});

describe('relocate-items build', () => {
  it('refuses to act on the whole workspace when no scope is given', async () => {
    const { ctx } = makeSb();
    await expect(relocateItems.build(ctx, { toRoomId: STORE })).rejects.toMatchObject({
      category: 'invalid input',
    });
    expect(listInventory).not.toHaveBeenCalled();
  });

  it('refuses a destination that is not a room in this workspace', async () => {
    const { ctx } = makeSb();
    await expect(
      relocateItems.build(ctx, { toRoomId: UNKNOWN, roomId: PANTRY }),
    ).rejects.toMatchObject({ category: 'not found' });
  });

  it('names the destination and accounts for every row, listing the first few', async () => {
    const { ctx } = makeSb();
    const proposal = proposalOf(
      await relocateItems.build(ctx, { toRoomId: STORE, roomId: PANTRY }),
    );

    expect(proposal.kind).toBe('inventory.relocate');
    expect(proposal.display.title).toBe('Move 6 items to Storeroom');
    expect(valueOf(proposal, 'Destination')).toBe('Storeroom · Main Building');
    expect(valueOf(proposal, 'Room')).toBe('Pantry · Main Building');
    expect(valueOf(proposal, 'Items')).toBe('6');
    // Five named, and the sixth is declared rather than quietly dropped.
    expect(valueOf(proposal, 'Nitrile Gloves')).toBe('4 boxes');
    expect(valueOf(proposal, 'Not listed')).toBe('1 more item');
    expect(proposal.payload.itemIds).toEqual(PANTRY_ROWS.map((r) => r.id));
    expect(proposal.numbers).toBeUndefined();
  });

  it('leaves out rows already in the destination and says so', async () => {
    vi.mocked(listInventory).mockResolvedValue([
      PANTRY_ROWS[0]!,
      { ...PANTRY_ROWS[1]!, room_id: STORE },
    ] as never);
    const { ctx } = makeSb();
    const proposal = proposalOf(
      await relocateItems.build(ctx, { toRoomId: STORE, nameContains: 'e' }),
    );

    expect(valueOf(proposal, 'Items')).toBe('1');
    expect(proposal.payload.itemIds).toEqual([PANTRY_ROWS[0]!.id]);
    expect(proposal.display.consequence).toContain('1 item is already there');
  });

  it('refuses when nothing matches, and when everything already sits in the destination', async () => {
    const { ctx } = makeSb();
    vi.mocked(listInventory).mockResolvedValue([] as never);
    await expect(
      relocateItems.build(ctx, { toRoomId: STORE, roomId: PANTRY }),
    ).rejects.toMatchObject({ category: 'not found' });

    vi.mocked(listInventory).mockResolvedValue(
      PANTRY_ROWS.map((r) => ({ ...r, room_id: STORE })) as never,
    );
    await expect(
      relocateItems.build(ctx, { toRoomId: STORE, roomId: PANTRY }),
    ).rejects.toMatchObject({ category: 'invalid input' });
  });

  it('refuses more rows than one order carries, naming the cap', async () => {
    vi.mocked(listInventory).mockResolvedValue(
      Array.from({ length: RELOCATE_MAX_ROWS + 1 }, (_, i) =>
        row(
          `${(i + 10).toString().padStart(8, '0')}-0000-4000-8000-000000000000`,
          `Item ${i}`,
          1,
          null,
        ),
      ) as never,
    );
    const { ctx } = makeSb();
    await expect(relocateItems.build(ctx, { toRoomId: STORE, roomId: PANTRY })).rejects.toThrow(
      String(RELOCATE_MAX_ROWS),
    );
  });

  it('caps at the number the bulk-transfer route accepts', () => {
    const ids = Array.from(
      { length: RELOCATE_MAX_ROWS },
      (_, i) => `${(i + 10).toString().padStart(8, '0')}-0000-4000-8000-000000000000`,
    );
    expect(
      inventoryBulkTransferSchema.safeParse({ item_ids: ids, to_location_id: STORE }).success,
    ).toBe(true);
    expect(
      inventoryBulkTransferSchema.safeParse({ item_ids: [...ids, UNKNOWN], to_location_id: STORE })
        .success,
    ).toBe(false);
  });
});

describe('the cards name the rooms the selection actually spans', () => {
  it('tells a name-only relocate which rooms it is emptying, biggest first', async () => {
    // "Move all the gloves to the storeroom" said while standing in the Pantry:
    // the filter matches nine rows across three rooms, the nurses' station cart
    // among them. The card has to say that before it is confirmed.
    vi.mocked(listInventory).mockResolvedValue(
      rowsInRooms(
        across([
          [PANTRY, 4],
          [MED, 3],
          [NURSES, 2],
        ]),
      ) as never,
    );
    const { ctx } = makeSb();

    const proposal = proposalOf(
      await relocateItems.build(ctx, { toRoomId: STORE, nameContains: 'glove' }),
    );

    expect(proposal.display.title).toBe('Move 9 items to Storeroom');
    expect(valueOf(proposal, 'Matching')).toBe('glove');
    expect(valueOf(proposal, 'Leaving')).toBe('Pantry (4), Med Room (3), Nurses Station (2)');
    expect(valueOf(proposal, 'Items')).toBe('9');
    expect(proposal.display.consequence).toContain('takes every matching row out of 3 rooms');
  });

  it('counts the rooms it cannot name, and says so for a row with no room', async () => {
    vi.mocked(listInventory).mockResolvedValue(
      rowsInRooms(
        across([
          [PANTRY, 4],
          [MED, 3],
          [null, 2],
          [CART, 1],
          [NURSES, 1],
        ]),
      ) as never,
    );
    const { ctx } = makeSb();

    const proposal = proposalOf(
      await relocateItems.build(ctx, { toRoomId: STORE, category: 'ppe' }),
    );

    expect(valueOf(proposal, 'Leaving')).toBe(
      'Pantry (4), Med Room (3), No room (2), +2 more rooms',
    );
    expect(proposal.display.consequence).toContain('takes every matching row out of 5 rooms');
  });

  it('counts only the rows that actually move, not the ones already there', async () => {
    vi.mocked(listInventory).mockResolvedValue(
      rowsInRooms(
        across([
          [PANTRY, 2],
          [STORE, 3],
        ]),
      ) as never,
    );
    const { ctx } = makeSb();

    const proposal = proposalOf(
      await relocateItems.build(ctx, { toRoomId: STORE, nameContains: 'glove' }),
    );

    // The three rows already in the Storeroom are left out of the order, so the
    // destination must not show up as a room the stock is leaving.
    expect(valueOf(proposal, 'Leaving')).toBe('Pantry (2)');
    expect(proposal.display.consequence).not.toContain('takes every matching row out of');
  });

  it('adds no room breakdown when the scope is one room — the Room row is it', async () => {
    const { ctx } = makeSb();

    const proposal = proposalOf(
      await relocateItems.build(ctx, { toRoomId: STORE, roomId: PANTRY }),
    );

    expect(valueOf(proposal, 'Room')).toBe('Pantry · Main Building');
    expect(valueOf(proposal, 'Leaving')).toBeUndefined();
    expect(proposal.display.consequence).not.toContain('takes every matching row out of');
  });

  it('names the rooms a category-wide target lands in', async () => {
    vi.mocked(listInventory).mockResolvedValue(
      rowsInRooms(
        across([
          [NURSES, 3],
          [PANTRY, 2],
        ]),
      ) as never,
    );
    const { ctx } = makeSb();

    const proposal = proposalOf(
      await setItemTargetsAction.build(ctx, { target: 12, category: 'ppe' }),
    );

    expect(valueOf(proposal, 'Category')).toBe('ppe');
    expect(valueOf(proposal, 'Rooms')).toBe('Nurses Station (3), Pantry (2)');
    expect(valueOf(proposal, 'Items')).toBe('5');
  });

  it('adds no room breakdown to a room-scoped target — the title already names it', async () => {
    const { ctx } = makeSb();

    const proposal = proposalOf(
      await setItemTargetsAction.build(ctx, { target: 12, roomId: PANTRY }),
    );

    expect(proposal.display.title).toBe('Set the target level for 6 items in Pantry');
    expect(valueOf(proposal, 'Rooms')).toBeUndefined();
  });
});

describe('relocate-items confirm', () => {
  const payload = { toRoomId: STORE, itemIds: [id(1), id(2)] };

  it('moves through the atomic RPC and reports what it says it moved', async () => {
    const { ctx, rpc } = makeSb({
      live: [PANTRY_ROWS[0]!, PANTRY_ROWS[1]!],
      rpc: () => ({ ok: true, moved: 1, skipped: 1 }),
    });

    const receipt = await relocateItems.confirm(ctx, payload);

    expect(rpc).toHaveBeenCalledWith('bulk_move_to_room', {
      p_to_room_id: STORE,
      p_item_ids: payload.itemIds,
    });
    // The counts come from the RPC's answer, not from the two ids we sent.
    expect(receipt).toBe('✓ Moved 1 item to Storeroom. 1 was already there.');
  });

  it('never claims a move when the batch rolled back', async () => {
    const { ctx } = makeSb({
      live: [PANTRY_ROWS[0]!, PANTRY_ROWS[1]!],
      rpc: () => ({ ok: false, rolledBack: true, error: 'not found: item …' }),
    });

    await expect(relocateItems.confirm(ctx, payload)).rejects.toMatchObject({
      category: 'temporary failure',
    });
  });

  it('relays the capability refusal the RPC raises', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValue({ data: null, error: { message: 'forbidden: capability' } });
    const { ctx } = makeSb({ live: [PANTRY_ROWS[0]!, PANTRY_ROWS[1]!] });
    (ctx.sb as unknown as { rpc: unknown }).rpc = rpc;

    await expect(relocateItems.confirm(ctx, payload)).rejects.toMatchObject({
      category: 'permission denied',
    });
  });

  it('stops before the write when a staged row has since gone', async () => {
    const { ctx, rpc } = makeSb({ live: [PANTRY_ROWS[0]!] });

    await expect(relocateItems.confirm(ctx, payload)).rejects.toMatchObject({
      category: 'not found',
    });
    expect(rpc).not.toHaveBeenCalled();
  });

  it('refuses a destination that is no longer a room here', async () => {
    const { ctx, rpc } = makeSb({ live: [PANTRY_ROWS[0]!, PANTRY_ROWS[1]!] });

    await expect(
      relocateItems.confirm(ctx, { ...payload, toRoomId: UNKNOWN }),
    ).rejects.toMatchObject({ category: 'not found' });
    expect(rpc).not.toHaveBeenCalled();
  });
});

describe('set-item-targets build', () => {
  it('counts, from the real rows, what changes and what turns low', async () => {
    const { ctx } = makeSb();
    const proposal = proposalOf(
      await setItemTargetsAction.build(ctx, { target: 12, roomId: PANTRY }),
    );

    expect(proposal.kind).toBe('inventory.set-targets');
    expect(proposal.display.title).toBe('Set the target level for 6 items in Pantry');
    expect(valueOf(proposal, 'Items')).toBe('6');
    expect(valueOf(proposal, 'Getting a new target')).toBe('5');
    expect(valueOf(proposal, 'No target today')).toBe('4');
    expect(valueOf(proposal, 'Below the new target')).toBe('3');
  });

  it('states the permanence and the immediate flip to low', async () => {
    const { ctx } = makeSb();
    const proposal = proposalOf(
      await setItemTargetsAction.build(ctx, { target: 12, roomId: PANTRY }),
    );

    expect(proposal.display.consequence).toContain('low or critical');
    expect(proposal.display.consequence).toContain('operator-set');
  });

  it('makes the target the one editable number and never repeats it as a row', async () => {
    const { ctx } = makeSb();
    const proposal = proposalOf(
      await setItemTargetsAction.build(ctx, { target: 12, roomId: PANTRY }),
    );

    expect(proposal.numbers).toEqual([{ key: 'target', label: 'Target level', value: 12, min: 1 }]);
    expect(proposal.payload.target).toBe(12);
    expect(proposal.display.rows.map((r) => r.value)).not.toContain('12');
  });

  it('refuses without a scope, and when nothing matches', async () => {
    const { ctx } = makeSb();
    await expect(setItemTargetsAction.build(ctx, { target: 5 })).rejects.toMatchObject({
      category: 'invalid input',
    });

    vi.mocked(listInventory).mockResolvedValue([] as never);
    await expect(
      setItemTargetsAction.build(ctx, { target: 5, category: 'ppe' }),
    ).rejects.toMatchObject({ category: 'not found' });
  });

  it('refuses more rows than one request carries, naming the cap', async () => {
    vi.mocked(listInventory).mockResolvedValue(
      Array.from({ length: 501 }, (_, i) =>
        row(
          `${(i + 10).toString().padStart(8, '0')}-0000-4000-8000-000000000000`,
          `Item ${i}`,
          1,
          null,
        ),
      ) as never,
    );
    const { ctx } = makeSb();
    await expect(setItemTargetsAction.build(ctx, { target: 5, category: 'ppe' })).rejects.toThrow(
      '500',
    );
  });

  it('rejects an edited target the RPC would treat as no target at all', () => {
    expect(
      setItemTargetsAction.payloadSchema.safeParse({ target: 0, itemIds: [id(1)] }).success,
    ).toBe(false);
    expect(
      setItemTargetsAction.payloadSchema.safeParse({ target: 1, itemIds: [id(1)] }).success,
    ).toBe(true);
  });
});

describe('set-item-targets confirm', () => {
  const payload = { target: 12, itemIds: [id(1), id(2)] };

  it('writes through the shared helper, audits, and reports the rows it wrote', async () => {
    const { ctx, rpc } = makeSb({
      live: [PANTRY_ROWS[0]!, PANTRY_ROWS[1]!],
      rpc: () => ({ ok: true, results: [{ id: id(1) }, { id: id(2) }] }),
    });

    const receipt = await setItemTargetsAction.confirm(ctx, payload);

    const [fn, args] = rpc.mock.calls[0] as [string, { p_items: Record<string, unknown>[] }];
    expect(fn).toBe('bulk_update_inventory_metadata');
    expect(args.p_items).toEqual([
      expect.objectContaining({ id: id(1), reorder_point: 12 }),
      expect.objectContaining({ id: id(2), reorder_point: 12 }),
    ]);
    expect(audit).toHaveBeenCalledWith(
      session,
      'bulk_inventory_action',
      expect.objectContaining({ metadata: { action: 'set_reorder_point', count: 2 } }),
    );
    expect(receipt).toBe('✓ Set a target of 12 on 2 items.');
  });

  it('never claims a success for a batch that rolled back', async () => {
    const { ctx } = makeSb({
      live: [PANTRY_ROWS[0]!, PANTRY_ROWS[1]!],
      rpc: () => ({ ok: false, rolledBack: true, attempted: 2, errors: [] }),
    });

    await expect(setItemTargetsAction.confirm(ctx, payload)).rejects.toBeInstanceOf(ToolError);
    expect(audit).not.toHaveBeenCalled();
  });

  it('relays the capability refusal the RPC raises', async () => {
    const { ctx } = makeSb({ live: [PANTRY_ROWS[0]!, PANTRY_ROWS[1]!] });
    (ctx.sb as unknown as { rpc: unknown }).rpc = vi
      .fn()
      .mockResolvedValue({ data: null, error: { message: 'forbidden: capability' } });

    await expect(setItemTargetsAction.confirm(ctx, payload)).rejects.toMatchObject({
      category: 'permission denied',
    });
    expect(audit).not.toHaveBeenCalled();
  });

  it('stops before the write when a staged row has since gone', async () => {
    const { ctx, rpc } = makeSb({ live: [PANTRY_ROWS[0]!] });

    await expect(setItemTargetsAction.confirm(ctx, payload)).rejects.toMatchObject({
      category: 'not found',
    });
    expect(rpc).not.toHaveBeenCalled();
  });
});
