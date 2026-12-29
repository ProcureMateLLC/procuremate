import { describe, it, expect, vi } from 'vitest';
import { matchesTestOr } from '@/tests/helpers/fake-supabase';
import {
  listLowStock,
  rebalanceCheck,
  listActiveRecsForChat,
  listPendingInvoices,
  listRecentActivity,
  savingsSummary,
  searchInventory,
  itemsInLocation,
  explainRec,
  biggestOpportunity,
  reviewInvoice,
  listVendors,
  itemPrices,
  shouldIBuy,
  savingsRealized,
  savingsTrend,
} from '../reads';
import { listActiveRecs } from '@/lib/recommendations/reads';
import type { ActiveRecRow } from '@/lib/recommendations/reads';
import { buildBuyBoard } from '@/lib/buy/board';
import { loadReorderBoard } from '@/lib/buy/reorder-board-load';
import { summarizeReorderBoard } from '@/lib/buy/reorder-board';
import { loadItemFindings } from '@/lib/pricing/findings';
import type * as FindingsModule from '@/lib/pricing/findings';
import { loadRealizedSavings } from '@/lib/reports/realized-savings-load';
vi.mock('@/lib/recommendations/reads', () => ({
  listActiveRecs: vi.fn(),
}));
vi.mock('@/lib/pricing/findings', async (orig) => ({
  ...(await orig<typeof FindingsModule>()),
  loadItemFindings: vi.fn(),
}));
vi.mock('@/lib/reports/realized-savings-load', () => ({ loadRealizedSavings: vi.fn() }));
const mockListActiveRecs = vi.mocked(listActiveRecs);
const mockLoadItemFindings = vi.mocked(loadItemFindings);
const mockLoadRealizedSavings = vi.mocked(loadRealizedSavings);

function mkRec(over: Partial<ActiveRecRow>): ActiveRecRow {
  return {
    id: 'r-0',
    inventory_item_id: 'i-0',
    canonical_item_id: null,
    status: 'active',
    urgency_level: 'low',
    current_vendor_id: null,
    suggested_vendor_id: 'v-0',
    current_unit_price: null,
    suggested_unit_price: 1,
    suggested_shipping: 0,
    suggested_taxes_fees: 0,
    suggested_landed_cost: 10,
    est_annual_savings: 0,
    days_until_stockout: null,
    kind: 'exact_match',
    why: '',
    verdict: 'WAIT',
    verdict_reason: null,
    price_context: null,
    substitute_tier: null,
    shipping_impact: null,
    consolidation_impact: null,
    last_verified_at: '2026-06-05',
    snoozed_until: null,
    recreated_from_id: null,
    source_url: null,
    inventory_items: {
      display_name: 'Item',
      category: null,
      quantity_on_hand: 0,
      reorder_point: null,
    },
    current_vendor: null,
    suggested_vendor: { name: 'V', tier: null, website: null },
    is_stale: false,
    ...over,
  };
}

const ORG_ID = 'org-1';

const room = (id: string, name: string, locationId = 'b-1', building = 'Main') => ({
  id,
  name,
  location_id: locationId,
  building: { name: building },
});

/**
 * Mock of the keyset query chain `loadProductRoomRecords` uses,
 * capturing each spy so a test can assert WHAT was queried. An arg-blind mock
 * would let a dropped `.eq('organization_id')` — a P0 tenancy leak — pass.
 */
function mockRecordsSb(rows: unknown[], error: { message: string } | null = null) {
  const builder: Record<string, unknown> = {};
  const order = vi.fn().mockReturnValue(builder);
  const limit = vi.fn().mockReturnValue(builder);
  const gt = vi.fn().mockReturnValue(builder);
  builder.order = order;
  builder.limit = limit;
  builder.gt = gt;
  builder.then = (onF: (value: unknown) => unknown) =>
    Promise.resolve({ data: error ? null : rows, error }).then(onF);

  const is = vi.fn().mockReturnValue(builder);
  const eq = vi.fn().mockReturnValue({ is });
  const select = vi.fn().mockReturnValue({ eq });
  const from = vi.fn().mockReturnValue({ select });
  return { sb: { from }, spies: { from, select, eq, is, order, limit, gt } };
}

