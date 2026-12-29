import { describe, it, expect, vi } from 'vitest';
import { listActiveRecs, listPastOrders, getLastScannedAt, getOptimizationMode } from '../reads';

describe('listActiveRecs', () => {
  it('returns rows with joined item + vendor names and is_stale boolean', async () => {
    const mockResult = {
      data: [
        {
          id: 'r1',
          inventory_item_id: 'i1',
          status: 'active',
          urgency_level: 'high',
          current_vendor_id: 'v1',
          suggested_vendor_id: 'v2',
          inventory_items: { display_name: 'Gloves', category: 'consumable' },
          current_vendor: { name: 'Acme' },
          suggested_vendor: { name: 'CheaperCo' },
          is_stale: false,
        },
      ],
      error: null,
    };
    // `order` is called twice (urgency, then landed_cost) — first returns
    // a chainable thenable, second resolves.
    const orderFn = vi
      .fn()
      .mockReturnValueOnce({
        order: vi.fn().mockResolvedValue(mockResult),
      })
      .mockResolvedValueOnce(mockResult);
    const sb = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        in: vi.fn().mockReturnThis(),
        or: vi.fn().mockReturnThis(),
        order: orderFn,
      })),
    };
    const rows = await listActiveRecs(sb as never, 'o1');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).toBe('r1');
  });
});

describe('listPastOrders', () => {
  it('returns up to 50 order rows newest-first plus the total count', async () => {
    const sb = {
      from: vi.fn(() => ({
        select: vi
          .fn()
          .mockImplementation((_cols: string, opts?: { count?: string; head?: boolean }) => {
            if (opts?.head) {
              return {
                eq: vi.fn().mockReturnThis(),
                in: vi.fn().mockResolvedValue({ count: 5, error: null }),
              };
            }
            return {
              eq: vi.fn().mockReturnThis(),
              in: vi.fn().mockReturnThis(),
              order: vi.fn().mockReturnThis(),
              limit: vi.fn().mockResolvedValue({
                data: [
                  {
                    id: 'r1',
                    status: 'accepted',
                    accepted_at: '2026-05-24T00:00:00Z',
                    updated_at: '2026-05-24T00:00:00Z',
                    source_url: null,
                    suggested_unit_price: 17.99,
                    inventory_items: { display_name: 'Gloves', category: 'consumable' },
                    suggested_vendor: { name: 'Costco', website: 'https://costcobusiness.com' },
                  },
                ],
                error: null,
              }),
            };
          }),
      })),
    };
    const result = await listPastOrders(sb as never, 'o1');
    expect(result.count).toBe(5);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.suggested_vendor?.website).toBe('https://costcobusiness.com');
  });
});

describe('getOptimizationMode', () => {
  it('returns the stored mode when present', async () => {
    const sb = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({
          data: { value: 'cheapest' },
          error: null,
        }),
      })),
    };
    const mode = await getOptimizationMode(sb as never, 'o1');
    expect(mode).toBe('cheapest');
  });

  it('returns "smart" default when no row exists', async () => {
    const sb = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
      })),
    };
    const mode = await getOptimizationMode(sb as never, 'o1');
    expect(mode).toBe('smart');
  });
});

describe('listPastOrders', () => {
  it('returns order recs with vendor website and source_url', async () => {
    const mockRow = {
      id: 'r1',
      inventory_item_id: 'i1',
      status: 'accepted',
      accepted_at: '2026-05-24T00:00:00Z',
      updated_at: '2026-05-24T00:00:00Z',
      source_url: 'https://costco.com/product/123',
      suggested_unit_price: 17.99,
      inventory_items: { display_name: 'Gloves', category: 'consumable' },
      suggested_vendor: { name: 'Costco Business', website: 'https://costcobusiness.com' },
    };
    const sb = {
      from: vi.fn(() => ({
        select: vi
          .fn()
          .mockImplementation((_cols: string, opts?: { count?: string; head?: boolean }) => {
            if (opts?.head) {
              return {
                eq: vi.fn().mockReturnThis(),
                in: vi.fn().mockResolvedValue({ count: 1, error: null }),
              };
            }
            return {
              eq: vi.fn().mockReturnThis(),
              in: vi.fn().mockReturnThis(),
              order: vi.fn().mockReturnThis(),
              limit: vi.fn().mockResolvedValue({ data: [mockRow], error: null }),
            };
          }),
      })),
    };
    const { items, count } = await listPastOrders(sb as never, 'o1');
    expect(count).toBe(1);
    expect(items[0]?.source_url).toBe('https://costco.com/product/123');
    expect(items[0]?.suggested_vendor?.website).toBe('https://costcobusiness.com');
  });
});

