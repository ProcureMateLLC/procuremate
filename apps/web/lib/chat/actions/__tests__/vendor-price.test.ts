import { describe, it, expect, vi, beforeEach } from 'vitest';
import { z } from 'zod';
import { removeVendorPriceAction } from '../vendor-price';
import { ToolError, writeFailureMessage } from '@/lib/chat/sanitize';
import type { ActionContext } from '../index';
// Type-only import of the module the mock spreads: the repo forbids inline
// `import()` type annotations.
import type * as PricingManage from '@/lib/pricing/manage';

// importOriginal, so PRICE_IN_USE_REFUSAL is the string the seam really throws
// rather than a copy this test could keep passing after it changed.
vi.mock('@/lib/pricing/manage', async (importOriginal) => ({
  ...(await importOriginal<typeof PricingManage>()),
  removeVendorPrice: vi.fn(),
}));
import { PRICE_IN_USE_REFUSAL, removeVendorPrice } from '@/lib/pricing/manage';

/** A field as the tool-schema converter sees it: only a bare ZodString reaches the model typed. */
function field(schema: z.ZodType, key: string): unknown {
  return (schema as unknown as z.ZodObject).shape[key];
}

/** The staged card, narrowed — `build` returns the write variant of ToolResult. */
function card(r: Awaited<ReturnType<typeof removeVendorPriceAction.build>>) {
  if (r.kind !== 'write' || r.proposal.tool !== 'action') throw new Error('not an action card');
  return r.proposal;
}

const ITEM = '11111111-1111-4111-8111-111111111111';
const ULINE_PRICE = '22222222-2222-4222-8222-222222222222';
const AMAZON_PRICE = '33333333-3333-4333-8333-333333333333';

const session = {
  userId: 'u-1',
  email: 'staff@acme.test',
  organizationId: 'org-1',
  organizationName: 'Acme',
  vertical: 'nursing_home',
  role: 'staff',
} as ActionContext['session'];

interface Res {
  data?: unknown;
  error?: { message: string } | null;
}
type Table = 'inventory_items' | 'vendor_prices';

/** Chainable Supabase stand-in answering a queue per table and recording its calls. */
function makeCtx(queues: Partial<Record<Table, Res[]>>) {
  const ops: { table: string; fn: string; args: unknown[] }[] = [];
  const from = vi.fn((table: string) => {
    const chain: Record<string, unknown> = {
      then: (resolve: (r: unknown) => unknown) => {
        const next = queues[table as Table]?.shift() ?? {};
        return Promise.resolve(resolve({ data: null, error: null, ...next }));
      },
    };
    for (const fn of [
      'select',
      'eq',
      'order',
      'maybeSingle',
      'delete',
      'insert',
      'update',
    ] as const)
      chain[fn] = vi.fn((...args: unknown[]) => {
        ops.push({ table, fn, args });
        return chain;
      });
    return chain;
  });
  const ctx = {
    sb: { from, rpc: vi.fn() },
    session,
    origin: 'http://test',
  } as unknown as ActionContext;
  return { ctx, from, ops };
}

const uline = {
  id: ULINE_PRICE,
  unit_price: 0.25,
  pack_size: 50,
  shipping: 2.5,
  vendors: { name: 'Uline' },
};
const amazon = {
  id: AMAZON_PRICE,
  unit_price: 3.99,
  pack_size: 1,
  shipping: 0,
  vendors: { name: 'Amazon Business' },
};
const item = { display_name: 'Nitrile Gloves' };

/** The common shape: one item, whatever quotes are given. */
function ctxWith(quotes: unknown[], rows: Res[] = [{ data: item }]) {
  return makeCtx({ inventory_items: rows, vendor_prices: [{ data: quotes }] });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(removeVendorPrice).mockResolvedValue({ removed: true });
});

describe('remove-vendor-price tool shape', () => {
  it('is ungated, like the route and the RLS policy behind it', () => {
    expect(removeVendorPriceAction.tool.adminOnly).toBeUndefined();
    expect(removeVendorPriceAction.tool.capability).toBeUndefined();
  });

  it('keeps both inputs bare so the schema converter shows the model their types', () => {
    const schema = removeVendorPriceAction.tool.inputSchema;
    expect(field(schema, 'itemId')).toBeInstanceOf(z.ZodString);
    expect(field(schema, 'vendor')).toBeInstanceOf(z.ZodOptional);
  });
});

