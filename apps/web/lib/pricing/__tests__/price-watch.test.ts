import { describe, expect, it } from 'vitest';
import { CRON_SCHEDULES } from '@/lib/observability/cron';
import {
  attemptPatch,
  checkCostLine,
  estimateCheckCostMicros,
  planWatchedChecks,
  WATCH_DUE_AFTER_DAYS,
  WATCH_SCHEDULE_LINE,
  type CurrentPrice,
  type DueWatch,
  type StockRow,
} from '../price-watch';

const NOW = '2026-09-28T03:00:00.000Z'; // a Monday, the sweep's hour
const DAY = 86_400_000;
const daysAgo = (days: number): string => new Date(Date.parse(NOW) - days * DAY).toISOString();

function watch(over: Partial<DueWatch> & Pick<DueWatch, 'id'>): DueWatch {
  return {
    organizationId: 'org-a',
    canonicalItemId: 'c-gloves',
    inventoryItemId: null,
    vendorId: 'v-1',
    lastAttemptAt: null,
    ...over,
  };
}

function stock(over: Partial<StockRow> & Pick<StockRow, 'id'>): StockRow {
  return {
    organizationId: 'org-a',
    canonicalItemId: 'c-gloves',
    displayName: 'Nitrile gloves',
    category: 'PPE',
    createdAt: '2026-01-01T00:00:00.000Z',
    ...over,
  };
}

function plan(
  watches: DueWatch[],
  stockRows: StockRow[],
  currentPrices: CurrentPrice[] = [],
  cap = 40,
) {
  return planWatchedChecks({ watches, stockRows, currentPrices, now: NOW, cap });
}

describe('planWatchedChecks — which watches are due', () => {
  it('checks a watch that has never been attempted', () => {
    const { checks } = plan([watch({ id: 'w1' })], [stock({ id: 'i1' })]);
    expect(checks.map((c) => c.watchId)).toEqual(['w1']);
  });

  it(`checks a watch last attempted ${WATCH_DUE_AFTER_DAYS} or more days ago`, () => {
    const { checks } = plan(
      [
        watch({ id: 'w-due', lastAttemptAt: daysAgo(WATCH_DUE_AFTER_DAYS) }),
        watch({ id: 'w-week', vendorId: 'v-2', lastAttemptAt: daysAgo(7) }),
      ],
      [stock({ id: 'i1' })],
    );
    expect(checks.map((c) => c.watchId).sort()).toEqual(['w-due', 'w-week']);
  });

  it('leaves a watch checked recently alone', () => {
    const { checks, orphanWatchIds } = plan(
      [watch({ id: 'w1', lastAttemptAt: daysAgo(WATCH_DUE_AFTER_DAYS - 0.5) })],
      [stock({ id: 'i1' })],
    );
    expect(checks).toEqual([]);
    expect(orphanWatchIds).toEqual([]);
  });
});

describe('planWatchedChecks — the product a watch is about', () => {
  it('uses every stock row in the same workspace that shares the catalog id', () => {
    const { checks } = plan(
      [watch({ id: 'w1' })],
      [stock({ id: 'i-a' }), stock({ id: 'i-b' })],
      [
        { vendorId: 'v-1', inventoryItemId: 'i-a' },
        { vendorId: 'v-1', inventoryItemId: 'i-b' },
      ],
    );
    expect(checks[0]?.writeTargetIds).toEqual(['i-a', 'i-b']);
  });

  it('ignores another workspace that happens to stock the same catalog product', () => {
    const { checks } = plan(
      [watch({ id: 'w1' })],
      [stock({ id: 'i-mine' }), stock({ id: 'i-theirs', organizationId: 'org-b' })],
      [{ vendorId: 'v-1', inventoryItemId: 'i-theirs' }],
    );
    expect(checks[0]?.writeTargetIds).toEqual(['i-mine']);
    expect(checks[0]?.subject.id).toBe('i-mine');
  });

  it('uses the one stock row a watch without a catalog id names', () => {
    const { checks } = plan(
      [watch({ id: 'w1', canonicalItemId: null, inventoryItemId: 'i-solo' })],
      [
        stock({ id: 'i-solo', canonicalItemId: null }),
        stock({ id: 'i-other', canonicalItemId: null }),
      ],
    );
    expect(checks[0]?.writeTargetIds).toEqual(['i-solo']);
  });

  it('does not reach a stock row in another workspace by its id', () => {
    const { checks, orphanWatchIds } = plan(
      [watch({ id: 'w1', canonicalItemId: null, inventoryItemId: 'i-solo' })],
      [stock({ id: 'i-solo', canonicalItemId: null, organizationId: 'org-b' })],
    );
    expect(checks).toEqual([]);
    expect(orphanWatchIds).toEqual(['w1']);
  });

  it('sets a watch aside when nothing it names is stocked any more', () => {
    const { checks, orphanWatchIds } = plan([watch({ id: 'w1' })], []);
    expect(checks).toEqual([]);
    expect(orphanWatchIds).toEqual(['w1']);
  });
});

