import { describe, expect, it, vi } from 'vitest';
import { loadRealizedSavings } from '../realized-savings-load';

function stubSb(receiptCount: number) {
  const calls: { table: string; calls: [string, unknown[]][] }[] = [];
  const receipt = {
    inventory_item_id: 'item-1',
    quantity_delta: 1,
    created_at: '2026-07-01T12:00:00.000Z',
    inventory_items: { display_name: 'Gloves' },
  };
  const from = vi.fn((table: string) => {
    const record = { table, calls: [] as [string, unknown[]][] };
    calls.push(record);
    const result = {
      data:
        table === 'inventory_changes' ? Array.from({ length: receiptCount }, () => receipt) : [],
      error: null,
    };
    const chain: Record<string, unknown> = {
      then: (resolve: (value: typeof result) => unknown) => resolve(result),
    };
    for (const method of ['select', 'eq', 'gt', 'gte', 'order', 'limit', 'in'] as const) {
      chain[method] = vi.fn((...args: unknown[]) => {
        record.calls.push([method, args]);
        return chain;
      });
    }
    return chain;
  });
  return { sb: { from }, calls };
}

describe('loadRealizedSavings bounds', () => {
  it('reads cap plus one newest-first and marks an over-cap receipt stream partial', async () => {
    const { sb, calls } = stubSb(5001);

    const result = await loadRealizedSavings(
      sb as never,
      'org-1',
      new Date('2026-07-30T12:00:00.000Z'),
    );

    const receipts = calls.find((call) => call.table === 'inventory_changes');
    expect(receipts?.calls).toContainEqual(['order', ['created_at', { ascending: false }]]);
    expect(receipts?.calls).toContainEqual(['limit', [5001]]);
    expect(result.truncated).toBe(true);
  });
});
