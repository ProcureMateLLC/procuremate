import {
  spendReportFixture,
  goldenSpendFacts,
  spendFactFixture,
} from '@/tests/fixtures/spend-metrics';
import { describe, it, expect } from 'vitest';
import { analyzeConsumption } from '@/lib/buy-agent/consumption-coverage';
import {
  fmtCompactMoney,
  fmtCount,
  pctDelta,
  trendOf,
  buildReportCards,
  buildHubSummary,
  type HubInput,
} from '../hub';

function baseInput(): HubInput {
  return {
    usage: {
      monthlyUnits: [800, 900, 850, 1000, 1100, 1240],
      units30d: 1240,
      prevUnits30d: 1100,
      items: [
        { name: 'Exam gloves', units: 900, prevUnits: 300 }, // 3× — the standout
        { name: 'Wipes', units: 280, prevUnits: 260 },
        { name: 'Towels', units: 60, prevUnits: 540 },
      ],
    },
    savings: {
      totalAnnual: 4300,
      monthly: [200, 600, 500, 900, 1100, 1000],
      lastMonthAdded: 900,
    },
    spend: spendReportFixture(goldenSpendFacts),
    suppliers: { swapsFound: 2 },
  };
}

it('qualifies an unverified period without implying a trend or observed zero', () => {
  const input = baseInput();
  input.usage.coverage = analyzeConsumption([]);
  input.usage.comparablePeriods = false;
  const card = buildReportCards(input).find((c) => c.key === 'usage')!;
  expect(card.deltaLabel).toBeNull();
  expect(card.takeaway).toContain('not observed zero');
  expect(buildHubSummary(input)).not.toMatch(/suddenly|faster|ordinary|steady/);
});

describe('fmtCompactMoney', () => {
  it('formats thousands and millions compactly', () => {
    expect(fmtCompactMoney(4300)).toBe('$4.3k');
    expect(fmtCompactMoney(12400)).toBe('$12.4k');
    expect(fmtCompactMoney(950)).toBe('$950');
    expect(fmtCompactMoney(2_300_000)).toBe('$2.3M');
    expect(fmtCompactMoney(0)).toBe('$0');
  });
});

describe('fmtCount', () => {
  it('adds thousands separators', () => {
    expect(fmtCount(1240)).toBe('1,240');
    expect(fmtCount(0)).toBe('0');
  });
});

describe('pctDelta', () => {
  it('returns rounded percent change', () => {
    expect(pctDelta(110, 100)).toBe(10);
    expect(pctDelta(90, 100)).toBe(-10);
  });
  it('returns null when prior is zero (no baseline)', () => {
    expect(pctDelta(50, 0)).toBeNull();
  });
});

describe('trendOf', () => {
  it('treats small swings and null as flat', () => {
    expect(trendOf(null)).toBe('flat');
    expect(trendOf(1)).toBe('flat');
    expect(trendOf(-1)).toBe('flat');
  });
  it('maps direction past the dead zone', () => {
    expect(trendOf(12)).toBe('up');
    expect(trendOf(-12)).toBe('down');
  });
});

