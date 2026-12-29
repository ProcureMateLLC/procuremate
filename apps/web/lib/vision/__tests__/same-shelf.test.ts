import { describe, expect, it } from 'vitest';
import { mergeSameShelfDetections, type SameShelfDetection } from '../same-shelf';

type Row = SameShelfDetection & { unit: string };

const row = (over: Partial<Row> & { name: string }): Row => ({
  quantity: 1,
  unit: 'each',
  count_confidence: 'high',
  ...over,
});

describe('mergeSameShelfDetections', () => {
  it('keeps the highest count when the same product appears in several photos', () => {
    // Two angles of one shelf: the second sees past the front row. Summing
    // would double-count; the max is the honest number (undercount dominates).
    const { items, merged } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: 3 }),
      row({ name: 'gauze pads', quantity: 7 }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]!.quantity).toBe(7);
    expect(merged).toBe(1);
  });

  it('flags the merged count when the photos disagreed', () => {
    const { items } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: 3 }),
      row({ name: 'Gauze Pads', quantity: 7 }),
    ]);
    expect(items[0]!.count_confidence).toBe('low');
  });

  it('stays high-confidence when every photo agreed', () => {
    const { items } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: 4 }),
      row({ name: 'Gauze Pads', quantity: 4 }),
    ]);
    expect(items[0]!.count_confidence).toBe('high');
  });

  it('merges by product code even when the names differ', () => {
    const { items } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: 2, codes: ['012345678905'] }),
      row({ name: 'Sterile Gauze', quantity: 5, codes: ['012345678905'] }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]!.quantity).toBe(5);
  });

  it('leaves a product seen in only one photo exactly as it was', () => {
    // The adapter needs a confidence to run the rule, so an unclaimed row rides
    // along as 'low'. That default must not come back out as a finding: on the
    // Claude fallback path NO row carries a confidence, and stamping 'low'
    // would flag the whole table for manual checking purely because the user
    // answered "same shelf".
    const { items } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: 4, count_confidence: null }),
      row({ name: 'Saline', quantity: 2, count_confidence: null }),
    ]);
    expect(items).toHaveLength(2);
    expect(items[0]!.count_confidence).toBeNull();
    expect(items[1]!.count_confidence).toBeNull();
  });

  it("keeps a lone row's detector evidence intact", () => {
    const { items } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: 4, count_source: 'detector_confirmed' }),
    ]);
    expect(items[0]!.count_source).toBe('detector_confirmed');
    expect(items[0]!.count_confidence).toBe('high');
  });

  it('never merges different products', () => {
    const { items, merged } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: 3 }),
      row({ name: 'Saline', quantity: 3 }),
    ]);
    expect(items).toHaveLength(2);
    expect(merged).toBe(0);
  });

  it('treats brand as part of identity', () => {
    const { items } = mergeSameShelfDetections([
      row({ name: 'Water', brand: 'Poland Spring', quantity: 6 }),
      row({ name: 'Water', brand: 'Dasani', quantity: 4 }),
    ]);
    expect(items).toHaveLength(2);
  });

  it('lets a counted photo fill in an uncounted sibling', () => {
    const { items } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: null, count_confidence: null }),
      row({ name: 'Gauze Pads', quantity: 6 }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]!.quantity).toBe(6);
  });

  it('keeps a fully uncounted product uncounted, not zero', () => {
    const { items } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: null, count_confidence: null }),
      row({ name: 'Gauze Pads', quantity: null, count_confidence: null }),
    ]);
    expect(items).toHaveLength(1);
    expect(items[0]!.quantity).toBeNull();
  });

  it('drops detector evidence when the merged photos disagreed', () => {
    // The contract forbids `detector_confirmed` beside a low-confidence count —
    // the dedupe rule strips it, and the adapter must not resurrect it.
    const { items } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: 3, count_source: 'detector_confirmed' }),
      row({ name: 'Gauze Pads', quantity: 7 }),
    ]);
    expect(items[0]!.count_source).toBeNull();
  });

  it("preserves the representative row's other fields (unit, suggestion)", () => {
    const { items } = mergeSameShelfDetections([
      row({ name: 'Gauze Pads', quantity: 3, unit: 'box' }),
      row({ name: 'Gauze Pads', quantity: 7, unit: 'pack' }),
    ]);
    expect(items[0]!.unit).toBe('pack');
  });
});
