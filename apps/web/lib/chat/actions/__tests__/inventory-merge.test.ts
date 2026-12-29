import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import { findDuplicateItemsRead, mergeDuplicateItems } from '../inventory-merge';
import type { ActionContext } from '../index';

/** A field as the tool-schema converter sees it: only a bare ZodString reaches the model typed. */
function field(schema: z.ZodType, key: string): unknown {
  return (schema as unknown as z.ZodObject).shape[key];
}

vi.mock('@/lib/inventory/duplicate-candidates-load', () => ({
  findDuplicateCandidates: vi.fn(),
}));
vi.mock('@/lib/audit/log', () => ({ audit: vi.fn().mockResolvedValue(undefined) }));

import { findDuplicateCandidates } from '@/lib/inventory/duplicate-candidates-load';
import { audit } from '@/lib/audit/log';

const CANON_LOSER = '33333333-3333-4333-8333-333333333333';
const CANON_SURVIVOR = '44444444-4444-4444-8444-444444444444';
// Two rooms hold the losing product, one holds the survivor.
const LOSER_KITCHEN = '11111111-1111-4111-8111-111111111111';
const LOSER_PANTRY = '1b1b1b1b-1b1b-4b1b-8b1b-1b1b1b1b1b1b';
const SURVIVOR_KITCHEN = '22222222-2222-4222-8222-222222222222';
const HELP_ME = '99999999-9999-4999-8999-999999999999';
const ABSENT = '55555555-5555-4555-8555-555555555555';

interface ItemRow {
  id: string;
  organization_id: string;
  canonical_item_id: string | null;
  display_name: string;
  quantity_on_hand: number;
  removed_at: string | null;
}

const ITEMS: ItemRow[] = [
  {
    id: LOSER_KITCHEN,
    organization_id: 'org-1',
    canonical_item_id: CANON_LOSER,
    display_name: 'SunnyD',
    quantity_on_hand: 4,
    removed_at: null,
  },
  {
    id: LOSER_PANTRY,
    organization_id: 'org-1',
    canonical_item_id: CANON_LOSER,
    display_name: 'SunnyD',
    quantity_on_hand: 6,
    removed_at: null,
  },
  {
    id: SURVIVOR_KITCHEN,
    organization_id: 'org-1',
    canonical_item_id: CANON_SURVIVOR,
    display_name: 'Sunny D',
    quantity_on_hand: 12,
    removed_at: null,
  },
  {
    id: HELP_ME,
    organization_id: 'org-1',
    canonical_item_id: null,
    display_name: 'Unidentified carton',
    quantity_on_hand: 2,
    removed_at: null,
  },
];

const session = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as ActionContext['session'];

/**
 * A small in-memory `inventory_items` that honours the filters the command and
 * the card builder actually apply, so both real queries run against real rows
 * rather than a canned answer.
 */