describe('buildReportCards', () => {
  it('returns the four report cards in order', () => {
    const cards = buildReportCards(baseInput());
    expect(cards.map((c) => c.key)).toEqual(['usage', 'savings', 'spend', 'suppliers']);
  });

  it('builds the usage card with metric, trend and a topic takeaway', () => {
    const c = buildReportCards(baseInput())[0]!;
    expect(c.metric).toBe('1,240');
    expect(c.unit).toBe('units');
    expect(c.trend).toBe('up');
    expect(c.takeaway).toContain('Exam gloves');
    expect(c.href).toBe('/reports/usage');
  });

  it('builds the savings card from real (invoice-grounded) savings', () => {
    const c = buildReportCards(baseInput())[1]!;
    expect(c.metric).toBe('$4.3k');
    // The same figure the Savings page labels 'saved · last 12 months' and
    // Argus reads as money already saved — never a yearly rate.
    expect(c.takeaway).toBe('Verified from your invoices — $4.3k saved in the last 12 months.');
    expect(c.accent).toBe('teal');
  });

  it('savings card reads honestly when no real savings exist yet', () => {
    const input = baseInput();
    input.savings = { totalAnnual: 0, monthly: [], lastMonthAdded: 0 };
    const c = buildReportCards(input)[1]!;
    expect(c.metric).toBe('$0');
    expect(c.deltaLabel).toBeNull();
    expect(c.takeaway).toMatch(/none yet/i);
  });

  it('counts canonical suppliers without combining currency shares', () => {
    const c = buildReportCards(baseInput())[3]!;
    expect(c.metric).toBe('2');
    expect(c.takeaway).toContain('Original currencies stay separate');
    expect(c.spark).toEqual([]);
  });
  it('shows the exact canonical amount and qualified coverage', () => {
    const c = buildReportCards(baseInput())[2]!;
    expect(c.metric).toBe('USD 500.00');
    expect(c.takeaway).toContain('source coverage is not yet certified');
  });
  it('does not turn mixed currency into a combined amount or trend', () => {
    const input = baseInput();
    input.spend = spendReportFixture([
      ...goldenSpendFacts,
      spendFactFixture({
        id: '10000000-0000-4000-8000-000000000004',
        currency: 'JPY',
        exponent: 0,
      }),
    ]);
    const c = buildReportCards(input)[2]!;
    expect(c.metric).toBe('2 currencies');
    expect(c.spark).toEqual([]);
    expect(c.deltaLabel).toBeNull();
  });

  it('shows honest empty takeaways with no data', () => {
    const empty: HubInput = {
      usage: { monthlyUnits: [], units30d: 0, prevUnits30d: 0, items: [] },
      savings: { totalAnnual: 0, monthly: [], lastMonthAdded: 0 },
      spend: spendReportFixture(),
      suppliers: { swapsFound: 0 },
    };
    const cards = buildReportCards(empty);
    expect(cards[0]!.takeaway).toMatch(/no consumption/i);
    expect(cards[1]!.takeaway).toMatch(/none yet/i);
    expect(cards[2]!.metric).toBe('No verified facts');
    expect(cards[3]!.metric).toBe('0');
  });
});

describe('buildHubSummary', () => {
  it('calls out the item being used faster than its own normal', () => {
    const s = buildHubSummary(baseInput());
    // Exam gloves jumped 300 → 900; that's the standout, not the biggest pile.
    expect(s).toContain('Exam gloves');
    expect(s).toContain('900');
    expect(s).toContain('300');
    expect(s).toMatch(/faster than usual/i);
  });

  it('flags an item that is brand-new this period', () => {
    const input = baseInput();
    input.usage.items = [{ name: 'Bed frames', units: 160, prevUnits: 0 }];
    const s = buildHubSummary(input);
    expect(s).toContain('Bed frames');
    expect(s).toMatch(/suddenly/i);
    expect(s).toMatch(/none before/i);
  });

  it('stays calm when nothing stands out', () => {
    const input = baseInput();
    input.usage.items = [
      { name: 'Wipes', units: 280, prevUnits: 270 },
      { name: 'Towels', units: 120, prevUnits: 130 },
    ];
    const s = buildHubSummary(input);
    expect(s).toMatch(/nothing out of the ordinary/i);
    expect(s).toContain('1,240 units');
  });

  it('falls back gracefully with no usage', () => {
    const empty: HubInput = {
      usage: { monthlyUnits: [], units30d: 0, prevUnits30d: 0, items: [] },
      savings: { totalAnnual: 0, monthly: [], lastMonthAdded: 0 },
      spend: spendReportFixture(),
      suppliers: { swapsFound: 0 },
    };
    expect(buildHubSummary(empty)).toMatch(/lights up/i);
  });
});
