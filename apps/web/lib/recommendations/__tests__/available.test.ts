import { describe, it, expect, vi } from 'vitest';
import { availableSavings } from '../available';
import { listActiveRecs } from '@/lib/recommendations/reads';
import type { ActiveRecRow } from '@/lib/recommendations/reads';

// Match the import specifier availableSavings uses (the alias) so the mock unifies.
vi.mock('@/lib/recommendations/reads', () => ({ listActiveRecs: vi.fn() }));
const mockListActiveRecs = vi.mocked(listActiveRecs);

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

describe('availableSavings', () => {
  it('sums deduped savings-only recs and counts them', async () => {
    mockListActiveRecs.mockResolvedValue([
      mkRec({ id: 'a', canonical_item_id: 'c1', est_annual_savings: 100 }),
      mkRec({
        id: 'b',
        canonical_item_id: 'c1',
        est_annual_savings: 100,
        suggested_landed_cost: 99,
      }), // dup of c1
      mkRec({ id: 'c', canonical_item_id: 'c2', est_annual_savings: 50 }),
      mkRec({ id: 'd', canonical_item_id: 'c3', est_annual_savings: 0 }), // no savings → excluded
    ]);
    const r = await availableSavings({} as never, 'org-1');
    expect(r.totalAnnualSavings).toBe(150);
    expect(r.recCount).toBe(2);
  });

  it('returns zeros when there are no savings recs', async () => {
    mockListActiveRecs.mockResolvedValue([]);
    const r = await availableSavings({} as never, 'org-1');
    expect(r).toEqual({ totalAnnualSavings: 0, recCount: 0 });
  });
});
