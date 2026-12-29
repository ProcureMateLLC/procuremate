import { describe, it, expect, vi } from 'vitest';
import { PRICE_IN_USE_REFUSAL, removeVendorPrice } from '../manage';

type Sb = Parameters<typeof removeVendorPrice>[0];

/** A `vendor_prices` chain answering one result and recording its filters. */
function sbReturning(result: {
  data?: unknown;
  error?: { message: string; code?: string } | null;
}) {
  const ops: [string, unknown[]][] = [];
  const chain: Record<string, unknown> = {
    then: (resolve: (r: unknown) => unknown) =>
      Promise.resolve(resolve({ data: null, error: null, ...result })),
  };
  for (const fn of ['delete', 'eq', 'select'] as const) {
    chain[fn] = vi.fn((...args: unknown[]) => {
      ops.push([fn, args]);
      return chain;
    });
  }
  const from = vi.fn(() => chain);
  return { sb: { from } as unknown as Sb, from, ops };
}

const args = {
  organizationId: 'org-1',
  inventoryItemId: 'item-1',
  priceId: 'price-1',
};

describe('removeVendorPrice', () => {
  it('deletes the quote scoped by id, item, and org, and reports the removal', async () => {
    const { sb, from, ops } = sbReturning({ data: [{ id: 'price-1' }] });

    await expect(removeVendorPrice(sb, args)).resolves.toEqual({ removed: true });

    expect(from).toHaveBeenCalledWith('vendor_prices');
    expect(ops.filter(([fn]) => fn === 'eq').map(([, a]) => a)).toEqual([
      ['id', 'price-1'],
      ['inventory_item_id', 'item-1'],
      ['organization_id', 'org-1'],
    ]);
    // The returning clause is the whole point: without it PostgREST reports a
    // delete that matched nothing as a success.
    expect(ops.some(([fn]) => fn === 'select')).toBe(true);
  });

  it('reports removed: false when nothing matched, rather than a cheerful success', async () => {
    const { sb } = sbReturning({ data: [] });
    await expect(removeVendorPrice(sb, args)).resolves.toEqual({ removed: false });
  });

  it('treats a null representation as nothing removed', async () => {
    const { sb } = sbReturning({ data: null });
    await expect(removeVendorPrice(sb, args)).resolves.toEqual({ removed: false });
  });

  it('throws the database error instead of claiming a removal', async () => {
    const { sb } = sbReturning({ error: { message: 'permission denied for table vendor_prices' } });
    await expect(removeVendorPrice(sb, args)).rejects.toThrow(
      'permission denied for table vendor_prices',
    );
  });

  it('turns a foreign-key violation into the house conflict refusal, not a raw fault', async () => {
    // What Postgres raises when `recommendations.price_source_id` still points
    // at the quote. Left raw it reads as a transient fault to every caller —
    // a 500 and "temporary failure" — inviting a retry that can never succeed.
    const { sb } = sbReturning({
      error: {
        code: '23503',
        message:
          'update or delete on table "vendor_prices" violates foreign key constraint "recommendations_price_source_id_fkey" on table "recommendations"',
      },
    });

    const err = await removeVendorPrice(sb, args).catch((e: unknown) => e);

    expect((err as Error).message).toBe(PRICE_IN_USE_REFUSAL);
    // The prefix is the contract both callers classify on: 409 via
    // fromRpcError, the receipt sentence via refusalToToolError.
    expect(PRICE_IN_USE_REFUSAL.startsWith('conflict: ')).toBe(true);
    // And the constraint name stays server-side.
    expect(PRICE_IN_USE_REFUSAL).not.toContain('fkey');
  });

  it('leaves any other database code as its own message', async () => {
    const { sb } = sbReturning({
      error: { code: '42501', message: 'permission denied for table vendor_prices' },
    });
    await expect(removeVendorPrice(sb, args)).rejects.toThrow(
      'permission denied for table vendor_prices',
    );
  });
});