describe('listLowStock', () => {
  // The IO shell only reads records and hands them to the engine — buildLowStock's
  // own suite covers the verdict logic. What matters here is the PM-432 rule at
  // the seam: an item with NO reorder point is unmeasured — it is never a low-
  // stock line (no invented threshold), but it IS disclosed via noTargetRows.

  it('excludes an item with no reorder point and reports it as a no-target row', async () => {
    const { sb } = mockRecordsSb([
      {
        id: 'i-3',
        display_name: 'Tape',
        canonical_item_id: 'c-tape',
        quantity_on_hand: 1,
        reorder_point: null,
        room_id: 'r-1',
        rooms: room('r-1', 'Storage'),
      },
    ]);

    const result = await listLowStock(sb as never, ORG_ID);

    expect(result.items).toEqual([]);
    expect(result.summary.buy).toBe(0);
    expect(result.stockRowsWithPar).toBe(0);
    expect(result.noTargetRows).toBe(1);
  });

  it('leaves a stocked item out and reports it as calm', async () => {
    const { sb } = mockRecordsSb([
      {
        id: 'i-2',
        display_name: 'Gauze',
        canonical_item_id: 'c-gauze',
        quantity_on_hand: 10,
        reorder_point: 5,
        room_id: 'r-1',
        rooms: room('r-1', 'Storage'),
      },
    ]);

    const result = await listLowStock(sb as never, ORG_ID);

    expect(result.items).toEqual([]);
    expect(result.summary.attention).toBe(0);
    expect(result.stockRowsWithPar).toBe(1);
  });

  it('scopes the read to the org, excludes removed rows, and merges by canonical id', async () => {
    const { sb, spies } = mockRecordsSb([]);

    await listLowStock(sb as never, ORG_ID);

    expect(spies.from).toHaveBeenCalledWith('inventory_items');
    expect(spies.eq).toHaveBeenCalledWith('organization_id', ORG_ID);
    expect(spies.is).toHaveBeenCalledWith('removed_at', null);
    // Without canonical_item_id the same product in two rooms stops merging —
    // the other half of the original incident.
    expect(spies.select.mock.calls[0]?.[0]).toMatch(/canonical_item_id/);
    expect(spies.select.mock.calls[0]?.[0]).toMatch(/rooms\(.*locations/);
  });

  it('propagates a read failure instead of reporting a calm, empty facility', async () => {
    const { sb } = mockRecordsSb([], { message: 'permission denied' });

    await expect(listLowStock(sb as never, ORG_ID)).rejects.toThrow(/permission denied/);
  });

  it('agrees with the dashboard summary computed from the SAME raw rows', async () => {
    // The real parity check: both paths run from identical DB rows through the
    // shaping layer where the bug actually lived, not from pre-shaped records.
    const rows = [
      {
        id: 'i-1',
        display_name: 'Gloves',
        canonical_item_id: 'c-gloves',
        quantity_on_hand: 0,
        reorder_point: 5,
        room_id: 'r-1',
        rooms: room('r-1', 'Break Room'),
      },
      {
        id: 'i-2',
        display_name: 'Gloves',
        canonical_item_id: 'c-gloves',
        quantity_on_hand: 40,
        reorder_point: 5,
        room_id: 'r-2',
        rooms: room('r-2', 'Storage'),
      },
      {
        id: 'i-3',
        display_name: 'Tape',
        canonical_item_id: 'c-tape',
        quantity_on_hand: 0,
        reorder_point: 12,
        room_id: 'r-3',
        rooms: room('r-3', 'Annex', 'b-2', 'South'),
      },
    ];

    const argus = await listLowStock(mockRecordsSb(rows).sb as never, ORG_ID);
    const board = await loadReorderBoard(mockRecordsSb(rows).sb as never, ORG_ID);

    expect(argus.summary).toEqual(summarizeReorderBoard(board, null));
    // Gloves is coverable internally; Tape must be bought — exactly what the
    // dashboard's "Critical" card would show.
    expect(argus.summary).toMatchObject({ buy: 1, move: 1, attention: 2 });
  });
});

describe('rebalanceCheck', () => {
  // Shares `parFields` with the board loader, so the PM-432 no-target rule
  // (par 0 = unmeasured: never short, never a donor) applies identically here.
  function mockRebalanceSb(rows: unknown[]) {
    const anchor = { canonical_item_id: 'c-gloves', display_name: 'Gloves' };
    return {
      rpc: vi.fn().mockResolvedValue({
        data: [{ id: 'i-1', display_name: 'Gloves', score: 1 }],
        error: null,
      }),
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            // The anchor lookup chains .eq().eq().maybeSingle(); the records
            // read chains .eq().is().eq() and resolves as a thenable.
            eq: vi
              .fn()
              .mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue({ data: anchor }) }),
            is: vi.fn().mockReturnValue({
              eq: vi.fn().mockResolvedValue({ data: rows, error: null }),
            }),
          }),
        }),
      }),
    };
  }

  const glove = (over: Record<string, unknown>) => ({
    id: 'x',
    display_name: 'Gloves',
    quantity_on_hand: 0,
    reorder_point: null,
    room_id: 'r-1',
    rooms: room('r-1', 'Storage'),
    ...over,
  });

  it('answers "ok" (unmeasured) for a no-par product, flagged parAssumed (PM-432)', async () => {
    // A par-less product is no longer measured against an invented threshold:
    // the decision is 'ok' with parAssumed: true so Argus says "no target set",
    // never "you're short 4".
    const sb = mockRebalanceSb([glove({ id: 'i-1', quantity_on_hand: 1 })]);

    const result = await rebalanceCheck(sb as never, ORG_ID, 'gloves');

    expect(result.matched).toBe(true);
    expect(result.decisions[0]?.action).toBe('ok');
    expect(result.decisions[0]?.parAssumed).toBe(true);
  });

  it('proposes a move when a sibling room with a real par can cover', async () => {
    const sb = mockRebalanceSb([
      glove({
        id: 'i-1',
        quantity_on_hand: 0,
        reorder_point: 5,
        room_id: 'r-1',
        rooms: room('r-1', 'Break Room'),
      }),
      glove({
        id: 'i-2',
        quantity_on_hand: 30,
        reorder_point: 5,
        room_id: 'r-2',
        rooms: room('r-2', 'Storage'),
      }),
    ]);

    const result = await rebalanceCheck(sb as never, ORG_ID, 'gloves');

    expect(result.decisions[0]?.action).toBe('move');
    expect(result.decisions[0]?.moves).toEqual([
      { from: 'Storage', to: 'Break Room', quantity: 5 },
    ]);
  });

  it('never drains a no-par room to cover a sibling with a real par (PM-432)', async () => {
    // Break Room has a real par and is empty; Storage holds 30 with NO target.
    // Unmeasured stock is not surplus — this is a buy, not a move.
    const sb = mockRebalanceSb([
      glove({
        id: 'i-1',
        quantity_on_hand: 0,
        reorder_point: 5,
        room_id: 'r-1',
        rooms: room('r-1', 'Break Room'),
      }),
      glove({ id: 'i-2', quantity_on_hand: 30, room_id: 'r-2', rooms: room('r-2', 'Storage') }),
    ]);

    const result = await rebalanceCheck(sb as never, ORG_ID, 'gloves');

    expect(result.decisions[0]?.action).toBe('buy');
    expect(result.decisions[0]?.buyQty).toBe(5);
    expect(result.decisions[0]?.parAssumed).toBe(false);
  });

  it('reports parAssumed false when a real reorder point is configured', async () => {
    const sb = mockRebalanceSb([glove({ id: 'i-1', quantity_on_hand: 2, reorder_point: 8 })]);

    const result = await rebalanceCheck(sb as never, ORG_ID, 'gloves');

    expect(result.decisions[0]?.parAssumed).toBe(false);
    expect(result.decisions[0]?.buyQty).toBe(6);
  });
});

