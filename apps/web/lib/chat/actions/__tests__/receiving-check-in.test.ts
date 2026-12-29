import { describe, it, expect, vi, beforeEach } from 'vitest';
import { receivingCheckIn, listDeliveries } from '../receiving-check-in';
import type { ActionContext } from '../index';

vi.mock('@/lib/receiving/deliveries-load', () => ({ loadReceivingData: vi.fn() }));
vi.mock('@/lib/receiving/stock-delivery-load', () => ({ stockDelivery: vi.fn() }));
vi.mock('@/lib/inventory/fuzzy-search', () => ({ searchInventoryFuzzy: vi.fn() }));

import { loadReceivingData } from '@/lib/receiving/deliveries-load';
import { stockDelivery } from '@/lib/receiving/stock-delivery-load';
import { searchInventoryFuzzy } from '@/lib/inventory/fuzzy-search';

const ITEM = '11111111-1111-4111-8111-111111111111';
const REC = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

const session = {
  userId: 'u-1',
  email: 'owner@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'manager',
} as ActionContext['session'];

function receiving(deliveries: unknown[]) {
  vi.mocked(loadReceivingData).mockResolvedValue({
    deliveries,
    receivingStock: [],
    rooms: [],
    receivingRoom: null,
  } as unknown as Awaited<ReturnType<typeof loadReceivingData>>);
}

/** An `inventory_items` name lookup answering `row`, recording the filters applied. */
function ctxWithItem(row: { display_name: string } | null) {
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

const ctx = {
  sb: { from: vi.fn(), rpc: vi.fn() },
  session,
  origin: 'http://test',
} as unknown as ActionContext;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(searchInventoryFuzzy).mockResolvedValue({ items: [] });
});

describe('listDeliveries', () => {
  it('returns the awaiting-receipt deliveries trimmed to what the model needs', async () => {
    receiving([
      {
        recId: REC,
        inventoryItemId: ITEM,
        name: 'Nitrile Gloves',
        expectedQty: 12,
        category: 'PPE',
      },
    ]);
    await expect(listDeliveries(ctx.sb, 'org-1')).resolves.toEqual({
      deliveries: [{ recId: REC, inventoryItemId: ITEM, name: 'Nitrile Gloves', expectedQty: 12 }],
    });
    expect(loadReceivingData).toHaveBeenCalledWith(ctx.sb, 'org-1');
  });
});

describe('receivingCheckIn.build', () => {
  it('grounds against an awaiting-receipt delivery first, case-insensitively, and shows what was expected', async () => {
    receiving([{ recId: REC, inventoryItemId: ITEM, name: 'Nitrile Gloves', expectedQty: 12 }]);
    const r = await receivingCheckIn.build(ctx, { item: 'nitrile', quantity: 10 });
    expect(r).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'receiving.check-in',
        display: {
          title: 'Check in Nitrile Gloves',
          // No quantity row: the quantity is the card's editable number.
          rows: [
            { label: 'Item', value: 'Nitrile Gloves' },
            { label: 'Expected', value: '12' },
          ],
          consequence: 'Lands in the Receiving room to be placed.',
        },
        payload: { inventoryItemId: ITEM, recommendationId: REC, quantity: 10 },
        numbers: [{ key: 'quantity', label: 'Quantity received', value: 10, min: 1 }],
      },
    });
    expect(searchInventoryFuzzy).not.toHaveBeenCalled();
  });

  // A whitespace-only name would become an empty needle that "contains"-matches
  // the first pending delivery, so the schema trims before it measures.
  it('rejects a whitespace-only item name at the schema, and trims a padded one', () => {
    const schema = receivingCheckIn.tool.inputSchema;
    expect(schema.safeParse({ item: '   ', quantity: 1 }).success).toBe(false);
    expect(schema.safeParse({ item: '  gloves ', quantity: 1 })).toMatchObject({
      success: true,
      data: { item: 'gloves', quantity: 1 },
    });
  });

  it('omits the Expected row when the delivery has no expected quantity', async () => {
    receiving([{ recId: REC, inventoryItemId: ITEM, name: 'Gauze', expectedQty: null }]);
    const r = await receivingCheckIn.build(ctx, { item: 'Gauze', quantity: 3 });
    expect(r.kind === 'write' && r.proposal.tool === 'action' && r.proposal.display.rows).toEqual([
      { label: 'Item', value: 'Gauze' },
    ]);
  });

  it('falls back to fuzzy inventory search when nothing is pending, with no recommendation on the payload', async () => {
    receiving([]);
    vi.mocked(searchInventoryFuzzy).mockResolvedValueOnce({
      items: [
        {
          id: ITEM,
          display_name: 'Bed Frames',
          category: null,
          quantity_on_hand: 4,
          reorder_point: null,
          unit: null,
          location: null,
          zone: null,
        },
      ],
    });
    const r = await receivingCheckIn.build(ctx, { item: 'bedframe', quantity: 2 });
    expect(searchInventoryFuzzy).toHaveBeenCalledWith(ctx.sb, 'org-1', 'bedframe', { limit: 1 });
    expect(r.kind === 'write' && r.proposal.tool === 'action' && r.proposal).toMatchObject({
      display: { title: 'Check in Bed Frames' },
      payload: { inventoryItemId: ITEM, quantity: 2 },
    });
    expect(
      r.kind === 'write' && r.proposal.tool === 'action' && r.proposal.payload,
    ).not.toHaveProperty('recommendationId');
  });

  it('tells the model what to do when neither a delivery nor an item matches', async () => {
    receiving([]);
    await expect(
      receivingCheckIn.build(ctx, { item: 'unicorn', quantity: 1 }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail:
        'No item or pending delivery named "unicorn" — ask the user which item, or add it first.',
    });
  });
});

