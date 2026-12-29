import { describe, expect, it } from 'vitest';
import { HELD_REVIEW_REASONS, heldReleasePairs, itemsTiedToReading } from '../held-readings';

const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const C = '33333333-3333-4333-8333-333333333333';

describe('itemsTiedToReading', () => {
  it('reads the matched choice, the suggestion and every delta item, once each', () => {
    expect(
      itemsTiedToReading({
        summary: {
          catalog_selection: { status: 'matched', inventory_item_id: A.toUpperCase() },
          catalog_suggestion: { suggested_inventory_item_id: B, reason: 'survived' },
        },
        pending_deltas: [{ suggested_inventory_item_id: B }],
        deltas: [{ inventory_item_id: C }],
      }),
    ).toEqual([A, B, C]);
  });

  it('ignores an unmatched choice, malformed ids and non-lists', () => {
    expect(
      itemsTiedToReading({
        summary: {
          catalog_selection: { status: 'not_on_list', inventory_item_id: A },
          catalog_suggestion: { suggested_inventory_item_id: 'not-an-id' },
        },
        pending_deltas: { inventory_item_id: B },
        deltas: [null, 'x', { inventory_item_id: 7 }],
      }),
    ).toEqual([]);
    expect(itemsTiedToReading({ summary: null })).toEqual([]);
  });
});

describe('heldReleasePairs', () => {
  it('releases each workspace item once, oldest reading first', () => {
    const matched = (id: string) => ({
      catalog_selection: { status: 'matched', inventory_item_id: id },
    });
    expect(
      heldReleasePairs([
        { organization_id: 'o1', summary: matched(B) },
        { organization_id: 'o1', summary: matched(A) },
        { organization_id: 'o1', summary: matched(B) },
        { organization_id: 'o2', summary: matched(B) },
      ]),
    ).toEqual([
      { organizationId: 'o1', itemId: B },
      { organizationId: 'o1', itemId: A },
      { organizationId: 'o2', itemId: B },
    ]);
  });
});

describe('HELD_REVIEW_REASONS', () => {
  it('names only the order hold, the one reason the database releases', () => {
    expect([...HELD_REVIEW_REASONS]).toEqual(['earlier_movement_unresolved']);
  });
});
