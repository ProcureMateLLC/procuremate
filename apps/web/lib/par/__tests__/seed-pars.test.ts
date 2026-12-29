import { describe, it, expect } from 'vitest';
import { planParSeeding, type SeedableItemRow } from '../seed-pars';
import type { FacilityParLine } from '../par-engine';

const line = (over: Partial<FacilityParLine> = {}): FacilityParLine => ({
  itemKey: 'gloves',
  itemName: 'Exam gloves',
  facilityPar: 400,
  packSize: 100,
  ...over,
});

const row = (over: Partial<SeedableItemRow> = {}): SeedableItemRow => ({
  id: 'row-1',
  displayName: 'Nitrile Exam Gloves Medium 100ct',
  canonicalItemId: 'c-gloves',
  roomId: 'room-1',
  quantityOnHand: 0,
  reorderPoint: null,
  reorderPointSource: null,
  ...over,
});

describe('planParSeeding', () => {
  it('matches a coefficient line to a stocked item by name tokens and writes its par', () => {
    const plan = planParSeeding({ lines: [line()], items: [row()] });
    expect(plan.writes).toEqual([{ itemRowId: 'row-1', reorderPoint: 400 }]);
    expect(plan.unmatchedLines).toEqual([]);
  });

  it('splits a product across rooms by where the stock sits, packs rounded up', () => {
    const plan = planParSeeding({
      lines: [line()],
      items: [
        row({ id: 'supply', roomId: 'r-supply', quantityOnHand: 300 }),
        row({ id: 'closet', roomId: 'r-closet', quantityOnHand: 100 }),
      ],
    });
    const byId = Object.fromEntries(plan.writes.map((w) => [w.itemRowId, w.reorderPoint]));
    // 400 split 3:1 → 300 / 100, both already pack multiples of 100.
    expect(byId.supply).toBe(300);
    expect(byId.closet).toBe(100);
  });

  it('never overwrites a target a human set (explicit operator or legacy null source)', () => {
    const plan = planParSeeding({
      lines: [line()],
      items: [
        row({ id: 'operator', reorderPoint: 50, reorderPointSource: 'operator' }),
        row({ id: 'legacy', roomId: 'room-2', reorderPoint: 25, reorderPointSource: null }),
      ],
    });
    expect(plan.writes).toEqual([]);
    expect(plan.skippedOperatorRows).toBe(2);
  });

  it('re-seeds rows it previously recommended (idempotent re-runs)', () => {
    const plan = planParSeeding({
      lines: [line({ facilityPar: 500 })],
      items: [row({ reorderPoint: 400, reorderPointSource: 'recommended' })],
    });
    expect(plan.writes).toEqual([{ itemRowId: 'row-1', reorderPoint: 500 }]);
  });

  it('splits a line across DISTINCT matching products by stock share, not double-counting', () => {
    const plan = planParSeeding({
      lines: [line()],
      items: [
        row({ id: 'nitrile', canonicalItemId: 'c-nitrile', quantityOnHand: 300 }),
        row({
          id: 'latex',
          canonicalItemId: 'c-latex',
          displayName: 'Latex Exam Gloves Large',
          roomId: 'room-2',
          quantityOnHand: 100,
        }),
      ],
    });
    const total = plan.writes.reduce((s, w) => s + w.reorderPoint, 0);
    // Both glove products share the 400 facility par (pack round-up may add
    // at most one pack) — the line must never be double-counted per product.
    expect(total).toBeGreaterThanOrEqual(400);
    expect(total).toBeLessThanOrEqual(500);
    const byId = Object.fromEntries(plan.writes.map((w) => [w.itemRowId, w.reorderPoint]));
    expect(byId.nitrile).toBeGreaterThan(byId.latex!);
  });

  it('reports lines nothing in the facility matches, and touches nothing for them', () => {
    const plan = planParSeeding({
      lines: [line({ itemKey: 'briefs', itemName: 'Incontinence briefs' })],
      items: [row()],
    });
    expect(plan.writes).toEqual([]);
    expect(plan.unmatchedLines).toEqual(['Incontinence briefs']);
  });

  it('leaves items no coefficient line matches untouched and counts them', () => {
    const plan = planParSeeding({
      lines: [line()],
      items: [
        row(),
        row({ id: 'espresso', displayName: 'Espresso Pods', canonicalItemId: 'c-esp' }),
      ],
    });
    expect(plan.writes.map((w) => w.itemRowId)).toEqual(['row-1']);
    expect(plan.unmatchedItems).toBe(1);
  });

  it('a zero facility par writes nothing rather than a zero target', () => {
    const plan = planParSeeding({
      lines: [line({ facilityPar: 0 })],
      items: [row()],
    });
    expect(plan.writes).toEqual([]);
  });

  it('generic single-token lines do not match unrelated products sharing a stop word', () => {
    // "Paper towels" must not match "Toilet paper" and vice versa.
    const plan = planParSeeding({
      lines: [
        line({ itemKey: 'paper_towels', itemName: 'Paper towels', facilityPar: 30, packSize: 30 }),
      ],
      items: [row({ displayName: 'Toilet Paper 48ct', canonicalItemId: 'c-tp' })],
    });
    expect(plan.writes).toEqual([]);
  });
});