describe('receivingCheckIn.confirm', () => {
  it('stocks the line exactly as POST /api/receiving/check-in does and names the item on the receipt', async () => {
    const { ctx, sb, filters } = ctxWithItem({ display_name: 'Nitrile Gloves' });
    vi.mocked(stockDelivery).mockResolvedValueOnce({
      unmatched: [],
      linesApplied: 1,
      receivedMatched: 1,
      pricedLines: [],
    });
    await expect(
      receivingCheckIn.confirm(ctx, { inventoryItemId: ITEM, recommendationId: REC, quantity: 7 }),
    ).resolves.toBe('✓ Checked in 7 × Nitrile Gloves into Receiving.');
    expect(stockDelivery).toHaveBeenCalledWith(sb, {
      organizationId: 'org-1',
      vertical: 'nursing_home',
      lines: [
        {
          mode: 'existing',
          inventory_item_id: ITEM,
          recommendation_id: REC,
          quantity: 7,
          unit_price: null,
        },
      ],
      proof: { kind: 'user_confirmed', ref_id: null },
      invoiceId: null,
      stageAllInReceiving: true,
    });
    // The name read is scoped to the caller's org, not just the id.
    expect(sb.from).toHaveBeenCalledWith('inventory_items');
    expect(filters).toContainEqual(['eq', ['organization_id', 'org-1']]);
    expect(filters).toContainEqual(['eq', ['id', ITEM]]);
  });

  it('leaves recommendation_id off the line when the item was not a pending delivery', async () => {
    const { ctx } = ctxWithItem({ display_name: 'Gauze' });
    vi.mocked(stockDelivery).mockResolvedValueOnce({
      unmatched: [],
      linesApplied: 1,
      receivedMatched: 0,
      pricedLines: [],
    });
    await receivingCheckIn.confirm(ctx, { inventoryItemId: ITEM, quantity: 3 });
    const line = vi.mocked(stockDelivery).mock.calls[0]?.[1].lines[0];
    expect(line).toEqual({
      mode: 'existing',
      inventory_item_id: ITEM,
      quantity: 3,
      unit_price: null,
    });
  });

  it('refuses before writing when the item is not in this org', async () => {
    const { ctx } = ctxWithItem(null);
    await expect(
      receivingCheckIn.confirm(ctx, { inventoryItemId: ITEM, quantity: 3 }),
    ).rejects.toMatchObject({ category: 'not found' });
    expect(stockDelivery).not.toHaveBeenCalled();
  });

  // The button path maps stockDelivery's `conflict:` to a 409 with the sentence;
  // the chat receipt relays only a ToolError's detail, so it is re-thrown as one
  // rather than reading "temporary failure" and inviting a second check-in.
  it('relays a stale-delivery conflict from the engine as its sentence', async () => {
    const { ctx } = ctxWithItem({ display_name: 'Nitrile Gloves' });
    vi.mocked(stockDelivery).mockRejectedValueOnce(
      new Error('conflict: selected delivery is no longer awaiting receipt'),
    );
    await expect(
      receivingCheckIn.confirm(ctx, { inventoryItemId: ITEM, recommendationId: REC, quantity: 7 }),
    ).rejects.toMatchObject({
      name: 'ToolError',
      category: 'invalid input',
      detail: 'selected delivery is no longer awaiting receipt',
    });
  });

  it('leaves a raw engine failure untouched, to collapse to a category', async () => {
    const { ctx } = ctxWithItem({ display_name: 'Nitrile Gloves' });
    const raw = new Error('connection reset');
    vi.mocked(stockDelivery).mockRejectedValueOnce(raw);
    await expect(
      receivingCheckIn.confirm(ctx, { inventoryItemId: ITEM, quantity: 7 }),
    ).rejects.toBe(raw);
  });
});
