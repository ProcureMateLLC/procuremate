import { describe, it, expect } from 'vitest';
import {
  normalizeDeliveryLines,
  extractionToDeliveryLines,
  type DeliveryLine,
} from '../stock-delivery';

describe('normalizeDeliveryLines', () => {
  it('drops non-positive and merges duplicate existing lines', () => {
    const lines: DeliveryLine[] = [
      { mode: 'existing', inventory_item_id: 'a', quantity: 2, unit_price: null },
      { mode: 'existing', inventory_item_id: 'a', quantity: 3, unit_price: 1.5 },
      { mode: 'existing', inventory_item_id: 'b', quantity: 0 },
      { mode: 'new', display_name: '  Gloves ', quantity: 4 },
      { mode: 'new', display_name: '   ', quantity: 4 },
    ];
    expect(normalizeDeliveryLines(lines)).toEqual([
      { mode: 'existing', inventory_item_id: 'a', quantity: 5, unit_price: 1.5 },
      {
        mode: 'new',
        display_name: 'Gloves',
        quantity: 4,
        unit_price: null,
        canonical_item_id: null,
        zone_id: null,
      },
    ]);
  });

  it('keeps the same item separate when it targets different recommendations', () => {
    const lines: DeliveryLine[] = [
      {
        mode: 'existing',
        recommendation_id: 'rec-a',
        inventory_item_id: 'a',
        quantity: 2,
      },
      {
        mode: 'existing',
        recommendation_id: 'rec-b',
        inventory_item_id: 'a',
        quantity: 3,
      },
      {
        mode: 'existing',
        recommendation_id: 'rec-a',
        inventory_item_id: 'a',
        quantity: 4,
      },
    ];

    expect(normalizeDeliveryLines(lines)).toEqual([
      {
        mode: 'existing',
        recommendation_id: 'rec-a',
        inventory_item_id: 'a',
        quantity: 6,
        unit_price: null,
      },
      {
        mode: 'existing',
        recommendation_id: 'rec-b',
        inventory_item_id: 'a',
        quantity: 3,
        unit_price: null,
      },
    ]);
  });
});

describe('extractionToDeliveryLines', () => {
  it('maps parsed rows to new lines and skips blanks/zero', () => {
    expect(
      extractionToDeliveryLines([
        { description: ' Masks ', quantity: 2.9, unit_price: 3 },
        { description: '', quantity: 5, unit_price: null },
        { description: 'X', quantity: 0, unit_price: null },
      ]),
    ).toEqual([
      {
        mode: 'new',
        display_name: 'Masks',
        quantity: 2,
        unit_price: 3,
        canonical_item_id: null,
        zone_id: null,
      },
    ]);
  });
});