describe('planWatchedChecks — where a found price is written', () => {
  it('writes to every row that holds a current price from the store, so none keeps a stale one', () => {
    const { checks } = plan(
      [watch({ id: 'w1' })],
      [
        stock({ id: 'i-a', createdAt: '2026-03-01T00:00:00.000Z' }),
        stock({ id: 'i-b', createdAt: '2026-01-01T00:00:00.000Z' }),
        stock({ id: 'i-c', createdAt: '2026-02-01T00:00:00.000Z' }),
      ],
      [
        { vendorId: 'v-1', inventoryItemId: 'i-a' },
        { vendorId: 'v-1', inventoryItemId: 'i-c' },
        { vendorId: 'v-other', inventoryItemId: 'i-b' },
      ],
    );
    // Oldest first, and the research subject is the first of them.
    expect(checks[0]?.writeTargetIds).toEqual(['i-c', 'i-a']);
    expect(checks[0]?.subject.id).toBe('i-c');
  });

  it('writes to the oldest row when no row has a price from the store yet', () => {
    const { checks } = plan(
      [watch({ id: 'w1' })],
      [
        stock({ id: 'i-b', createdAt: '2026-02-01T00:00:00.000Z' }),
        stock({ id: 'i-z', createdAt: '2026-01-01T00:00:00.000Z' }),
        stock({ id: 'i-a', createdAt: '2026-01-01T00:00:00.000Z' }),
      ],
    );
    // Same creation time → lowest id breaks the tie.
    expect(checks[0]?.writeTargetIds).toEqual(['i-a']);
    expect(checks[0]?.subject).toMatchObject({ id: 'i-a', displayName: 'Nitrile gloves' });
  });
});

describe('planWatchedChecks — order and the per-run cap', () => {
  it('checks never-attempted watches first, then the longest-waiting', () => {
    const { checks } = plan(
      [
        watch({ id: 'w-8d', vendorId: 'v-8', lastAttemptAt: daysAgo(8) }),
        watch({ id: 'w-new', vendorId: 'v-n' }),
        watch({ id: 'w-20d', vendorId: 'v-20', lastAttemptAt: daysAgo(20) }),
      ],
      [stock({ id: 'i1' })],
    );
    expect(checks.map((c) => c.watchId)).toEqual(['w-new', 'w-20d', 'w-8d']);
  });

  it('takes turns across workspaces so one large workspace cannot use the whole run', () => {
    const { checks } = plan(
      [
        watch({ id: 'a1', vendorId: 'va1', lastAttemptAt: daysAgo(30) }),
        watch({ id: 'a2', vendorId: 'va2', lastAttemptAt: daysAgo(29) }),
        watch({ id: 'a3', vendorId: 'va3', lastAttemptAt: daysAgo(28) }),
        watch({ id: 'b1', vendorId: 'vb1', organizationId: 'org-b', lastAttemptAt: daysAgo(10) }),
        watch({ id: 'b2', vendorId: 'vb2', organizationId: 'org-b', lastAttemptAt: daysAgo(9) }),
      ],
      [stock({ id: 'ia' }), stock({ id: 'ib', organizationId: 'org-b' })],
    );
    expect(checks.map((c) => c.watchId)).toEqual(['a1', 'b1', 'a2', 'b2', 'a3']);
  });

  it('stops at the cap and says more were due', () => {
    const watches = Array.from({ length: 5 }, (_, i) => watch({ id: `w${i}`, vendorId: `v${i}` }));
    const capped = plan(watches, [stock({ id: 'i1' })], [], 3);
    expect(capped.checks).toHaveLength(3);
    expect(capped.capped).toBe(true);

    const exact = plan(watches, [stock({ id: 'i1' })], [], 5);
    expect(exact.checks).toHaveLength(5);
    expect(exact.capped).toBe(false);
  });

  it('never counts a set-aside watch against the cap', () => {
    const { checks, capped, orphanWatchIds } = plan(
      [watch({ id: 'orphan', canonicalItemId: 'c-gone' }), watch({ id: 'w1', vendorId: 'v-2' })],
      [stock({ id: 'i1' })],
      [],
      1,
    );
    expect(checks.map((c) => c.watchId)).toEqual(['w1']);
    expect(capped).toBe(false);
    expect(orphanWatchIds).toEqual(['orphan']);
  });
});