// The Orders tab is fed by listPastOrders. Two regressions live here:
// filtering to `accepted` alone hid an order the moment it was marked
// purchased, and the select starved the UI of the lifecycle columns.
describe('listPastOrders lifecycle coverage', () => {
  interface Recorded {
    selects: string[];
    statuses: string[][];
    orders: [string, unknown][];
  }

  function mockSb(rows: unknown[]): { sb: unknown; recorded: Recorded } {
    const recorded: Recorded = { selects: [], statuses: [], orders: [] };
    const sb = {
      from: vi.fn(() => ({
        select: vi
          .fn()
          .mockImplementation((cols: string, opts?: { count?: string; head?: boolean }) => {
            recorded.selects.push(cols);
            if (opts?.head) {
              return {
                eq: vi.fn().mockReturnThis(),
                in: vi.fn().mockImplementation((_col: string, vals: string[]) => {
                  recorded.statuses.push(vals);
                  return Promise.resolve({ count: rows.length, error: null });
                }),
              };
            }
            const chain: Record<string, unknown> = {};
            chain.eq = vi.fn(() => chain);
            chain.in = vi.fn((_col: string, vals: string[]) => {
              recorded.statuses.push(vals);
              return chain;
            });
            chain.order = vi.fn((col: string, o: unknown) => {
              recorded.orders.push([col, o]);
              return chain;
            });
            chain.limit = vi.fn().mockResolvedValue({ data: rows, error: null });
            return chain;
          }),
      })),
    };
    return { sb, recorded };
  }

  it('keeps every committed lifecycle status, not just accepted', async () => {
    const { sb, recorded } = mockSb([]);
    await listPastOrders(sb as never, 'o1');
    expect(recorded.statuses).toHaveLength(2); // count query + rows query
    for (const vals of recorded.statuses) {
      expect(vals).toEqual(['accepted', 'purchased', 'awaiting_receipt', 'received', 'reconciled']);
    }
  });

  it('selects the lifecycle columns the Orders tab renders', async () => {
    const { sb, recorded } = mockSb([]);
    await listPastOrders(sb as never, 'o1');
    const rowSelect = recorded.selects.find((s) => s.includes('inventory_items')) ?? '';
    expect(rowSelect).toMatch(/\bstatus\b/);
    expect(rowSelect).toMatch(/\bexpected_qty\b/);
    expect(rowSelect).toMatch(/\breceived_qty\b/);
  });

  it('sorts newest first and still returns rows with no accepted_at', async () => {
    const rows = [
      {
        id: 'r-purchased',
        inventory_item_id: 'i1',
        status: 'purchased',
        accepted_at: null,
        updated_at: '2026-06-02T00:00:00Z',
        source_url: null,
        current_unit_price: null,
        suggested_unit_price: 4.5,
        est_annual_savings: null,
        expected_qty: 12,
        received_qty: null,
        inventory_items: { display_name: 'Wipes', category: 'consumable' },
        suggested_vendor: { name: 'Costco', website: null },
      },
    ];
    const { sb, recorded } = mockSb(rows);
    const { items, count } = await listPastOrders(sb as never, 'o1');
    expect(count).toBe(1);
    expect(items[0]?.id).toBe('r-purchased');
    expect(items[0]?.status).toBe('purchased');
    expect(items[0]?.expected_qty).toBe(12);
    // accepted_at desc with nulls last, then updated_at as the tiebreak, so an
    // order that was never explicitly accepted still shows up.
    expect(recorded.orders[0]).toEqual(['accepted_at', { ascending: false, nullsFirst: false }]);
    expect(recorded.orders[1]?.[0]).toBe('updated_at');
  });
});

describe('getLastScannedAt', () => {
  it('returns the ISO timestamp when present', async () => {
    const ts = '2026-05-27T10:00:00.000Z';
    const sb = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: { value: ts }, error: null }),
      })),
    };
    const result = await getLastScannedAt(sb as never, 'o1');
    expect(result).toBe(ts);
  });

  it('returns null when no row exists', async () => {
    const sb = {
      from: vi.fn(() => ({
        select: vi.fn().mockReturnThis(),
        eq: vi.fn().mockReturnThis(),
        maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
      })),
    };
    const result = await getLastScannedAt(sb as never, 'o1');
    expect(result).toBeNull();
  });
});
