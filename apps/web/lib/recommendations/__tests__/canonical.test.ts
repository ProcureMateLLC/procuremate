import { describe, it, expect } from 'vitest';
import { canonicalActiveRecs, pickBestRec } from '../canonical';
import type { ActiveRecRow } from '../reads';

// Minimal ActiveRecRow factory — only the fields the dedup logic reads matter;
// the rest are filled with inert defaults so the cast is safe.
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

describe('canonicalActiveRecs', () => {
  it('collapses recs sharing a canonical to the single best per mode', () => {
    const recs = [
      mkRec({ id: 'a', canonical_item_id: 'c1', suggested_landed_cost: 12, urgency_level: 'low' }),
      mkRec({ id: 'b', canonical_item_id: 'c1', suggested_landed_cost: 9, urgency_level: 'low' }),
    ];
    const out = canonicalActiveRecs(recs, 'cheapest');
    expect(out).toHaveLength(1);
    expect(out[0]?.id).toBe('b'); // lowest landed cost
  });

  it('groups null-canonical recs by inventory_item_id (distinct items never merge)', () => {
    const recs = [
      mkRec({ id: 'a', canonical_item_id: null, inventory_item_id: 'i1' }),
      mkRec({ id: 'b', canonical_item_id: null, inventory_item_id: 'i2' }),
    ];
    const out = canonicalActiveRecs(recs, 'smart');
    expect(out).toHaveLength(2);
  });

  it('smart mode prefers higher urgency over lower landed cost', () => {
    const recs = [
      mkRec({
        id: 'cheap',
        canonical_item_id: 'c1',
        suggested_landed_cost: 5,
        urgency_level: 'low',
      }),
      mkRec({
        id: 'urgent',
        canonical_item_id: 'c1',
        suggested_landed_cost: 20,
        urgency_level: 'critical',
      }),
    ];
    const out = canonicalActiveRecs(recs, 'smart');
    expect(out[0]?.id).toBe('urgent');
  });

  it('returns empty for empty input', () => {
    expect(canonicalActiveRecs([], 'smart')).toEqual([]);
  });
});

describe('pickBestRec', () => {
  it('cheapest picks lowest landed cost regardless of urgency', () => {
    const best = pickBestRec(
      [
        { urgency_level: 'critical', suggested_landed_cost: 20 },
        { urgency_level: 'low', suggested_landed_cost: 8 },
      ],
      'cheapest',
    );
    expect(best.suggested_landed_cost).toBe(8);
  });
});
