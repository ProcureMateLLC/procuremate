import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ToolError } from '@/lib/chat/sanitize';
import {
  listRecentCountChangesRead,
  listRemovedItemsRead,
  restoreItem,
  undoCountChange,
} from '../inventory-lifecycle';
import type { ActionContext } from '../index';
import type { RecentCountChange, RemovedInventoryItem } from '@/lib/inventory/reads';
import type * as ReadsModule from '@/lib/inventory/reads';

// Only the two reads are faked: the refusal sentences they share with the
// action stay real, so a receipt can never drift from what the read says.
vi.mock('@/lib/inventory/reads', async (importOriginal) => ({
  ...(await importOriginal<typeof ReadsModule>()),
  listRemovedInventoryItems: vi.fn(),
  listRecentCountChanges: vi.fn(),
}));
vi.mock('@/lib/inventory/writes', () => ({
  restoreInventoryItem: vi.fn(),
  undoInventoryChange: vi.fn(),
}));
vi.mock('@/lib/notifications/low-stock-alert', () => ({ scheduleLowStockRefresh: vi.fn() }));

import { listRecentCountChanges, listRemovedInventoryItems } from '@/lib/inventory/reads';
import { restoreInventoryItem, undoInventoryChange } from '@/lib/inventory/writes';
import { scheduleLowStockRefresh } from '@/lib/notifications/low-stock-alert';

const GLOVES = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GLOVES_PANTRY = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const WIPES = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CHANGE = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const session = {
  userId: 'u-1',
  email: 'staff@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'staff',
} as ActionContext['session'];

interface Result {
  data: unknown;
  error: { message: string } | null;
}

/** A ctx whose `sb.from(...)` answers the queued results in call order. */
function makeCtx(results: Result[] = []) {
  const queue = [...results];
  const next = () => {
    const r = queue.shift();
    if (!r) throw new Error('the action made more queries than the test queued');
    return r;
  };
  const from = vi.fn(() => {
    const chain: Record<string, unknown> = {
      then: (resolve: (r: Result) => unknown) => resolve(next()),
      maybeSingle: vi.fn(() => Promise.resolve(next())),
    };
    for (const fn of ['select', 'eq', 'in'] as const) {
      chain[fn] = vi.fn(() => chain);
    }
    return chain;
  });
  return {
    ctx: { sb: { from, rpc: vi.fn() }, session, origin: 'http://test' } as unknown as ActionContext,
    from,
  };
}

function removed(over: Partial<RemovedInventoryItem> = {}): RemovedInventoryItem {
  return {
    id: GLOVES,
    name: 'Nitrile Gloves',
    roomName: 'Kitchen',
    quantity: 12,
    unit: 'box',
    canonicalItemId: 'canon-1',
    removedAt: '2026-09-10T09:00:00.000Z',
    removedBy: 'Maria Lopez',
    reason: 'expired',
    restorable: true,
    blockedReason: null,
    ...over,
  };
}

const MERGED_AWAY = 'SunnyD was merged into Sunny D — add the stock to Sunny D instead';

function change(over: Partial<RecentCountChange> = {}): RecentCountChange {
  return {
    id: CHANGE,
    itemId: GLOVES,
    itemName: 'Nitrile Gloves',
    roomName: 'Kitchen',
    delta: -3,
    quantityOnHand: 9,
    quantityAfterUndo: 12,
    source: 'camera',
    sourceLabel: 'Camera',
    at: '2026-09-11T10:00:00.000Z',
    who: 'Maria Lopez',
    undoable: true,
    blockedReason: null,
    ...over,
  };
}

/** The proposal a build staged, or a failure if it staged nothing. */
function proposalOf(result: Awaited<ReturnType<typeof restoreItem.build>>) {
  if (result.kind !== 'write' || result.proposal.tool !== 'action') {
    throw new Error('expected an action proposal');
  }
  return result.proposal;
}

