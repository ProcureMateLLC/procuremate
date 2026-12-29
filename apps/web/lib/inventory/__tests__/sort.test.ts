import { describe, it, expect } from 'vitest';
import {
  resolveInventorySort,
  isInventorySort,
  sortInventory,
  DEFAULT_INVENTORY_SORT,
  type SortableRow,
} from '../sort';

const row = (over: Partial<SortableRow> & { name: string }): SortableRow => ({
  quantity: 10,
  reorderPoint: 10,
  lastUpdatedAt: null,
  ...over,
});

describe('resolveInventorySort', () => {
  it('accepts the known sorts', () => {
    expect(resolveInventorySort('recent')).toBe('recent');
    expect(resolveInventorySort('low')).toBe('low');
    expect(resolveInventorySort('name')).toBe('name');
  });

  it('falls back to the default for junk or a missing param', () => {
    expect(resolveInventorySort(undefined)).toBe(DEFAULT_INVENTORY_SORT);
    expect(resolveInventorySort('; drop table')).toBe(DEFAULT_INVENTORY_SORT);
    expect(isInventorySort('nope')).toBe(false);
  });
});

describe('sortInventory', () => {
  it('sorts by name case-insensitively', () => {
    const rows = [row({ name: 'banana' }), row({ name: 'Apple' }), row({ name: 'cherry' })];
    expect(sortInventory('name', rows).map((r) => r.name)).toEqual(['Apple', 'banana', 'cherry']);
  });

  it('sorts most-recently-updated first', () => {
    const rows = [
      row({ name: 'old', lastUpdatedAt: '2026-01-01T00:00:00Z' }),
      row({ name: 'new', lastUpdatedAt: '2026-07-01T00:00:00Z' }),
      row({ name: 'mid', lastUpdatedAt: '2026-04-01T00:00:00Z' }),
    ];
    expect(sortInventory('recent', rows).map((r) => r.name)).toEqual(['new', 'mid', 'old']);
  });

  it('puts never-updated rows last rather than treating them as oldest', () => {
    const rows = [
      row({ name: 'never', lastUpdatedAt: null }),
      row({ name: 'touched', lastUpdatedAt: '2026-01-01T00:00:00Z' }),
    ];
    expect(sortInventory('recent', rows).map((r) => r.name)).toEqual(['touched', 'never']);
  });

  it('sorts by how short a row is against its par, not raw quantity', () => {
    const rows = [
      row({ name: 'plenty', quantity: 100, reorderPoint: 10 }), // 10x par
      row({ name: 'critical', quantity: 1, reorderPoint: 20 }), // 5% of par
      row({ name: 'half', quantity: 5, reorderPoint: 10 }), // 50% of par
    ];
    expect(sortInventory('low', rows).map((r) => r.name)).toEqual(['critical', 'half', 'plenty']);
  });

  it('sorts par-less rows after every row that has a par', () => {
    // A row with no par is untracked, not healthy — it must not outrank a real
    // shortage, and must not be mistaken for the emptiest thing on the list.
    const rows = [
      row({ name: 'no-par', quantity: 0, reorderPoint: null }),
      row({ name: 'short', quantity: 2, reorderPoint: 10 }),
      row({ name: 'zero-par', quantity: 0, reorderPoint: 0 }),
    ];
    expect(sortInventory('low', rows).map((r) => r.name)).toEqual(['short', 'no-par', 'zero-par']);
  });

  it('breaks ties by name so the order is stable between renders', () => {
    const rows = [
      row({ name: 'beta', quantity: 5, reorderPoint: 10 }),
      row({ name: 'alpha', quantity: 5, reorderPoint: 10 }),
    ];
    expect(sortInventory('low', rows).map((r) => r.name)).toEqual(['alpha', 'beta']);
  });

  it('does not mutate the input array', () => {
    const rows = [row({ name: 'b' }), row({ name: 'a' })];
    sortInventory('name', rows);
    expect(rows.map((r) => r.name)).toEqual(['b', 'a']);
  });
});