describe('listActiveRecsForChat', () => {
  it('returns one row per product (deduped), savings-only, with groundable recId', async () => {
    mockListActiveRecs.mockResolvedValue([
      mkRec({ id: 'a', canonical_item_id: 'c1', est_annual_savings: 100 }),
      mkRec({
        id: 'b',
        canonical_item_id: 'c1',
        est_annual_savings: 100,
        suggested_landed_cost: 99,
      }),
      mkRec({ id: 'd', canonical_item_id: 'c2', est_annual_savings: 0 }),
    ]);
    const r = await listActiveRecsForChat({} as never, ORG_ID);
    expect(r.items).toHaveLength(1);
    expect(r.items[0]?.recId).toBeDefined();
  });

  it('carries the engine verdict + compact price context', async () => {
    mockListActiveRecs.mockResolvedValue([
      mkRec({
        id: 'a',
        canonical_item_id: 'c1',
        est_annual_savings: 100,
        verdict: 'BUY_NOW',
        price_context: {
          label: 'GOOD',
          current_landed: 8,
          baseline_landed: 10,
          delta_pct: -0.2,
          vendor_spread_pct: null,
          sample_size: 9,
          baseline_source: 'history',
        },
      }),
    ]);
    const r = await listActiveRecsForChat({} as never, ORG_ID);
    expect(r.items[0]?.verdict).toBe('BUY_NOW');
    expect(r.items[0]?.priceContext).toEqual({ label: 'GOOD', deltaPct: -0.2, sampleSize: 9 });
  });
});

describe('listPendingInvoices', () => {
  it('returns review_status = pending invoices', async () => {
    const mockSb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              order: vi.fn().mockResolvedValue({
                data: [
                  {
                    id: 'inv-1',
                    vendor_name: 'Acme',
                    total_amount: 123.45,
                    review_status: 'pending',
                  },
                ],
                error: null,
              }),
            }),
          }),
        }),
      }),
    };
    const result = await listPendingInvoices(mockSb as never, ORG_ID);
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.review_status).toBe('pending');
  });
});