function rowValue(rows: { label: string; value: string }[], label: string): string | undefined {
  return rows.find((r) => r.label === label)?.value;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('list-removed-items', () => {
  it('is the ungated read that grounds a restore, and passes a name through as a search', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([removed(), removed({ id: WIPES })]);

    const out = await listRemovedItemsRead.run(ctx, { item: 'glove' });

    expect(listRemovedInventoryItems).toHaveBeenCalledWith(ctx.sb, 'org-1', { search: 'glove' });
    expect(out.resultCount).toBe(2);
    expect(out.data).toEqual({ items: [removed(), removed({ id: WIPES })] });
    expect(listRemovedItemsRead.tool.adminOnly).toBeUndefined();
  });
});

describe('restore-item', () => {
  it('declares the capability its RPC checks, and no role gate — the route has none', () => {
    expect(restoreItem.tool.capability).toBe('inventory.soft_remove');
    expect(restoreItem.tool.adminOnly).toBeUndefined();
    expect(restoreItem.kind).toBe('inventory.restore');
  });

  it('stages one room with the quantity it comes back with, and never writes', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([removed()]);

    const proposal = proposalOf(await restoreItem.build(ctx, { itemIds: [GLOVES] }));

    expect(listRemovedInventoryItems).toHaveBeenCalledWith(ctx.sb, 'org-1', { ids: [GLOVES] });
    expect(proposal.kind).toBe('inventory.restore');
    expect(proposal.display.title).toBe('Restore Nitrile Gloves');
    expect(proposal.display.rows).toEqual([
      { label: 'Item', value: 'Nitrile Gloves' },
      { label: 'Room', value: 'Kitchen' },
      { label: 'Quantity', value: '12' },
      { label: 'Removed', value: 'Sep 10, 2026 by Maria Lopez' },
      { label: 'Reason', value: 'expired' },
    ]);
    // Removing cancelled this item's reorder suggestions and restoring does not
    // bring them back — the one thing the rows cannot show.
    expect(proposal.display.consequence).toMatch(/stay cancelled/i);
    expect(proposal.payload).toEqual({ itemIds: [GLOVES] });
    // Nothing is editable: restore takes no number.
    expect(proposal.numbers).toBeUndefined();
    expect(restoreInventoryItem).not.toHaveBeenCalled();
  });

  it('lists every room a product was removed from, with the total coming back', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([
      removed(),
      removed({ id: GLOVES_PANTRY, roomName: 'Pantry', quantity: 3, reason: null }),
    ]);

    const proposal = proposalOf(await restoreItem.build(ctx, { itemIds: [GLOVES, GLOVES_PANTRY] }));

    expect(rowValue(proposal.display.rows, 'Rooms')).toBe('Kitchen (12), Pantry (3)');
    expect(rowValue(proposal.display.rows, 'Quantity')).toBe('15');
    expect(rowValue(proposal.display.rows, 'Room')).toBeUndefined();
  });

  it('refuses an id that is not a removed row rather than staging a card that overstates', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([]);
    await expect(restoreItem.build(ctx, { itemIds: [GLOVES] })).rejects.toMatchObject({
      category: 'not found',
    });

    vi.mocked(listRemovedInventoryItems).mockResolvedValue([removed()]);
    await expect(
      restoreItem.build(ctx, { itemIds: [GLOVES, GLOVES_PANTRY] }),
    ).rejects.toMatchObject({
      category: 'invalid input',
      detail:
        'only 1 of those 2 ids is a removed item — list-removed-items shows what can be put back',
    });
  });

  it('refuses ids that are different products — one card names one item', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([
      removed(),
      removed({ id: WIPES, name: 'Wipes', canonicalItemId: 'canon-2', roomName: 'Pantry' }),
    ]);

    await expect(restoreItem.build(ctx, { itemIds: [GLOVES, WIPES] })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'restore one item at a time — those ids are different products',
    });
  });

  it('refuses at build a row the read says cannot come back, with the read’s own reason', async () => {
    // Staging the other room alone would promise less than the user asked for.
    const { ctx } = makeCtx();
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([
      removed(),
      removed({
        id: GLOVES_PANTRY,
        roomName: 'Pantry',
        restorable: false,
        blockedReason: MERGED_AWAY,
      }),
    ]);

    await expect(
      restoreItem.build(ctx, { itemIds: [GLOVES, GLOVES_PANTRY] }),
    ).rejects.toMatchObject({ category: 'invalid input', detail: MERGED_AWAY });
    expect(restoreInventoryItem).not.toHaveBeenCalled();
  });

  it('refuses at confirm, before any write, a row that can no longer come back', async () => {
    // Someone stocked the room again between staging and confirming.
    const stocked = 'Nitrile Gloves is already stocked in Kitchen — adjust that count instead';
    const { ctx, from } = makeCtx();
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([
      removed({ restorable: false, blockedReason: stocked }),
    ]);

    await expect(restoreItem.confirm(ctx, { itemIds: [GLOVES] })).rejects.toMatchObject({
      category: 'invalid input',
      detail: stocked,
    });
    expect(restoreInventoryItem).not.toHaveBeenCalled();
    expect(from).not.toHaveBeenCalled();
  });

  it('tells a restore that lost the race to a re-stock why, instead of a temporary failure', async () => {
    // The check passed, then a live row for the same product landed in that
    // room before the write: the one-live-row-per-room index refuses it, and
    // no retry can ever succeed.
    const { ctx } = makeCtx([
      {
        data: [{ id: GLOVES, quantity_on_hand: 12, removed_at: '2026-09-10T09:00:00.000Z' }],
        error: null,
      },
    ]);
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([removed()]);
    vi.mocked(restoreInventoryItem).mockRejectedValue(
      new Error(
        'duplicate key value violates unique constraint "inventory_items_org_canonical_room_uidx"',
      ),
    );

    await expect(restoreItem.confirm(ctx, { itemIds: [GLOVES] })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Nitrile Gloves is already stocked in Kitchen — adjust that count instead',
    });
  });

  it('restores each row and reports the count read back after the write', async () => {
    // The post-write read is the receipt's source: it reports 14, not the 12
    // the card was staged with.
    const { ctx } = makeCtx([
      {
        data: [
          { id: GLOVES, quantity_on_hand: 14, removed_at: null },
          { id: GLOVES_PANTRY, quantity_on_hand: 3, removed_at: null },
        ],
        error: null,
      },
    ]);
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([
      removed(),
      removed({ id: GLOVES_PANTRY, roomName: 'Pantry', quantity: 3 }),
    ]);
    vi.mocked(restoreInventoryItem).mockResolvedValue(undefined);

    const receipt = await restoreItem.confirm(ctx, { itemIds: [GLOVES, GLOVES_PANTRY] });

    expect(restoreInventoryItem).toHaveBeenCalledTimes(2);
    expect(restoreInventoryItem).toHaveBeenCalledWith(ctx.sb, { itemId: GLOVES });
    expect(restoreInventoryItem).toHaveBeenCalledWith(ctx.sb, { itemId: GLOVES_PANTRY });
    expect(receipt).toBe('✓ Restored Nitrile Gloves in Kitchen, Pantry — 17 on hand.');
    // A restore writes no count, so the low-stock alert is refreshed directly.
    expect(scheduleLowStockRefresh).toHaveBeenCalledWith('org-1');
  });

  it('tells the truth when only some rows came back', async () => {
    const { ctx } = makeCtx([
      {
        data: [
          { id: GLOVES, quantity_on_hand: 12, removed_at: null },
          { id: GLOVES_PANTRY, quantity_on_hand: 3, removed_at: '2026-09-10T09:00:00.000Z' },
        ],
        error: null,
      },
    ]);
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([
      removed(),
      removed({ id: GLOVES_PANTRY, roomName: 'Pantry', quantity: 3 }),
    ]);
    vi.mocked(restoreInventoryItem)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('forbidden: item not found in org or not removed'));

    const receipt = await restoreItem.confirm(ctx, { itemIds: [GLOVES, GLOVES_PANTRY] });

    expect(receipt).toBe(
      '✓ Restored Nitrile Gloves in Kitchen — 12 on hand. Pantry did not come back.',
    );
  });

  it('does not let one room vouch for its namesake in another building', async () => {
    // Two buildings can both have a "Storage". Deciding what came back by room
    // NAME would let the one that succeeded cover for the one that did not, and
    // the receipt would claim a restore that never happened.
    const { ctx } = makeCtx([
      {
        data: [
          { id: GLOVES, quantity_on_hand: 12, removed_at: null },
          { id: GLOVES_PANTRY, quantity_on_hand: 3, removed_at: '2026-09-10T09:00:00.000Z' },
        ],
        error: null,
      },
    ]);
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([
      removed({ roomName: 'Storage' }),
      removed({ id: GLOVES_PANTRY, roomName: 'Storage', quantity: 3 }),
    ]);
    vi.mocked(restoreInventoryItem)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('forbidden: item not found in org or not removed'));

    const receipt = await restoreItem.confirm(ctx, { itemIds: [GLOVES, GLOVES_PANTRY] });

    expect(receipt).toBe(
      '✓ Restored Nitrile Gloves in Storage — 12 on hand. Storage did not come back.',
    );
  });

  it('calls a stale restore invalid input, not permission denied', async () => {
    // The RPC says "forbidden: item not found in org or not removed" for an item
    // that is already back — the prefix map would read that as a permission
    // problem, which is the wrong thing to tell a person.
    const { ctx } = makeCtx([{ data: [{ id: GLOVES, quantity_on_hand: 12 }], error: null }]);
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([removed()]);
    vi.mocked(restoreInventoryItem).mockRejectedValue(
      new Error('forbidden: item not found in org or not removed'),
    );

    const err = await restoreItem.confirm(ctx, { itemIds: [GLOVES] }).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(ToolError);
    expect(err).toMatchObject({
      category: 'invalid input',
      detail: 'that item is already back in inventory',
    });
  });

  it('relays a real refusal when nothing came back', async () => {
    const { ctx } = makeCtx([{ data: [{ id: GLOVES, quantity_on_hand: 12 }], error: null }]);
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([removed()]);
    vi.mocked(restoreInventoryItem).mockRejectedValue(new Error('forbidden: capability'));

    await expect(restoreItem.confirm(ctx, { itemIds: [GLOVES] })).rejects.toMatchObject({
      category: 'permission denied',
      detail: 'capability',
    });
    expect(scheduleLowStockRefresh).not.toHaveBeenCalled();
  });

  it('stops before any write when the ids are no longer removed', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRemovedInventoryItems).mockResolvedValue([]);

    await expect(restoreItem.confirm(ctx, { itemIds: [GLOVES] })).rejects.toMatchObject({
      category: 'not found',
    });
    expect(restoreInventoryItem).not.toHaveBeenCalled();
  });
});

