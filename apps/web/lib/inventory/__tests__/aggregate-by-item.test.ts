import { describe, it, expect } from 'vitest';
import { aggregateByItem, countItemSeverity, type Aggregatable } from '../aggregate-by-item';

function row(over: Partial<Aggregatable> & { id: string }): Aggregatable {
  return {
    canonicalItemId: null,
    quantity: 0,
    locationId: null,
    locationName: null,
    ...over,
  };
}

describe('aggregateByItem', () => {
  it('keeps a single-room item as one group with the real row id', () => {
    const agg = aggregateByItem([
      row({
        id: 'a',
        canonicalItemId: 'coke',
        quantity: 5,
        locationId: 'r1',
        locationName: 'Pantry',
      }),
    ])[0]!;
    expect(agg.primaryId).toBe('a');
    expect(agg.totalQuantity).toBe(5);
    expect(agg.rooms).toEqual([
      { locationId: 'r1', locationName: 'Pantry', quantity: 5, itemIds: ['a'] },
    ]);
    expect(agg.roomCount).toBe(1);
  });

  it('collapses the same canonical across rooms into one group, summing quantity', () => {
    const out = aggregateByItem([
      row({
        id: 'a',
        canonicalItemId: 'coke',
        quantity: 5,
        locationId: 'r1',
        locationName: 'Pantry',
      }),
      row({
        id: 'b',
        canonicalItemId: 'coke',
        quantity: 3,
        locationId: 'r2',
        locationName: 'Fridge',
      }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]!.totalQuantity).toBe(8);
    expect(out[0]!.roomCount).toBe(2);
    expect(out[0]!.rooms.map((r) => r.locationName)).toEqual(['Pantry', 'Fridge']);
    expect(out[0]!.memberIds).toEqual(['a', 'b']);
  });

  it('merges same-room duplicate rows into one room slice (pre-Layer-3 dupes)', () => {
    const out = aggregateByItem([
      row({
        id: 'a',
        canonicalItemId: 'coke',
        quantity: 5,
        locationId: 'r1',
        locationName: 'Pantry',
      }),
      row({
        id: 'b',
        canonicalItemId: 'coke',
        quantity: 2,
        locationId: 'r1',
        locationName: 'Pantry',
      }),
    ]);
    expect(out[0]!.totalQuantity).toBe(7);
    expect(out[0]!.roomCount).toBe(1);
    expect(out[0]!.rooms).toEqual([
      { locationId: 'r1', locationName: 'Pantry', quantity: 7, itemIds: ['a', 'b'] },
    ]);
  });

  it('never merges null-canonical ("help me") items — each stays its own group', () => {
    const out = aggregateByItem([
      row({ id: 'a', canonicalItemId: null, quantity: 1, locationId: 'r1' }),
      row({ id: 'b', canonicalItemId: null, quantity: 1, locationId: 'r1' }),
    ]);
    expect(out).toHaveLength(2);
    expect(out.map((g) => g.primaryId)).toEqual(['a', 'b']);
  });

  it('preserves first-seen order of groups and uses the first member as representative', () => {
    const out = aggregateByItem([
      row({ id: 'z', canonicalItemId: 'water', quantity: 1, locationId: 'r1' }),
      row({ id: 'a', canonicalItemId: 'coke', quantity: 1, locationId: 'r1' }),
      row({ id: 'z2', canonicalItemId: 'water', quantity: 1, locationId: 'r2' }),
    ]);
    expect(out.map((g) => g.primaryId)).toEqual(['z', 'a']);
    expect(out[0]!.totalQuantity).toBe(2);
  });
});

describe('countItemSeverity', () => {
  it('counts an item by its TOTAL across rooms, not per room', () => {
    // gloves: 0/10 in r1 (room-critical) but 30/10 in r2 → 30 total ≥ 20 par → OK.
    // This is the dashboard↔inventory fix: a room low while the facility has
    // plenty is a move, never a "critical" item.
    const sev = countItemSeverity([
      { canonicalItemId: 'gloves', quantity: 0, reorderPoint: 10 },
      { canonicalItemId: 'gloves', quantity: 35, reorderPoint: 10 },
    ]);
    expect(sev).toEqual({ tracked: 1, critical: 0, low: 0 });
  });

  it('is critical when the summed quantity is at/below half the summed par', () => {
    const sev = countItemSeverity([
      { canonicalItemId: 'masks', quantity: 2, reorderPoint: 10 },
      { canonicalItemId: 'masks', quantity: 3, reorderPoint: 8 },
    ]);
    expect(sev).toEqual({ tracked: 1, critical: 1, low: 0 });
  });

  it('is low (getting_low) below par but above half the target on the totals', () => {
    const sev = countItemSeverity([{ canonicalItemId: 'wipes', quantity: 12, reorderPoint: 18 }]);
    expect(sev).toEqual({ tracked: 1, critical: 0, low: 1 });
  });

  it('treats uncanonicalized ("help me") rows as tracked-only, never below par', () => {
    const sev = countItemSeverity([
      { canonicalItemId: null, quantity: 0, reorderPoint: null },
      { canonicalItemId: null, quantity: 0, reorderPoint: 5 },
    ]);
    expect(sev).toEqual({ tracked: 2, critical: 0, low: 0 });
  });

  it('never counts a group with no par anywhere as critical or low (PM-432)', () => {
    // No par anywhere → no_target: unmeasured, even at quantity 0. It still
    // counts as tracked so the item doesn't vanish from the headline total.
    const sev = countItemSeverity([
      { canonicalItemId: 'tape', quantity: 0, reorderPoint: null },
      { canonicalItemId: 'tape', quantity: 0, reorderPoint: null },
    ]);
    expect(sev).toEqual({ tracked: 1, critical: 0, low: 0 });
  });
});