describe('listRecentActivity', () => {
  it('returns last 20 audit_log entries scoped to org', async () => {
    const mockSb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue({
                data: [
                  {
                    id: 'a-1',
                    action: 'inventory.created',
                    actor_email: 'user@test',
                    occurred_at: '2026-05-23T00:00:00Z',
                  },
                ],
                error: null,
              }),
            }),
          }),
        }),
      }),
    };
    const result = await listRecentActivity(mockSb as never, ORG_ID);
    expect(result.items).toHaveLength(1);
  });
});

describe('savingsSummary', () => {
  it('sums only deduped savings recs (dups collapsed, no-savings excluded)', async () => {
    mockListActiveRecs.mockResolvedValue([
      mkRec({ id: 'a', canonical_item_id: 'c1', est_annual_savings: 100 }),
      mkRec({
        id: 'b',
        canonical_item_id: 'c1',
        est_annual_savings: 100,
        suggested_landed_cost: 99,
      }),
      mkRec({ id: 'c', canonical_item_id: 'c2', est_annual_savings: 50 }),
      mkRec({ id: 'd', canonical_item_id: 'c3', est_annual_savings: 0 }),
    ]);
    const r = await savingsSummary({} as never, ORG_ID);
    expect(r.totalAnnualSavings).toBe(150);
    expect(r.recCount).toBe(2);
  });
});

describe('searchInventory', () => {
  it('delegates to the fuzzy RPC and returns location-enriched hits', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'i-1',
          display_name: 'Hand sanitizer 8oz',
          category: 'hygiene',
          quantity_on_hand: 24,
          reorder_point: 10,
          unit: 'bottle',
          location: 'Front Closet',
          zone: null,
          score: 0.5,
        },
      ],
      error: null,
    });
    const result = await searchInventory({ rpc } as never, ORG_ID, 'hand sanitizer');
    expect(rpc).toHaveBeenCalledWith(
      'search_inventory_fuzzy',
      expect.objectContaining({ p_org: ORG_ID }),
    );
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.display_name).toMatch(/Hand sanitizer/);
    expect(result.items[0]?.location).toBe('Front Closet');
  });

  it('finds a stored item via a spacing/plural variant (substring is never a false miss)', async () => {
    // The RPC handles fuzziness; the wrapper just must pass the query through.
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'i-2',
          display_name: 'Bed Frames',
          category: 'other',
          quantity_on_hand: 24,
          reorder_point: 10,
          unit: null,
          location: 'Bedroom',
          zone: null,
          score: 0.4,
        },
      ],
      error: null,
    });
    const result = await searchInventory({ rpc } as never, ORG_ID, 'bedframes');
    expect(result.items[0]?.display_name).toBe('Bed Frames');
  });

  it('throws when the query is empty after trim', async () => {
    const rpc = vi.fn();
    await expect(searchInventory({ rpc } as never, ORG_ID, '   ')).rejects.toThrow(/query/i);
    expect(rpc).not.toHaveBeenCalled();
  });

  it('rolls the verdict up to the product so the fullest room cannot read as calm', async () => {
    // The RPC orders by quantity desc, so the FULL room is hit #1. Its own
    // verdict is 'ok' while the product is short elsewhere — judging from that
    // alone is how Argus would say "you have 30, you're fine" for a Critical row.
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'i-full',
          display_name: 'Gloves',
          category: null,
          quantity_on_hand: 30,
          reorder_point: 5,
          unit: null,
          location: 'Storage',
          zone: null,
          score: 0.9,
        },
      ],
      error: null,
    });
    const { sb } = mockRecordsSb([
      {
        id: 'i-full',
        display_name: 'Gloves',
        canonical_item_id: 'c-gloves',
        quantity_on_hand: 30,
        reorder_point: 5,
        room_id: 'r-2',
        rooms: room('r-2', 'Storage'),
      },
      {
        id: 'i-short',
        display_name: 'Gloves',
        canonical_item_id: 'c-gloves',
        quantity_on_hand: 0,
        reorder_point: 5,
        room_id: 'r-1',
        rooms: room('r-1', 'Break Room'),
      },
    ]);

    const result = await searchInventory({ rpc, from: sb.from } as never, ORG_ID, 'gloves');

    expect(result.items[0]?.verdict).toBe('ok'); // this room is fine…
    expect(result.items[0]?.productVerdict).toBe('move'); // …the product is not
    expect(result.verdictsUnavailable).toBe(false);
  });

  it('declares verdictsUnavailable when the engine read fails, rather than implying calm', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: [
        {
          id: 'i-1',
          display_name: 'Tape',
          category: null,
          quantity_on_hand: 2,
          reorder_point: null,
          unit: null,
          location: 'Storage',
          zone: null,
          score: 0.8,
        },
      ],
      error: null,
    });
    const from = vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          is: vi.fn().mockResolvedValue({ data: null, error: { message: 'boom' } }),
        }),
      }),
    });

    const result = await searchInventory({ rpc, from } as never, ORG_ID, 'tape');

    // The count still answers the question that was asked…
    expect(result.items).toHaveLength(1);
    expect(result.items[0]?.quantity_on_hand).toBe(2);
    // …but a null verdict must never be readable as "no problem".
    expect(result.items[0]?.verdict).toBeNull();
    expect(result.items[0]?.productVerdict).toBeNull();
    expect(result.verdictsUnavailable).toBe(true);
  });
});