function makeCtx(rows: ItemRow[] = ITEMS) {
  const rpc = vi.fn();
  const from = vi.fn(() => {
    let current = rows.slice();
    const chain: Record<string, unknown> = {
      select: () => chain,
      eq: (col: keyof ItemRow, val: unknown) => {
        current = current.filter((r) => r[col] === val);
        return chain;
      },
      in: (col: keyof ItemRow, vals: unknown[]) => {
        current = current.filter((r) => vals.includes(r[col]));
        return chain;
      },
      is: (col: keyof ItemRow, val: unknown) => {
        current = current.filter((r) => r[col] === val);
        return chain;
      },
      then: (resolve: (r: { data: ItemRow[]; error: null }) => unknown) =>
        resolve({ data: current, error: null }),
    };
    return chain;
  });
  return {
    ctx: { sb: { from, rpc }, session, origin: 'http://test' } as unknown as ActionContext,
    rpc,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('findDuplicateItemsRead', () => {
  it('asks the duplicate check in its merge mode and counts what came back', async () => {
    const candidates = [
      { itemId: SURVIVOR_KITCHEN, displayName: 'Sunny D', roomName: 'Kitchen', score: 0.83 },
      { itemId: LOSER_PANTRY, displayName: 'SunnyD', roomName: 'Pantry', score: 0.5 },
    ];
    vi.mocked(findDuplicateCandidates).mockResolvedValue(candidates);
    const { ctx } = makeCtx();

    await expect(findDuplicateItemsRead.run(ctx, { name: 'sunny d' })).resolves.toEqual({
      data: { candidates },
      resultCount: 2,
    });
    // keepExactMatches is what makes this the merge picker's read rather than the
    // add-flow's "did you mean?": a same-named row under another product is the
    // prime merge target, and a row with no canonical is dropped as unmergeable.
    expect(findDuplicateCandidates).toHaveBeenCalledWith(ctx.sb, 'org-1', 'sunny d', {
      keepExactMatches: true,
    });
  });

  it('reports no results rather than failing when nothing looks alike', async () => {
    vi.mocked(findDuplicateCandidates).mockResolvedValue([]);
    const { ctx } = makeCtx();
    await expect(findDuplicateItemsRead.run(ctx, { name: 'nothing like it' })).resolves.toEqual({
      data: { candidates: [] },
      resultCount: 0,
    });
  });

  it('is a plain read: no gate of its own, and a typed name for the model', () => {
    expect(findDuplicateItemsRead.tool.adminOnly).toBeUndefined();
    expect(field(findDuplicateItemsRead.tool.inputSchema, 'name')).toBeInstanceOf(z.ZodString);
  });
});

describe('mergeDuplicateItems tool', () => {
  it('is gated by the capability its RPC checks, not by role', () => {
    // merge_inventory_skus raises `forbidden: capability` unless the caller has
    // inventory.merge_skus (owner/manager) — the tool must declare that and
    // nothing else, or it refuses people the merge dialog admits.
    expect(mergeDuplicateItems.tool.capability).toBe('inventory.merge_skus');
    expect(mergeDuplicateItems.tool.adminOnly).toBeUndefined();
    expect(mergeDuplicateItems.kind).toBe('inventory.merge');
  });

  it('takes both ids as bare uuid strings the model can see', () => {
    const schema = mergeDuplicateItems.tool.inputSchema;
    expect(field(schema, 'loserItemId')).toBeInstanceOf(z.ZodString);
    expect(field(schema, 'survivorItemId')).toBeInstanceOf(z.ZodString);
  });
});

describe('mergeDuplicateItems.build', () => {
  it('names the two PRODUCTS, counts the rooms on each side, and warns it is workspace-wide', async () => {
    const { ctx, rpc } = makeCtx();
    const result = await mergeDuplicateItems.build(ctx, {
      loserItemId: LOSER_KITCHEN,
      survivorItemId: SURVIVOR_KITCHEN,
    });
    expect(result).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'inventory.merge',
        display: {
          title: 'Merge SunnyD into Sunny D',
          rows: [
            { label: 'Merging away', value: 'SunnyD (in 2 rooms)' },
            { label: 'Keeping', value: 'Sunny D (in 1 room)' },
            { label: 'On hand after', value: '22' },
          ],
          consequence:
            'Merges the products everywhere in the workspace, not just one room — SunnyD is replaced by Sunny D in every room that holds it (2 rooms), and its counts, history, prices, recommendations and barcodes move across. There is no undo.',
        },
        // The picked rows, not the products: confirm re-derives the canonicals,
        // so a merge that happened in between cannot be applied to a stale one.
        payload: { loserItemId: LOSER_KITCHEN, survivorItemId: SURVIVOR_KITCHEN },
      },
    });
    // Nothing on this card is editable — a quantity here would be a fiction.
    expect(result).not.toHaveProperty('proposal.numbers');
    // Staging must not merge anything.
    expect(rpc).not.toHaveBeenCalled();
  });

  it.each([
    {
      what: 'an id that is not this org’s (or is already removed)',
      ids: { loserItemId: LOSER_KITCHEN, survivorItemId: ABSENT },
      category: 'not found',
      detail: 'Item not found.',
    },
    {
      what: 'the same row twice',
      ids: { loserItemId: LOSER_KITCHEN, survivorItemId: LOSER_KITCHEN },
      category: 'invalid input',
      detail: 'Pick two different items.',
    },
    {
      what: 'a row that still needs identifying',
      ids: { loserItemId: HELP_ME, survivorItemId: SURVIVOR_KITCHEN },
      category: 'invalid input',
      detail: 'Items that still need identifying cannot be merged.',
    },
    {
      what: 'two rows of one product',
      ids: { loserItemId: LOSER_KITCHEN, survivorItemId: LOSER_PANTRY },
      category: 'invalid input',
      detail: 'These are already the same product.',
    },
  ])(
    'refuses $what in the model’s own turn, before any card',
    async ({ ids, category, detail }) => {
      const { ctx, rpc } = makeCtx();
      await expect(mergeDuplicateItems.build(ctx, ids)).rejects.toMatchObject({
        name: 'ToolError',
        category,
        detail,
      });
      expect(rpc).not.toHaveBeenCalled();
    },
  );

  it('reads the room counts from the workspace, not from the picked rows', async () => {
    // The survivor picked here is the only row of its product; the loser's
    // product is in two rooms. A card that counted the pick would say 1 and 1.
    const { ctx } = makeCtx();
    const result = await mergeDuplicateItems.build(ctx, {
      loserItemId: LOSER_PANTRY,
      survivorItemId: SURVIVOR_KITCHEN,
    });
    const rows =
      result.kind === 'write' && result.proposal.tool === 'action'
        ? result.proposal.display.rows
        : [];
    expect(rows[0]?.value).toBe('SunnyD (in 2 rooms)');
  });

  it('leaves another org’s rows out of the counts', async () => {
    const { ctx } = makeCtx([
      ...ITEMS,
      {
        id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
        organization_id: 'org-2',
        canonical_item_id: CANON_LOSER,
        display_name: 'SunnyD',
        quantity_on_hand: 500,
        removed_at: null,
      },
    ]);
    const result = await mergeDuplicateItems.build(ctx, {
      loserItemId: LOSER_KITCHEN,
      survivorItemId: SURVIVOR_KITCHEN,
    });
    const rows =
      result.kind === 'write' && result.proposal.tool === 'action'
        ? result.proposal.display.rows
        : [];
    expect(rows[0]?.value).toBe('SunnyD (in 2 rooms)');
    expect(rows[2]?.value).toBe('22');
  });
});

