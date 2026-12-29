import { describe, it, expect } from 'vitest';
import { pickBaselineUnitPrice, selectCoverage } from '../coverage';

describe('pickBaselineUnitPrice', () => {
  const prices = [
    { vendorName: 'Acme', unitPrice: 1.0 },
    { vendorName: 'Cheapo', unitPrice: 0.5 },
  ];

  it('uses the primary vendor price when present', () => {
    expect(pickBaselineUnitPrice('Acme', prices)).toBe(1.0);
  });

  it('is case-insensitive on the primary vendor name', () => {
    expect(pickBaselineUnitPrice('acme', prices)).toBe(1.0);
  });

  it('falls back to the cheapest current price when primary has none', () => {
    expect(pickBaselineUnitPrice('Unknown', prices)).toBe(0.5);
  });

  it('falls back to cheapest when no primary vendor is set', () => {
    expect(pickBaselineUnitPrice(null, prices)).toBe(0.5);
  });

  it('returns null when there are no prices', () => {
    expect(pickBaselineUnitPrice('Acme', [])).toBeNull();
  });
});

describe('selectCoverage', () => {
  const now = new Date('2026-06-04T00:00:00Z').getTime();
  const daysAgo = (d: number) => new Date(now - d * 86_400_000).toISOString();
  const item = (id: string) => ({ id });

  it('returns all never-researched items first, uncapped by the refresh cap', () => {
    const items = [item('a'), item('b'), item('c')];
    const out = selectCoverage(items, {
      coveredQuotedAtByItem: new Map(),
      freshRecItemIds: new Set(),
      now,
      refreshWindowDays: 7,
      uncoveredBudget: 50,
      refreshCap: 1,
    });
    expect(out.map((i) => i.id)).toEqual(['a', 'b', 'c']);
  });

  it('caps uncovered items at the uncovered budget', () => {
    const items = [item('a'), item('b'), item('c')];
    const out = selectCoverage(items, {
      coveredQuotedAtByItem: new Map(),
      freshRecItemIds: new Set(),
      now,
      refreshWindowDays: 7,
      uncoveredBudget: 2,
      refreshCap: 5,
    });
    expect(out.map((i) => i.id)).toEqual(['a', 'b']);
  });

  it('refreshes only stale covered items, stalest first, capped', () => {
    const items = [item('fresh'), item('stale1'), item('stale2')];
    const out = selectCoverage(items, {
      coveredQuotedAtByItem: new Map([
        ['fresh', daysAgo(1)],
        ['stale1', daysAgo(10)],
        ['stale2', daysAgo(30)],
      ]),
      freshRecItemIds: new Set(),
      now,
      refreshWindowDays: 7,
      uncoveredBudget: 50,
      refreshCap: 5,
    });
    expect(out.map((i) => i.id)).toEqual(['stale2', 'stale1']);
  });

  it('excludes covered items that have a fresh active rec from refresh', () => {
    const items = [item('stale1')];
    const out = selectCoverage(items, {
      coveredQuotedAtByItem: new Map([['stale1', daysAgo(30)]]),
      freshRecItemIds: new Set(['stale1']),
      now,
      refreshWindowDays: 7,
      uncoveredBudget: 50,
      refreshCap: 5,
    });
    expect(out).toEqual([]);
  });

  it('puts uncovered items ahead of stale refreshes', () => {
    const items = [item('stale'), item('new')];
    const out = selectCoverage(items, {
      coveredQuotedAtByItem: new Map([['stale', daysAgo(30)]]),
      freshRecItemIds: new Set(),
      now,
      refreshWindowDays: 7,
      uncoveredBudget: 50,
      refreshCap: 5,
    });
    expect(out.map((i) => i.id)).toEqual(['new', 'stale']);
  });
});