describe('attemptPatch', () => {
  it('records a success with its cost and clears any earlier failure', () => {
    expect(attemptPatch({ ok: true, costMicros: 31_200 }, NOW)).toEqual({
      last_attempt_at: NOW,
      last_success_at: NOW,
      last_failure_reason: null,
      last_check_cost_micros: 31_200,
    });
  });

  it('records a failure without touching when it last succeeded', () => {
    expect(attemptPatch({ ok: false, reason: 'not_found', costMicros: 28_000 }, NOW)).toEqual({
      last_attempt_at: NOW,
      last_failure_reason: 'not_found',
      last_check_cost_micros: 28_000,
    });
  });

  it('keeps the last known cost when this check has none', () => {
    const patch = attemptPatch({ ok: false, reason: 'credit_exhausted', costMicros: null }, NOW);
    expect(patch).toEqual({ last_attempt_at: NOW, last_failure_reason: 'credit_exhausted' });
    expect('last_check_cost_micros' in patch).toBe(false);
  });
});

describe('WATCH_SCHEDULE_LINE', () => {
  it('says roughly when watched stores are checked, never an exact time', () => {
    // A run that hits its cap or time budget leaves pairs for the next week, so
    // a precise "next check" would over-promise.
    expect(WATCH_SCHEDULE_LINE).toBe('Watched stores are checked about once a week.');
  });

  it('matches the pricing sweep the cron actually runs: once a week', () => {
    // "minute hour * * weekday" — if vercel.json's schedule stops being weekly,
    // the line (and the six-day due rule) must change with it.
    expect(CRON_SCHEDULES['pricing-sweep']).toMatch(/^\d{1,2} \d{1,2} \* \* [0-6]$/);
  });
});

describe('estimateCheckCostMicros', () => {
  it('has no estimate before any check has been measured', () => {
    expect(estimateCheckCostMicros([])).toBeNull();
  });

  it('uses the first measured check as soon as there is one', () => {
    expect(estimateCheckCostMicros([30_000])).toBe(30_000);
  });

  it('is the median of the measured checks', () => {
    expect(estimateCheckCostMicros([40_000, 10_000, 30_000])).toBe(30_000);
    // Even count: the middle two averaged, to a whole micro-dollar.
    expect(estimateCheckCostMicros([30_000, 40_001])).toBe(35_001);
    expect(estimateCheckCostMicros([10_000, 20_001, 30_000, 90_000])).toBe(25_001);
  });

  it('ignores anything that is not a real cost', () => {
    expect(estimateCheckCostMicros([Number.NaN, -5])).toBeNull();
    expect(estimateCheckCostMicros([Number.NaN, 10_000, 20_000, 30_000])).toBe(20_000);
  });
});

describe('checkCostLine', () => {
  it('says what a check is when nothing has been measured yet', () => {
    expect(checkCostLine(null)).toBe(
      'Each store check is one AI price search, paid from your AI credit.',
    );
  });

  it('does not round a tiny cost down to nothing', () => {
    expect(checkCostLine(4_999)).toBe('Each store check uses less than $0.01 of your AI credit.');
  });

  it('states the measured cost in dollars', () => {
    expect(checkCostLine(5_000)).toBe('Each store check uses about $0.01 of your AI credit.');
    expect(checkCostLine(31_400)).toBe('Each store check uses about $0.03 of your AI credit.');
  });
});