describe('itemsInLocation (reads)', () => {
  it('returns the room payload from the RPC', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: { matched: true, locationName: 'Bedroom', items: [], available: [] },
      error: null,
    });
    const result = await itemsInLocation({ rpc } as never, ORG_ID, 'bedroom');
    expect(rpc).toHaveBeenCalledWith(
      'items_in_location',
      expect.objectContaining({ p_org: ORG_ID }),
    );
    expect(result.locationName).toBe('Bedroom');
  });
});

// Reorder planning uses the shared arrival-aware reader now; see reorder-plan.test.ts.

describe('explainRec', () => {
  it('returns the source link alongside the price breakdown', async () => {
    const mockSb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  id: 'r1',
                  inventory_item_id: 'i1',
                  status: 'active',
                  urgency_level: 'high',
                  current_unit_price: 0.12,
                  suggested_unit_price: 0.1,
                  suggested_shipping: 1,
                  suggested_taxes_fees: 0,
                  suggested_landed_cost: 9.98,
                  est_annual_savings: 40,
                  days_until_stockout: 5,
                  kind: 'exact_match',
                  why: 'cheaper',
                  inventory_items: { display_name: 'Gloves', category: 'medical' },
                  current_vendor: { name: 'Acme' },
                  suggested_vendor: { name: 'MedSupply' },
                  last_verified_at: '2026-06-05',
                  source_url: 'https://first-aid-product.com/gloves',
                },
                error: null,
              }),
            }),
          }),
        }),
      }),
    };
    const r = await explainRec(mockSb as never, ORG_ID, 'r1');
    expect(r.rec?.source_url).toBe('https://first-aid-product.com/gloves');
    expect(r.rec?.suggested_landed_cost).toBe(9.98);
  });

  it('returns { rec: null } when no rec matches the id', async () => {
    const mockSb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: null, error: null }),
            }),
          }),
        }),
      }),
    };
    const r = await explainRec(mockSb as never, ORG_ID, 'missing');
    expect(r.rec).toBeNull();
  });
});

describe('biggestOpportunity', () => {
  it('returns deduped savings recs sorted by savings, with source links', async () => {
    mockListActiveRecs.mockResolvedValue([
      mkRec({
        id: 'a',
        canonical_item_id: 'c1',
        est_annual_savings: 50,
        source_url: 'https://x/a',
      }),
      mkRec({
        id: 'b',
        canonical_item_id: 'c2',
        est_annual_savings: 200,
        source_url: 'https://x/b',
      }),
      mkRec({ id: 'z', canonical_item_id: 'c3', est_annual_savings: 0 }),
    ]);
    const r = await biggestOpportunity({} as never, ORG_ID, { limit: 3 });
    expect(r.items).toHaveLength(2);
    expect(r.items[0]?.recId).toBe('b');
    expect(r.items[0]?.sourceUrl).toBe('https://x/b');
  });
});

