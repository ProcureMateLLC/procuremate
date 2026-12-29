import { describe, expect, it } from 'vitest';
import { spendScopeFromSearch, spendScopeHref } from '../spend-scope';
const now = new Date('2026-10-25T12:00:00Z');
const product = '10000000-0000-4000-8000-000000000001';
describe('spend URL scope', () => {
  it('uses 30 calendar days and explicit defaults without guessing buyer', () => {
    expect(spendScopeFromSearch({}, now)).toMatchObject({
      start: '2026-09-26',
      end: '2026-10-26',
      timezone: 'UTC',
      filters: { buyerScope: 'all', buyerId: null },
    });
  });
  it('round trips product links, date-only DST days and all selected dimensions', () => {
    const scope = spendScopeFromSearch(
      {
        period: 'custom',
        start: '2026-03-08',
        end: '2026-03-08',
        timezone: 'America/New_York',
        supplier: 'Fixture Supply',
        buyer: 'team',
        basis: 'merchandise_net',
        category: 'Cables',
      },
      now,
    );
    const link = new URL(spendScopeHref(scope, product), 'https://fixture');
    expect(spendScopeFromSearch(Object.fromEntries(link.searchParams), now)).toEqual({
      ...scope,
      filters: { ...scope.filters, productIds: [product] },
    });
    expect(scope.end).toBe('2026-03-09');
  });
  it.each([
    { period: 'custom', start: '2026-03-10', end: '2026-03-08' },
    { period: 'custom', start: '2026-03-01', end: '2026-02-30' },
    { product: 'forged' },
    { buyer: 'forged' },
    { supplier: ['one', 'two'] },
    { organizationId: 'foreign' },
    { timezone: 'unknown' },
  ])('rejects invalid filters rather than returning unfiltered totals: %j', (input) => {
    expect(() => spendScopeFromSearch(input, now)).toThrow();
  });
});