describe('removeVendorPriceAction.build', () => {
  it('stages the named vendor’s quote with the landed price the item page shows', async () => {
    const { ctx, ops } = ctxWith([uline, amazon]);

    const result = await removeVendorPriceAction.build(ctx, { itemId: ITEM, vendor: 'Uline' });

    expect(result).toEqual({
      kind: 'write',
      proposal: {
        tool: 'action',
        kind: 'price.remove',
        display: {
          title: 'Remove Uline price for Nitrile Gloves',
          rows: [
            { label: 'Item', value: 'Nitrile Gloves' },
            { label: 'Vendor', value: 'Uline' },
            {
              label: 'Price',
              // unit_price is ONE unit; the 50-pack is what you actually buy.
              value: '$15.00 delivered for a 50-pack ($0.25/ea + $2.50 shipping)',
            },
          ],
          consequence:
            'Nothing is promoted in its place — the item loses this vendor’s current price, the Buy comparison drops an option, and the quote leaves the price history.',
        },
        payload: { itemId: ITEM, priceId: ULINE_PRICE },
      },
    });
    // A card is not a write.
    expect(ops.some((o) => o.fn === 'delete' || o.fn === 'insert' || o.fn === 'update')).toBe(
      false,
    );
    expect(removeVendorPrice).not.toHaveBeenCalled();
  });

  it('reads only this org’s current quotes for the item', async () => {
    const { ctx, ops } = ctxWith([uline]);

    await removeVendorPriceAction.build(ctx, { itemId: ITEM });

    const filters = ops
      .filter((o) => o.table === 'vendor_prices' && o.fn === 'eq')
      .map((o) => o.args);
    expect(filters).toEqual([
      ['inventory_item_id', ITEM],
      ['organization_id', 'org-1'],
      ['is_current', true],
    ]);
  });

  it('prints a singly-sold quote per unit, with no invented pack', async () => {
    const { ctx } = ctxWith([amazon]);
    const result = await removeVendorPriceAction.build(ctx, { itemId: ITEM });
    expect(card(result).display.rows[2]).toEqual({ label: 'Price', value: '$3.99/ea' });
  });

  it('adds shipping to a singly-sold quote without inventing a pack', async () => {
    const { ctx } = ctxWith([{ ...amazon, shipping: 2.5 }]);
    const result = await removeVendorPriceAction.build(ctx, { itemId: ITEM });
    expect(card(result).display.rows[2]).toEqual({
      label: 'Price',
      value: '$6.49 delivered ($3.99/ea + $2.50 shipping)',
    });
  });

  it('takes the only quote when no vendor is named', async () => {
    const { ctx } = ctxWith([uline]);
    const result = await removeVendorPriceAction.build(ctx, { itemId: ITEM });
    expect(card(result).payload).toEqual({ itemId: ITEM, priceId: ULINE_PRICE });
  });

  it('asks which vendor rather than guessing between quotes', async () => {
    const { ctx } = ctxWith([uline, amazon]);
    await expect(removeVendorPriceAction.build(ctx, { itemId: ITEM })).rejects.toMatchObject({
      category: 'invalid input',
      detail: 'Which vendor? Uline, Amazon Business',
    });
  });

  it('matches the vendor name case- and substring-insensitively', async () => {
    const { ctx } = ctxWith([uline, amazon]);
    const result = await removeVendorPriceAction.build(ctx, { itemId: ITEM, vendor: 'amazon' });
    expect(card(result).payload).toEqual({ itemId: ITEM, priceId: AMAZON_PRICE });
  });

  it('refuses a vendor we have no price from, naming the ones we have', async () => {
    const { ctx } = ctxWith([uline, amazon]);
    await expect(
      removeVendorPriceAction.build(ctx, { itemId: ITEM, vendor: 'Staples' }),
    ).rejects.toMatchObject({
      category: 'not found',
      detail: 'No Staples price for Nitrile Gloves — we have Uline, Amazon Business.',
    });
  });

  it('refuses when the item has no current prices at all', async () => {
    const { ctx } = ctxWith([]);
    await expect(removeVendorPriceAction.build(ctx, { itemId: ITEM })).rejects.toMatchObject({
      category: 'not found',
      detail: 'We have no current prices for Nitrile Gloves.',
    });
  });

  it('refuses an item id that is not this org’s', async () => {
    const { ctx } = ctxWith([uline], [{ data: null }]);
    await expect(removeVendorPriceAction.build(ctx, { itemId: ITEM })).rejects.toMatchObject({
      category: 'not found',
      detail: 'No such item — search-inventory shows the ids.',
    });
  });
});