describe('reviewInvoice', () => {
  it('classifies parsed lines into matched vs unrecognized (substring match)', async () => {
    const sb = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'invoices') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: {
                      id: 'inv-1',
                      vendor_name: 'Acme',
                      total_amount: 123.45,
                      ocr_status: 'complete',
                      review_status: 'pending',
                      parsed_lines: [
                        { description: 'Bandages 4x4', quantity: 6, unit_price: 4, amount: 24 },
                        { description: 'Mystery Widget', quantity: 1, unit_price: 99, amount: 99 },
                      ],
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        // inventory_items chain: select → eq → is
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              is: vi.fn().mockResolvedValue({
                data: [{ id: 'inv-item-1', display_name: 'Bandages' }],
                error: null,
              }),
            }),
          }),
        };
      }),
    };
    const result = await reviewInvoice(sb as never, ORG_ID, 'inv-1');
    expect(result.matched).toHaveLength(1);
    expect(result.matched[0]?.inventoryItemId).toBe('inv-item-1');
    expect(result.unrecognized).toHaveLength(1);
    expect(result.unrecognized[0]?.description).toBe('Mystery Widget');
    expect(result.unrecognized[0]?.reason).toBe('no_match');
    expect(result.invoice.ocrStatus).toBe('complete');
  });

  it('returns ambiguous reason with candidates when a line matches multiple items', async () => {
    const sb = {
      from: vi.fn().mockImplementation((table: string) => {
        if (table === 'invoices') {
          return {
            select: vi.fn().mockReturnValue({
              eq: vi.fn().mockReturnValue({
                eq: vi.fn().mockReturnValue({
                  maybeSingle: vi.fn().mockResolvedValue({
                    data: {
                      id: 'inv-2',
                      vendor_name: 'Acme',
                      total_amount: 50,
                      ocr_status: 'complete',
                      review_status: 'pending',
                      parsed_lines: [
                        {
                          description: 'Hand sanitizer',
                          quantity: 4,
                          unit_price: 5,
                          amount: 20,
                        },
                      ],
                    },
                    error: null,
                  }),
                }),
              }),
            }),
          };
        }
        return {
          select: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              is: vi.fn().mockResolvedValue({
                data: [
                  { id: 'item-a', display_name: 'Hand sanitizer 8oz' },
                  { id: 'item-b', display_name: 'Hand sanitizer gallon' },
                ],
                error: null,
              }),
            }),
          }),
        };
      }),
    };
    const result = await reviewInvoice(sb as never, ORG_ID, 'inv-2');
    expect(result.matched).toHaveLength(0);
    expect(result.unrecognized).toHaveLength(1);
    expect(result.unrecognized[0]?.reason).toBe('ambiguous');
    expect(result.unrecognized[0]?.candidates).toHaveLength(2);
  });

  it('returns empty matched/unrecognized when parsed_lines is null (OCR not done)', async () => {
    const sb = {
      from: vi.fn().mockImplementation((_table: string) => ({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({
                data: {
                  id: 'inv-3',
                  vendor_name: null,
                  total_amount: null,
                  ocr_status: 'in_progress',
                  review_status: 'pending',
                  parsed_lines: null,
                },
                error: null,
              }),
            }),
          }),
        }),
      })),
    };
    const result = await reviewInvoice(sb as never, ORG_ID, 'inv-3');
    expect(result.matched).toEqual([]);
    expect(result.unrecognized).toEqual([]);
    expect(result.invoice.ocrStatus).toBe('in_progress');
  });
});

describe('listVendors', () => {
  it('returns vendors with id, name, tier, website, verify_before_ordering ordered by tier then name', async () => {
    const sb = {
      from: vi.fn((table: string) =>
        table === 'recommendations'
          ? {
              select: () => ({
                eq: () => ({
                  not: () => ({ not: () => Promise.resolve({ data: [], error: null }) }),
                }),
              }),
            }
          : {
              select: () => ({
                eq: () => ({
                  order: () => ({
                    order: () =>
                      Promise.resolve({
                        data: [
                          {
                            id: 'v-1',
                            name: 'Sysco',
                            tier: 1,
                            website: 'https://sysco.com',
                            verify_before_ordering: false,
                          },
                          {
                            id: 'v-2',
                            name: 'Amazon Business',
                            tier: 3,
                            website: null,
                            verify_before_ordering: true,
                          },
                        ],
                        error: null,
                      }),
                  }),
                }),
              }),
            },
      ),
    };
    const result = await listVendors(sb as never, ORG_ID);
    expect(result.vendors).toHaveLength(2);
    expect(result.vendors[0]).toMatchObject({ id: 'v-1', name: 'Sysco', tier: 1 });
    expect(result.vendors[0]?.scorecard.confidence).toBe('none');
    expect(result.vendors[1]).toMatchObject({
      id: 'v-2',
      name: 'Amazon Business',
      tier: 3,
      verifyBeforeOrdering: true,
    });
  });

  it('returns empty array when org has no vendors', async () => {
    const sb = {
      from: vi.fn((table: string) =>
        table === 'recommendations'
          ? {
              select: () => ({
                eq: () => ({
                  not: () => ({ not: () => Promise.resolve({ data: [], error: null }) }),
                }),
              }),
            }
          : {
              select: () => ({
                eq: () => ({
                  order: () => ({ order: () => Promise.resolve({ data: [], error: null }) }),
                }),
              }),
            },
      ),
    };
    const result = await listVendors(sb as never, ORG_ID);
    expect(result.vendors).toHaveLength(0);
  });
});

