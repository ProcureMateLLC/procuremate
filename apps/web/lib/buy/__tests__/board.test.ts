import { describe, it, expect } from 'vitest';
import { buildBuyBoard, type BoardItem, type BoardRec, type BoardPrice } from '../board';

const item = (id: string, canonical: string | null, name = id): BoardItem => ({
  id,
  canonicalItemId: canonical,
  displayName: name,
  category: null,
});

const rec = (itemId: string, over: Partial<BoardRec> = {}): BoardRec => ({
  id: `rec-${itemId}`,
  inventory_item_id: itemId,
  urgency_level: 'low',
  suggested_landed_cost: 10,
  est_annual_savings: 100,
  ...over,
});

const price = (over: Partial<BoardPrice> = {}): BoardPrice => ({
  vendorName: 'Acme',
  unitPrice: 1,
  shipping: 0,
  packSize: 1,
  sourceUrl: 'https://acme.com/p',
  landedCost: 1,
  ...over,
});

describe('buildBuyBoard', () => {
  it('collapses the same canonical product across locations into one card', () => {
    const cards = buildBuyBoard({
      items: [item('a', 'C1', 'Beans'), item('b', 'C1', 'Beans')],
      recsByItemId: new Map([['a', rec('a')]]),
      pricesByItemId: new Map(),
      mode: 'smart',
    });
    expect(cards).toHaveLength(1);
    expect(cards[0]!.locationCount).toBe(2);
    expect(cards[0]!.state).toBe('savings');
  });

  it('picks the higher-urgency rec within a canonical group (smart)', () => {
    const cards = buildBuyBoard({
      items: [item('a', 'C1'), item('b', 'C1')],
      recsByItemId: new Map([
        ['a', rec('a', { urgency_level: 'low', suggested_landed_cost: 5 })],
        ['b', rec('b', { urgency_level: 'critical', suggested_landed_cost: 9 })],
      ]),
      pricesByItemId: new Map(),
      mode: 'smart',
    });
    expect(cards[0]!.rec!.id).toBe('rec-b');
  });

  it('picks the cheapest landed rec in cheapest mode regardless of urgency', () => {
    const cards = buildBuyBoard({
      items: [item('a', 'C1'), item('b', 'C1')],
      recsByItemId: new Map([
        ['a', rec('a', { urgency_level: 'low', suggested_landed_cost: 5 })],
        ['b', rec('b', { urgency_level: 'critical', suggested_landed_cost: 9 })],
      ]),
      pricesByItemId: new Map(),
      mode: 'cheapest',
    });
    expect(cards[0]!.rec!.id).toBe('rec-a');
  });

  it('falls back to a found price when the group has no rec', () => {
    const cards = buildBuyBoard({
      items: [item('a', 'C1')],
      recsByItemId: new Map(),
      pricesByItemId: new Map([['a', price({ vendorName: 'Cheapo', unitPrice: 2 })]]),
      mode: 'smart',
    });
    expect(cards[0]!.state).toBe('found');
    expect(cards[0]!.found!.vendorName).toBe('Cheapo');
  });

  it('surfaces the pack-amortized landed cost on the found card (no inline re-derivation)', () => {
    // pack of 10, $5 shipping: per-unit landed is 2 + 5/10 = 2.5, NOT 2 + 5 = 7.
    const cards = buildBuyBoard({
      items: [item('a', 'C1')],
      recsByItemId: new Map(),
      pricesByItemId: new Map([
        ['a', price({ vendorName: 'Cheapo', unitPrice: 2, shipping: 5, landedCost: 2.5 })],
      ]),
      mode: 'smart',
    });
    expect(cards[0]!.found!.landedCost).toBe(2.5);
  });

  it('picks the cheapest by amortized landed cost, not by unit+shipping', () => {
    const cards = buildBuyBoard({
      items: [item('a', 'C1'), item('b', 'C1')],
      recsByItemId: new Map(),
      pricesByItemId: new Map([
        // Higher unit+shipping (10+5=15) but cheaper amortized landed (5.5).
        ['a', price({ vendorName: 'PackVendor', unitPrice: 10, shipping: 5, landedCost: 5.5 })],
        // Lower unit+shipping (6) but pricier amortized landed (6).
        ['b', price({ vendorName: 'SingleVendor', unitPrice: 6, shipping: 0, landedCost: 6 })],
      ]),
      mode: 'smart',
    });
    expect(cards[0]!.found!.vendorName).toBe('PackVendor');
    expect(cards[0]!.found!.landedCost).toBe(5.5);
  });

  it('emits a none-state card when neither rec nor price exists', () => {
    const cards = buildBuyBoard({
      items: [item('a', null, 'Baby Wipes')],
      recsByItemId: new Map(),
      pricesByItemId: new Map(),
      mode: 'smart',
    });
    expect(cards[0]!.state).toBe('none');
    expect(cards[0]!.displayName).toBe('Baby Wipes');
  });

  it('keeps canonical-null items as separate cards', () => {
    const cards = buildBuyBoard({
      items: [item('a', null, 'X'), item('b', null, 'Y')],
      recsByItemId: new Map(),
      pricesByItemId: new Map(),
      mode: 'smart',
    });
    expect(cards).toHaveLength(2);
  });
});

describe('buildBuyBoard — sellers that must be verified first', () => {
  it('quotes an accepted seller across a product’s rooms before a cheaper flagged one', () => {
    const cards = buildBuyBoard({
      items: [item('a', 'C1'), item('b', 'C1')],
      recsByItemId: new Map(),
      pricesByItemId: new Map([
        ['a', price({ vendorName: 'Amazon', landedCost: 1, verifyBeforeOrdering: true })],
        ['b', price({ vendorName: 'Walmart', landedCost: 2 })],
      ]),
      mode: 'smart',
    });
    expect(cards[0]!.found).toMatchObject({ vendorName: 'Walmart', landedCost: 2 });
    expect(cards[0]!.itemId).toBe('b');
  });
});