describe('mergeDuplicateItems.confirm', () => {
  const payload = { loserItemId: LOSER_KITCHEN, survivorItemId: SURVIVOR_KITCHEN };

  it('merges through the engine and reports the engine’s own counts, not the card’s', async () => {
    const { ctx, rpc } = makeCtx();
    // Deliberately unlike what build computed (2 rooms, 22 on hand): the receipt
    // must say what the merge actually did.
    rpc.mockResolvedValue({
      data: { rows_combined: 1, rows_repointed: 0, survivor_total_quantity: 99 },
      error: null,
    });

    await expect(mergeDuplicateItems.confirm(ctx, payload)).resolves.toBe(
      '✓ Merged SunnyD into Sunny D across 1 room — Sunny D is now 99 on hand.',
    );
    expect(rpc).toHaveBeenCalledWith('merge_inventory_skus', {
      p_loser_canonical_id: CANON_LOSER,
      p_survivor_canonical_id: CANON_SURVIVOR,
    });
    expect(audit).toHaveBeenCalledWith(session, 'bulk_inventory_action', {
      target_type: 'inventory_items',
      target_id: SURVIVOR_KITCHEN,
      metadata: {
        action: 'merge_skus',
        loser_item_id: LOSER_KITCHEN,
        survivor_item_id: SURVIVOR_KITCHEN,
        loser_canonical_id: CANON_LOSER,
        survivor_canonical_id: CANON_SURVIVOR,
        rows_combined: 1,
        rows_repointed: 0,
        survivor_total_quantity: 99,
      },
    });
  });

  it('pluralises the rooms it merged', async () => {
    const { ctx, rpc } = makeCtx();
    rpc.mockResolvedValue({
      data: { rows_combined: 1, rows_repointed: 1, survivor_total_quantity: 22 },
      error: null,
    });
    await expect(mergeDuplicateItems.confirm(ctx, payload)).resolves.toBe(
      '✓ Merged SunnyD into Sunny D across 2 rooms — Sunny D is now 22 on hand.',
    );
  });

  it('turns the RPC’s bare capability refusal into a sentence', async () => {
    const { ctx, rpc } = makeCtx();
    // merge_inventory_skus raises exactly `forbidden: capability` — a bare noun,
    // which would otherwise reach the user as a receipt reading "capability".
    rpc.mockResolvedValue({ data: null, error: { message: 'forbidden: capability' } });
    await expect(mergeDuplicateItems.confirm(ctx, payload)).rejects.toMatchObject({
      name: 'ToolError',
      category: 'permission denied',
      detail: 'only owners and managers can merge products',
    });
    expect(audit).not.toHaveBeenCalled();
  });

  it('relays the RPC’s own invalid refusal with its sentence', async () => {
    const { ctx, rpc } = makeCtx();
    rpc.mockResolvedValue({ data: null, error: { message: 'invalid: nothing to merge' } });
    await expect(mergeDuplicateItems.confirm(ctx, payload)).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'nothing to merge',
    });
  });

  it('re-checks the pair before writing, so a card staged against a vanished row dies first', async () => {
    // The loser row was removed (or merged away) between the card and the click.
    const { ctx, rpc } = makeCtx(ITEMS.filter((r) => r.id !== LOSER_KITCHEN));
    await expect(mergeDuplicateItems.confirm(ctx, payload)).rejects.toMatchObject({
      name: 'ToolError',
      category: 'not found',
      detail: 'Item not found.',
    });
    expect(rpc).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('re-validates a tampered payload against the action’s own schema', () => {
    expect(mergeDuplicateItems.payloadSchema.safeParse({ loserItemId: 'x' }).success).toBe(false);
    expect(mergeDuplicateItems.payloadSchema.safeParse(payload).success).toBe(true);
  });
});