describe('itemPrices', () => {
  it('returns the item name + findings (currentBest, offers, history)', async () => {
    const findings = {
      currentBest: {
        vendor: 'MedSupply',
        perEach: 0.07,
        packPrice: 7,
        landed: 7,
        packSize: 100,
        sourceUrl: 'https://a.test/x',
        quotedAt: '2026-05-01',
      },
      offers: [
        {
          vendor: 'MedSupply',
          perEach: 0.07,
          packPrice: 7,
          landed: 7,
          packSize: 100,
          sourceUrl: 'https://a.test/x',
          quotedAt: '2026-05-01',
        },
      ],
      history: [
        { quotedAt: '2026-05-01', landed: 7, vendor: 'MedSupply', sourceUrl: 'https://a.test/x' },
      ],
    };
    mockLoadItemFindings.mockResolvedValue(findings);
    const mockSb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi
                .fn()
                .mockResolvedValue({ data: { display_name: 'Gloves' }, error: null }),
            }),
          }),
        }),
      }),
    };
    const r = await itemPrices(mockSb as never, ORG_ID, 'item-1');
    expect(r.itemName).toBe('Gloves');
    expect(r.currentBest?.vendor).toBe('MedSupply');
    expect(r.offers).toHaveLength(1);
    expect(r.history).toHaveLength(1);
    expect(mockLoadItemFindings).toHaveBeenCalledWith(mockSb, ORG_ID, 'item-1');
  });
});

describe('savingsRealized', () => {
  it('delegates to the real-price realized-savings loader', async () => {
    const payload = { total: 350, monthly: [], byItem: [] };
    mockLoadRealizedSavings.mockResolvedValue(payload);
    const r = await savingsRealized({} as never, ORG_ID);
    expect(r).toEqual(payload);
    expect(mockLoadRealizedSavings).toHaveBeenCalledWith({}, ORG_ID, expect.any(Date));
  });
});

describe('shouldIBuy', () => {
  it('returns a buy signal for a cheap, well-covered item', async () => {
    const now = Date.now();
    const iso = (d: number): string => new Date(now - d * 86_400_000).toISOString();
    const legacyHistory = vi.fn((column: string, value: null) => {
      expect(column).toBe('comparison_evidence');
      expect(value).toBeNull();
    });
    const sb = {
      from: vi.fn((table: string) => {
        if (table === 'inventory_items') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  maybeSingle: () =>
                    Promise.resolve({
                      data: { display_name: 'Gloves', quantity_on_hand: 200 },
                      error: null,
                    }),
                }),
              }),
            }),
          };
        }
        if (table === 'vendor_prices') {
          return {
            select: () => ({
              eq: () => ({
                eq: () => ({
                  is: (column: string, value: null) => {
                    legacyHistory(column, value);
                    return {
                      gte: () =>
                        Promise.resolve({
                          data: [
                            {
                              unit_price: 10,
                              pack_size: 1,
                              shipping: 0,
                              source: 'invoice',
                              quoted_at: iso(80),
                              is_current: false,
                            },
                            {
                              unit_price: 10,
                              pack_size: 1,
                              shipping: 0,
                              source: 'invoice',
                              quoted_at: iso(50),
                              is_current: false,
                            },
                            {
                              unit_price: 10,
                              pack_size: 1,
                              shipping: 0,
                              source: 'invoice',
                              quoted_at: iso(20),
                              is_current: false,
                            },
                            {
                              unit_price: 8,
                              pack_size: 1,
                              shipping: 0,
                              source: 'engine',
                              quoted_at: iso(1),
                              is_current: true,
                            },
                          ],
                          error: null,
                        }),
                    };
                  },
                }),
              }),
            }),
          };
        }
        if (!['inventory_changes', 'pos_consumption_evidence_v1'].includes(table))
          throw new Error(`Unexpected shouldIBuy fixture table: ${table}`);
        // inventory_changes — read through the shared consumption loader
        // (PM-539): the decreases in the window, and the undone-id set
        // ('id, undo_of_change_id'). The 40-unit row is a move to another room.
        const itemId = '00000000-0000-0000-0000-000000000000';
        const change = (id: string, delta: number, days: number, transferId: string | null) => ({
          id,
          inventory_item_id: itemId,
          quantity_delta: delta,
          source: 'manual',
          transfer_id: transferId,
          created_at: iso(days),
        });
        let columns = '';
        let sourceFilter = '';
        const chain: Record<string, unknown> = {
          or: (expression: string) => {
            sourceFilter = expression;
            return chain;
          },
          select: (c: string) => {
            columns = c;
            return chain;
          },
          then: (resolve: (v: unknown) => unknown) =>
            Promise.resolve({
              data:
                table === 'pos_consumption_evidence_v1' || columns === 'id, undo_of_change_id'
                  ? []
                  : [
                      change('ch-1', -5, 10, null),
                      change('ch-2', -5, 20, null),
                      change('ch-3', -5, 30, null),
                      change('ch-4', -40, 5, 't1'),
                    ]
                      .filter((row) => !sourceFilter || matchesTestOr(row, sourceFilter))
                      .map((row) => ({
                        ...row,
                        consumption_context: {
                          version: 'consumption-coverage-v1',
                          sourceKey: 'test',
                          evidenceId: 'coverage-test',
                          ownAnalytics: true,
                          verifiedFrom: iso(61),
                          verifiedThrough: new Date().toISOString(),
                          interruptions: [],
                        },
                      })),
              error: null,
            }).then(resolve),
        };
        for (const m of ['eq', 'lt', 'gte', 'in', 'not', 'order', 'limit', 'gt']) {
          chain[m] = () => chain;
        }
        return chain;
      }),
    } as unknown as Parameters<typeof shouldIBuy>[0];

    const r = await shouldIBuy(sb, ORG_ID, '00000000-0000-0000-0000-000000000000');
    expect(legacyHistory).toHaveBeenCalledExactlyOnceWith('comparison_evidence', null);
    expect(r.itemName).toBe('Gloves');
    expect(r.priceContext?.label).toBe('GOOD'); // 8 vs ~10 baseline
    expect(r.signal).toBe('buy_now');
    // 15 units over the 60-day window; the transfer is not usage.
    expect(r.unitsPerDay).toBeCloseTo(15 / 60, 8);
  });
});

