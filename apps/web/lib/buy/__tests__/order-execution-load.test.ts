import { describe, expect, it } from 'vitest';
import { loadOrderExecutions } from '../order-execution-load';

function sbReturning(rows: unknown[]) {
  return {
    from: () => ({
      select: () => ({
        eq: () => ({
          in: () => Promise.resolve({ data: rows, error: null }),
        }),
      }),
    }),
  } as never;
}

const line = (recId: string, placedAt: string, over: Record<string, unknown> = {}) => ({
  recommendation_id: recId,
  tracking_number: null,
  carrier: null,
  estimated_delivery: null,
  retailer_orders: {
    organization_id: 'o1',
    provider_order_id: `ord_${placedAt}`,
    status: 'placed',
    retailer: 'amazon',
    error: null,
    placed_at: placedAt,
    ...over,
  },
});

describe('loadOrderExecutions', () => {
  it('returns an empty map for no rec ids', async () => {
    const map = await loadOrderExecutions(sbReturning([]), 'o1', []);
    expect(map.size).toBe(0);
  });

  it('maps a rec to its provider order id and status', async () => {
    const map = await loadOrderExecutions(sbReturning([line('r1', '2026-07-01T00:00:00Z')]), 'o1', [
      'r1',
    ]);
    expect(map.get('r1')).toMatchObject({
      providerOrderId: 'ord_2026-07-01T00:00:00Z',
      status: 'placed',
    });
  });

  // A retry produces two order lines for one rec; the live attempt is the latest.
  it('keeps the most recently placed order when a rec was retried', async () => {
    const map = await loadOrderExecutions(
      sbReturning([
        line('r1', '2026-07-01T00:00:00Z', { provider_order_id: 'ord_old', status: 'failed' }),
        line('r1', '2026-07-05T00:00:00Z', { provider_order_id: 'ord_new', status: 'placed' }),
      ]),
      'o1',
      ['r1'],
    );
    expect(map.get('r1')?.providerOrderId).toBe('ord_new');
    expect(map.get('r1')?.status).toBe('placed');
  });

  it('surfaces the error message on a failed order', async () => {
    const map = await loadOrderExecutions(
      sbReturning([
        line('r1', '2026-07-01T00:00:00Z', {
          status: 'failed',
          error: { message: 'Out of stock' },
        }),
      ]),
      'o1',
      ['r1'],
    );
    expect(map.get('r1')?.errorMessage).toBe('Out of stock');
  });
});