describe('list-recent-count-changes', () => {
  it('grounds an undo by change id, passing the item filter and cap through', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRecentCountChanges).mockResolvedValue([change()]);

    const out = await listRecentCountChangesRead.run(ctx, { itemId: GLOVES, limit: 10 });

    expect(listRecentCountChanges).toHaveBeenCalledWith(ctx.sb, 'org-1', {
      itemId: GLOVES,
      limit: 10,
    });
    expect(out).toEqual({ data: { changes: [change()] }, resultCount: 1 });
  });
});

describe('undo-count-change', () => {
  it('carries no gate, exactly like the route it wraps', () => {
    expect(undoCountChange.tool.adminOnly).toBeUndefined();
    expect(undoCountChange.tool.capability).toBeUndefined();
    expect(undoCountChange.kind).toBe('inventory.undo-change');
  });

  it('says what the count will become, and never writes', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRecentCountChanges).mockResolvedValue([change()]);

    const proposal = proposalOf(await undoCountChange.build(ctx, { changeId: CHANGE }));

    expect(listRecentCountChanges).toHaveBeenCalledWith(ctx.sb, 'org-1', { changeId: CHANGE });
    expect(proposal.display.title).toBe('Undo the -3 on Nitrile Gloves');
    expect(rowValue(proposal.display.rows, 'Change')).toBe('-3 (Camera)');
    expect(rowValue(proposal.display.rows, 'Count now')).toBe('9');
    expect(rowValue(proposal.display.rows, 'Count after undo')).toBe('12');
    expect(rowValue(proposal.display.rows, 'When')).toBe('Sep 11, 2026 by Maria Lopez');
    expect(proposal.display.consequence).toMatch(/never erased/i);
    expect(proposal.payload).toEqual({ changeId: CHANGE });
    expect(undoInventoryChange).not.toHaveBeenCalled();
  });

  it('signs an addition so the card cannot be read backwards', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRecentCountChanges).mockResolvedValue([
      change({
        delta: 6,
        quantityOnHand: 20,
        quantityAfterUndo: 14,
        source: 'manual',
        sourceLabel: 'Manual adjustment',
      }),
    ]);

    const proposal = proposalOf(await undoCountChange.build(ctx, { changeId: CHANGE }));

    expect(proposal.display.title).toBe('Undo the +6 on Nitrile Gloves');
    expect(rowValue(proposal.display.rows, 'Change')).toBe('+6 (Manual adjustment)');
    expect(rowValue(proposal.display.rows, 'Count after undo')).toBe('14');
  });

  it.each([
    ['a correction cannot be undone — fix it with a plain count adjustment instead'],
    ['a transfer leg cannot be undone — move the stock back instead'],
    ['that change has already been undone'],
    ['undoing it would take the count below zero — 5 on hand, 8 to take back'],
  ])('refuses at build with the RPC’s own reason: %s', async (blockedReason) => {
    const { ctx } = makeCtx();
    vi.mocked(listRecentCountChanges).mockResolvedValue([
      change({ undoable: false, blockedReason }),
    ]);

    await expect(undoCountChange.build(ctx, { changeId: CHANGE })).rejects.toMatchObject({
      category: 'invalid input',
      detail: blockedReason,
    });
    expect(undoInventoryChange).not.toHaveBeenCalled();
  });

  it('refuses a change id it cannot see', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRecentCountChanges).mockResolvedValue([]);

    await expect(undoCountChange.build(ctx, { changeId: CHANGE })).rejects.toMatchObject({
      category: 'not found',
    });
  });

  it('reports the count read back after the write, not the projection', async () => {
    // Another change landed between staging and confirming, so the real count
    // after the undo is 15 — the card said 12.
    const { ctx } = makeCtx([{ data: { quantity_on_hand: 15 }, error: null }]);
    vi.mocked(listRecentCountChanges).mockResolvedValue([change()]);
    vi.mocked(undoInventoryChange).mockResolvedValue('correction-1');

    const receipt = await undoCountChange.confirm(ctx, { changeId: CHANGE });

    expect(undoInventoryChange).toHaveBeenCalledWith(ctx.sb, { changeId: CHANGE });
    expect(receipt).toBe('✓ Undid the -3 on Nitrile Gloves — 15 on hand.');
  });

  it('relays the RPC’s conflict sentence so a second undo says why', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRecentCountChanges).mockResolvedValue([change()]);
    vi.mocked(undoInventoryChange).mockRejectedValue(new Error('conflict: change already undone'));

    await expect(undoCountChange.confirm(ctx, { changeId: CHANGE })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'change already undone',
    });
  });

  it('keeps the change id out of the sentence a person reads', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRecentCountChanges).mockResolvedValue([change()]);
    vi.mocked(undoInventoryChange).mockRejectedValue(
      new Error(`not found: change ${CHANGE} does not exist in this organization`),
    );

    const err = await undoCountChange.confirm(ctx, { changeId: CHANGE }).catch((e: unknown) => e);

    expect(err).toMatchObject({ category: 'not found' });
    expect((err as ToolError).detail).not.toContain(CHANGE);
  });

  it('stops before the write when the change is gone', async () => {
    const { ctx } = makeCtx();
    vi.mocked(listRecentCountChanges).mockResolvedValue([]);

    await expect(undoCountChange.confirm(ctx, { changeId: CHANGE })).rejects.toMatchObject({
      category: 'not found',
    });
    expect(undoInventoryChange).not.toHaveBeenCalled();
  });
});