describe('savingsTrend', () => {
  it('shapes the snapshot series oldest-first with latest/earliest/change', async () => {
    const mockSb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue({
                data: [
                  { captured_on: '2026-06-08', total_available_savings: 900, rec_count: 3 },
                  { captured_on: '2026-06-01', total_available_savings: 1200, rec_count: 4 },
                ], // DB returns desc (newest-first)
                error: null,
              }),
            }),
          }),
        }),
      }),
    };
    const r = await savingsTrend(mockSb as never, ORG_ID);
    expect(r.points.map((p) => p.capturedOn)).toEqual(['2026-06-01', '2026-06-08']); // reversed to oldest-first
    expect(r.earliest?.totalAvailableSavings).toBe(1200);
    expect(r.latest?.totalAvailableSavings).toBe(900);
    expect(r.changeFromEarliest).toBe(-300);
  });

  it('returns empty/null when there is no history', async () => {
    const mockSb = {
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({
            order: vi.fn().mockReturnValue({
              limit: vi.fn().mockResolvedValue({ data: [], error: null }),
            }),
          }),
        }),
      }),
    };
    const r = await savingsTrend(mockSb as never, ORG_ID);
    expect(r).toEqual({ points: [], latest: null, earliest: null, changeFromEarliest: null });
  });
});

describe('savings consistency: Argus savings-summary == buy board totalSavings', () => {
  it('agrees on the deduped savings total for the same recs', async () => {
    const recs = [
      mkRec({
        id: 'a',
        inventory_item_id: 'i1',
        canonical_item_id: 'c1',
        est_annual_savings: 100,
        suggested_landed_cost: 12,
      }),
      mkRec({
        id: 'b',
        inventory_item_id: 'i2',
        canonical_item_id: 'c1',
        est_annual_savings: 100,
        suggested_landed_cost: 9,
      }),
      mkRec({
        id: 'c',
        inventory_item_id: 'i3',
        canonical_item_id: 'c2',
        est_annual_savings: 50,
        suggested_landed_cost: 5,
      }),
    ];

    // Argus side:
    mockListActiveRecs.mockResolvedValue(recs);
    const mate = await savingsSummary({} as never, ORG_ID);

    // Board side: build inputs from the same recs.
    const items: {
      id: string;
      canonicalItemId: string | null;
      displayName: string;
      category: string | null;
    }[] = [
      { id: 'i1', canonicalItemId: 'c1', displayName: 'A', category: null },
      { id: 'i2', canonicalItemId: 'c1', displayName: 'A', category: null },
      { id: 'i3', canonicalItemId: 'c2', displayName: 'C', category: null },
    ];
    const recsByItemId = new Map(
      recs.map((r) => [
        r.inventory_item_id,
        {
          id: r.id,
          inventory_item_id: r.inventory_item_id,
          urgency_level: r.urgency_level,
          suggested_landed_cost: r.suggested_landed_cost,
          est_annual_savings: r.est_annual_savings,
        },
      ]),
    );
    const cards = buildBuyBoard({ items, recsByItemId, pricesByItemId: new Map(), mode: 'smart' });
    const boardTotal = cards
      .filter((c) => c.state === 'savings')
      .reduce((s, c) => s + (c.estAnnualSavings ?? 0), 0);

    expect(mate.totalAnnualSavings).toBe(boardTotal);
  });
});
