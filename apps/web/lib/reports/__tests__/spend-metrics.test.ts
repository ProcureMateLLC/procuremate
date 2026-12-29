import { describe, expect, it } from 'vitest';
import {
  formatSpendMoney,
  groupSpendAmounts,
  spendRequestSchema,
  spendWindow,
} from '../spend-metrics';

describe('exact scoped spend', () => {
  it('reconciles more than ten thousand rows without a float or row cap', () => {
    const rows = Array.from({ length: 10_501 }, () => ({
      currency: 'USD',
      exponent: 2,
      amountMinor: '99999999999999999999999999999999999999',
    }));
    expect(groupSpendAmounts(rows)).toEqual([
      {
        currency: 'USD',
        exponent: 2,
        amountMinor: (BigInt(rows[0]!.amountMinor) * 10501n).toString(),
      },
    ]);
  });
  it('keeps currency and precision groups separate and unknown amounts unknown', () => {
    expect(
      groupSpendAmounts([
        { currency: 'USD', exponent: 2, amountMinor: '12000' },
        { currency: 'USD', exponent: 2, amountMinor: '-2000' },
        { currency: 'JPY', exponent: 0, amountMinor: '120' },
        { currency: 'KWD', exponent: 3, amountMinor: null },
      ]),
    ).toEqual([
      { currency: 'JPY', exponent: 0, amountMinor: '120' },
      { currency: 'KWD', exponent: 3, amountMinor: null },
      { currency: 'USD', exponent: 2, amountMinor: '10000' },
    ]);
    expect(groupSpendAmounts([])).toEqual([]);
  });
  it('formats original exact decimals beyond the safe integer range', () => {
    expect(formatSpendMoney({ currency: 'KWD', exponent: 3, amountMinor: '-1005' })).toBe(
      'KWD -1.005',
    );
    expect(
      formatSpendMoney({ currency: 'JPY', exponent: 0, amountMinor: '9007199254740993' }),
    ).toBe('JPY 9,007,199,254,740,993');
    expect(formatSpendMoney({ currency: 'USD', exponent: 2, amountMinor: null })).toBe(
      'USD amount unknown',
    );
  });
  it('anchors calendar windows without month-end overflow or a UTC date guess', () => {
    expect(spendWindow(new Date('2026-03-01T00:30:00Z'), 'America/New_York')).toMatchObject({
      start: '2026-01-30',
      end: '2026-03-01',
      monthStart: '2025-09-01',
      previousStart: '2025-12-31',
    });
    expect(spendWindow(new Date('2026-07-31T14:00:00Z'), 'UTC').monthStart).toBe('2026-02-01');
  });
  it('rejects unbounded fields, invalid zones and non-half-open dates', () => {
    const valid = {
      start: '2026-01-01',
      end: '2026-02-01',
      timezone: 'UTC',
      dateBasis: 'purchase_business_date',
      amountBasis: 'gross',
    };
    expect(spendRequestSchema.parse(valid).currencyMode).toBe('group_original');
    for (const extra of [
      { end: valid.start },
      { timezone: 'Not/AZone' },
      { currencyMode: 'convert' },
      { pageSize: 501 },
      { arbitraryTenant: 'foreign' },
    ]) {
      expect(spendRequestSchema.safeParse({ ...valid, ...extra }).success).toBe(false);
    }
  });
});