describe('removeVendorPriceAction.confirm', () => {
  const payload = { itemId: ITEM, priceId: ULINE_PRICE };

  it('deletes through the same seam the route calls and names what went', async () => {
    const { ctx } = makeCtx({
      inventory_items: [{ data: item }],
      vendor_prices: [{ data: uline }],
    });

    await expect(removeVendorPriceAction.confirm(ctx, payload)).resolves.toBe(
      '✓ Removed the Uline price for Nitrile Gloves — $15.00 delivered for a 50-pack ($0.25/ea + $2.50 shipping).',
    );
    expect(removeVendorPrice).toHaveBeenCalledWith(ctx.sb, {
      organizationId: 'org-1',
      inventoryItemId: ITEM,
      priceId: ULINE_PRICE,
    });
  });

  it('re-reads the quote by id without the is_current filter', async () => {
    const { ctx, ops } = makeCtx({
      inventory_items: [{ data: item }],
      vendor_prices: [{ data: uline }],
    });

    await removeVendorPriceAction.confirm(ctx, payload);

    const filters = ops
      .filter((o) => o.table === 'vendor_prices' && o.fn === 'eq')
      .map((o) => o.args);
    expect(filters).toEqual([
      ['id', ULINE_PRICE],
      ['inventory_item_id', ITEM],
      ['organization_id', 'org-1'],
    ]);
  });

  it('refuses instead of deleting when the quote is already gone', async () => {
    const { ctx } = makeCtx({
      inventory_items: [{ data: item }],
      vendor_prices: [{ data: null }],
    });

    await expect(removeVendorPriceAction.confirm(ctx, payload)).rejects.toMatchObject({
      category: 'not found',
      detail: 'That price is no longer on Nitrile Gloves — ask for its prices again.',
    });
    expect(removeVendorPrice).not.toHaveBeenCalled();
  });

  it('refuses rather than receipt a delete that matched nothing', async () => {
    vi.mocked(removeVendorPrice).mockResolvedValue({ removed: false });
    const { ctx } = makeCtx({
      inventory_items: [{ data: item }],
      vendor_prices: [{ data: uline }],
    });

    const err = await removeVendorPriceAction.confirm(ctx, payload).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).category).toBe('not found');
  });

  it('says why a quote a recommendation points at cannot go, not “temporary failure”', async () => {
    vi.mocked(removeVendorPrice).mockRejectedValue(new Error(PRICE_IN_USE_REFUSAL));
    const { ctx } = makeCtx({
      inventory_items: [{ data: item }],
      vendor_prices: [{ data: uline }],
    });

    const err = await removeVendorPriceAction.confirm(ctx, payload).catch((e: unknown) => e);

    // A raw Error would sanitize to "temporary failure" — an invitation to
    // retry a delete the foreign key refuses every time.
    expect(err).toBeInstanceOf(ToolError);
    expect(err).toMatchObject({
      category: 'invalid input',
      detail:
        'that price is attached to a savings recommendation — dismiss or accept that recommendation first',
    });
    expect(writeFailureMessage(err)).toBe(
      'That price is attached to a savings recommendation — dismiss or accept that recommendation first',
    );
  });

  it('relays a prefixed database refusal as its own sentence', async () => {
    vi.mocked(removeVendorPrice).mockRejectedValue(
      new Error('forbidden: this workspace is read-only'),
    );
    const { ctx } = makeCtx({
      inventory_items: [{ data: item }],
      vendor_prices: [{ data: uline }],
    });

    await expect(removeVendorPriceAction.confirm(ctx, payload)).rejects.toMatchObject({
      category: 'permission denied',
      detail: 'this workspace is read-only',
    });
  });
});
