import { describe, it, expect } from 'vitest';
import { rankStockByUsual, type StockRow, type TakeStat } from '../rank';

const row = (itemId: string, displayName: string): StockRow => ({
  itemId,
  displayName,
  quantityOnHand: 5,
  unit: 'case',
});

describe('rankStockByUsual', () => {
  it('puts the most-taken items first and flags them usual', () => {
    const items = [row('a', 'Apples'), row('b', 'Bananas'), row('c', 'Cherries')];
    const takes = new Map<string, TakeStat>([
      ['b', { count: 5, last: '2026-07-01T00:00:00Z' }],
      ['c', { count: 2, last: '2026-07-01T00:00:00Z' }],
    ]);
    const ranked = rankStockByUsual(items, takes);
    expect(ranked.map((r) => r.itemId)).toEqual(['b', 'c', 'a']);
    expect(ranked.map((r) => r.usual)).toEqual([true, true, false]);
  });

  it('breaks equal-count ties by most recent, then name', () => {
    const items = [row('a', 'Apples'), row('b', 'Bananas'), row('c', 'Cherries')];
    const takes = new Map<string, TakeStat>([
      ['a', { count: 3, last: '2026-07-01T00:00:00Z' }],
      ['b', { count: 3, last: '2026-07-09T00:00:00Z' }], // more recent → ahead of a
    ]);
    const ranked = rankStockByUsual(items, takes);
    expect(ranked.map((r) => r.itemId)).toEqual(['b', 'a', 'c']);
  });

  it('falls back to alphabetical when nothing has been taken', () => {
    const items = [row('c', 'Cherries'), row('a', 'Apples'), row('b', 'Bananas')];
    const ranked = rankStockByUsual(items, new Map());
    expect(ranked.map((r) => r.displayName)).toEqual(['Apples', 'Bananas', 'Cherries']);
    expect(ranked.every((r) => !r.usual)).toBe(true);
  });
});
