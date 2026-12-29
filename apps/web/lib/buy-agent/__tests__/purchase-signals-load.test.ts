import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QuantityChange } from '../burn-rate';

const loadEligibleConsumption = vi.hoisted(() => vi.fn());
const detectPurchaseSignals = vi.hoisted(() => vi.fn());
vi.mock('../consumption-load', () => ({ loadEligibleConsumption }));
vi.mock('../purchase-signals', () => ({ detectPurchaseSignals }));

import { loadPurchaseSignals } from '../purchase-signals-load';

const NOW = new Date('2026-09-23T12:00:00.000Z');

function fakeSb(quantityOnHand: number) {
  const item = {
    select: () => item,
    eq: () => item,
    maybeSingle: () => Promise.resolve({ data: { quantity_on_hand: quantityOnHand }, error: null }),
  };
  return {
    rpc: vi.fn().mockResolvedValue({ data: [], error: null }),
    from: vi.fn((table: string) => {
      if (table !== 'inventory_items') throw new Error(`unexpected read of ${table}`);
      return item;
    }),
  } as never;
}

beforeEach(() => {
  vi.clearAllMocks();
  detectPurchaseSignals.mockReturnValue([]);
});

describe('loadPurchaseSignals', () => {
  it('reads usage through the shared consumption definition for this item over 60 days', async () => {
    loadEligibleConsumption.mockResolvedValue(new Map());

    await loadPurchaseSignals(fakeSb(10), 'org-1', 'item-1', NOW);

    expect(loadEligibleConsumption).toHaveBeenCalledWith(expect.anything(), 'org-1', {
      since: '2026-07-25T12:00:00.000Z',
      until: NOW.toISOString(),
      itemIds: ['item-1'],
    });
  });

  it('feeds the SAME eligible events to the burn rate and to the usage-spike rule', async () => {
    const usage: QuantityChange[] = [
      { quantityDelta: -4, createdAt: new Date('2026-09-01T00:00:00.000Z') },
      { quantityDelta: -4, createdAt: new Date('2026-09-10T00:00:00.000Z') },
      { quantityDelta: -4, createdAt: new Date('2026-09-20T00:00:00.000Z') },
    ];
    for (const event of usage)
      event.usage = {
        seriesKey: 'item-1',
        precision: 'instant',
        subtype: 'sale',
        window: { start: '2026-07-25T12:00:00.000Z', end: NOW.toISOString() },
        coverage: {
          version: 'consumption-coverage-v1',
          sourceKey: 'test',
          evidenceId: 'coverage-test',
          ownAnalytics: true,
          verifiedFrom: '2026-07-25T12:00:00.000Z',
          verifiedThrough: NOW.toISOString(),
          interruptions: [],
        },
      };
    loadEligibleConsumption.mockResolvedValue(new Map([['item-1', usage]]));

    await loadPurchaseSignals(fakeSb(30), 'org-1', 'item-1', NOW);

    const input = detectPurchaseSignals.mock.calls[0]?.[0] as {
      usage: QuantityChange[];
      unitsPerDay: number | null;
      coverageDays: number | null;
    };
    expect(input.usage).toBe(usage);
    // 12 units over the 60-day window, and 30 on hand lasts 150 days at that pace.
    expect(input.unitsPerDay).toBe(12 / 60);
    expect(input.coverageDays).toBe(150);
  });

  it('passes no usage when the item has no eligible consumption', async () => {
    loadEligibleConsumption.mockResolvedValue(new Map([['other', []]]));

    await loadPurchaseSignals(fakeSb(30), 'org-1', 'item-1', NOW);

    const input = detectPurchaseSignals.mock.calls[0]?.[0] as {
      usage: QuantityChange[];
      unitsPerDay: number | null;
      coverageDays: number | null;
    };
    expect(input.usage).toEqual([]);
    expect(input.unitsPerDay).toBeNull();
    expect(input.coverageDays).toBeNull();
  });
});
