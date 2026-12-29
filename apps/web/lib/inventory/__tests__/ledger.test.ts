import { describe, it, expect } from 'vitest';
import { computeRunningBalances, classifyLedgerEvent, isSuspicious } from '../ledger';

describe('computeRunningBalances', () => {
  it('walks one item newest→oldest from the on-hand anchor', () => {
    // on-hand 10; newest +2 (8→10), then −3 (11→8), then +5 (6→11)
    const rows = [
      { itemKey: 'a', delta: 2 },
      { itemKey: 'a', delta: -3 },
      { itemKey: 'a', delta: 5 },
    ];
    const spans = computeRunningBalances(rows, () => 10);
    expect(spans).toEqual([
      { before: 8, after: 10 },
      { before: 11, after: 8 },
      { before: 6, after: 11 },
    ]);
  });

  it('keeps independent running balances per item across an interleaved list', () => {
    const onHand = new Map([
      ['a', 10],
      ['b', 4],
    ]);
    const rows = [
      { itemKey: 'a', delta: 2 },
      { itemKey: 'b', delta: -1 },
      { itemKey: 'a', delta: -3 },
      { itemKey: 'b', delta: 4 },
    ];
    const spans = computeRunningBalances(rows, (k) => (k ? (onHand.get(k) ?? 0) : 0));
    expect(spans).toEqual([
      { before: 8, after: 10 }, // a: anchor 10
      { before: 5, after: 4 }, // b: anchor 4
      { before: 11, after: 8 }, // a: carries a's before
      { before: 1, after: 5 }, // b: carries b's before
    ]);
  });

  it('gives item-less rows a zero anchor and never carries a balance for them', () => {
    const rows = [
      { itemKey: null, delta: 3 },
      { itemKey: null, delta: -2 },
    ];
    const spans = computeRunningBalances(rows, (k) => (k ? 99 : 0));
    // Each null-key row is computed independently against the 0 anchor — the
    // legacy history-view behavior for orphaned changes.
    expect(spans).toEqual([
      { before: -3, after: 0 },
      { before: 2, after: 0 },
    ]);
  });

  it('sees every row — both transfer legs included — so balances stay correct', () => {
    // A transfer writes −N and +N legs on two different items. The walk must
    // process both even if a display layer later folds them into one row.
    const onHand = new Map([
      ['src', 5],
      ['dst', 9],
    ]);
    const rows = [
      { itemKey: 'dst', delta: 4 },
      { itemKey: 'src', delta: -4 },
    ];
    const spans = computeRunningBalances(rows, (k) => (k ? (onHand.get(k) ?? 0) : 0));
    expect(spans).toEqual([
      { before: 5, after: 9 },
      { before: 9, after: 5 },
    ]);
  });
});

describe('classifyLedgerEvent', () => {
  it('classifies transfer legs by sign regardless of source', () => {
    expect(classifyLedgerEvent('manual', 4, 't-1')).toBe('transfer_in');
    expect(classifyLedgerEvent('manual', -4, 't-1')).toBe('transfer_out');
  });

  it('maps sources onto the event vocabulary', () => {
    expect(classifyLedgerEvent('waste', -2, null)).toBe('waste');
    expect(classifyLedgerEvent('sample', -1, null)).toBe('sample');
    expect(classifyLedgerEvent('kitchen_use', -3, null)).toBe('consumed');
    expect(classifyLedgerEvent('manual', 1, null)).toBe('adjusted');
    expect(classifyLedgerEvent('camera', -1, null)).toBe('adjusted');
    expect(classifyLedgerEvent('vendor_delivery', 10, null)).toBe('received');
    expect(classifyLedgerEvent('purchased', 10, null)).toBe('received');
    expect(classifyLedgerEvent('customer_return', 1, null)).toBe('received');
  });

  it('falls back by sign for unknown sources', () => {
    expect(classifyLedgerEvent('unknown', 5, null)).toBe('received');
    expect(classifyLedgerEvent(null, -5, null)).toBe('adjusted');
  });
});

describe('isSuspicious', () => {
  it('flags waste, variance, and unexplained write-downs', () => {
    expect(isSuspicious('waste', -1)).toBe(true);
    expect(isSuspicious('variance', 0)).toBe(true);
    expect(isSuspicious('adjusted', -2)).toBe(true);
    expect(isSuspicious('adjusted', 2)).toBe(false);
    expect(isSuspicious('received', 10)).toBe(false);
    expect(isSuspicious('transfer_out', -5)).toBe(false);
  });
});
