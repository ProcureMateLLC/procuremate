import { describe, expect, it } from 'vitest';
import {
  summarizeRealizedSavings,
  toSavingsInput,
  type DeliveryReceipt,
  type ItemPriceHistory,
} from '../realized-savings';

const NOW = new Date('2026-07-01T00:00:00.000Z');
const iso = (ym: string): string => `${ym}-15T00:00:00.000Z`; // mid-month

const receipt = (itemId: string, ym: string, qty: number, itemName = itemId): DeliveryReceipt => ({
  itemId,
  itemName,
  at: iso(ym),
  qty,
});
const hist = (timeline: [string, number][], unitCost: number | null = null): ItemPriceHistory => ({
  timeline: timeline.map(([ym, unitPrice]) => ({ at: iso(ym), unitPrice })),
  unitCost,
});

describe('summarizeRealizedSavings', () => {
  it('values a real price drop by received quantity', () => {
    const price = new Map([
      [
        'A',
        hist([
          ['2026-01', 3],
          ['2026-05', 2],
        ]),
      ],
    ]);
    const r = summarizeRealizedSavings([receipt('A', '2026-06', 10)], price, NOW);
    expect(r.total).toBe(10); // (3 - 2) * 10
    expect(r.monthly).toEqual([{ month: '2026-06', amount: 10 }]);
    expect(r.byItem).toEqual([{ itemId: 'A', itemName: 'A', saved: 10 }]);
  });

  it('ignores a price increase (no negative savings)', () => {
    const price = new Map([
      [
        'A',
        hist([
          ['2026-01', 2],
          ['2026-05', 3],
        ]),
      ],
    ]);
    const r = summarizeRealizedSavings([receipt('A', '2026-06', 10)], price, NOW);
    expect(r.total).toBe(0);
    expect(r.byItem).toEqual([]);
  });

  it('falls back to unit_cost as the prior when there is no earlier invoice price', () => {
    const price = new Map([['A', hist([['2026-05', 2]], 3)]]); // only one invoice price, unit_cost 3
    const r = summarizeRealizedSavings([receipt('A', '2026-06', 5)], price, NOW);
    expect(r.total).toBe(5); // (3 - 2) * 5
  });

  it('skips when there is no prior invoice price and no unit_cost', () => {
    const price = new Map([['A', hist([['2026-05', 2]], null)]]);
    const r = summarizeRealizedSavings([receipt('A', '2026-06', 5)], price, NOW);
    expect(r.total).toBe(0);
  });

  it('skips a receipt with no invoice price effective by its date', () => {
    const price = new Map([['A', hist([['2026-06', 2]], null)]]); // price starts June
    const r = summarizeRealizedSavings([receipt('A', '2026-03', 5)], price, NOW); // receipt in March
    expect(r.total).toBe(0);
  });

  it('excludes receipts older than the trailing 12 months', () => {
    const price = new Map([
      [
        'A',
        hist([
          ['2025-01', 3],
          ['2025-05', 2],
        ]),
      ],
    ]);
    const r = summarizeRealizedSavings([receipt('A', '2025-06', 10)], price, NOW); // >12mo before NOW
    expect(r.total).toBe(0);
  });

  it('buckets savings by receipt month and sums the total', () => {
    const price = new Map([
      [
        'A',
        hist([
          ['2026-01', 3],
          ['2026-04', 2],
        ]),
      ],
    ]);
    const r = summarizeRealizedSavings(
      [receipt('A', '2026-05', 4), receipt('A', '2026-06', 6)],
      price,
      NOW,
    );
    expect(r.monthly).toEqual([
      { month: '2026-05', amount: 4 },
      { month: '2026-06', amount: 6 },
    ]);
    expect(r.total).toBe(10);
  });

  it('orders byItem descending by saved', () => {
    const price = new Map([
      [
        'A',
        hist([
          ['2026-01', 3],
          ['2026-05', 2],
        ]),
      ],
      [
        'B',
        hist([
          ['2026-01', 10],
          ['2026-05', 5],
        ]),
      ],
    ]);
    const r = summarizeRealizedSavings(
      [receipt('A', '2026-06', 1, 'Apples'), receipt('B', '2026-06', 1, 'Bleach')],
      price,
      NOW,
    );
    expect(r.byItem.map((x) => x.itemId)).toEqual(['B', 'A']); // 5 > 1
  });

  it('returns an all-zero result for no receipts', () => {
    const r = summarizeRealizedSavings([], new Map(), NOW);
    expect(r).toEqual({ total: 0, monthly: [], byItem: [] });
  });
});

describe('toSavingsInput', () => {
  it('maps to the hub SavingsInput with a 6-month sparkline ending this month', () => {
    const r = {
      total: 30,
      monthly: [
        { month: '2026-05', amount: 20 },
        { month: '2026-07', amount: 10 },
      ],
      byItem: [],
    };
    const s = toSavingsInput(r, NOW);
    expect(s.totalAnnual).toBe(30);
    expect(s.monthly).toEqual([0, 0, 0, 20, 0, 10]); // Feb·Mar·Apr·May·Jun·Jul; May=20, Jul=10
    expect(s.lastMonthAdded).toBe(10); // current month (2026-07)
  });
});
