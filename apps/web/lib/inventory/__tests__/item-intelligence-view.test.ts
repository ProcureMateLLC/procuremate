import { describe, expect, it } from 'vitest';
import { cableIntelligence } from '@/tests/fixtures/item-intelligence';
import { formatSpendMoney } from '@/lib/reports/spend-metrics';
import { stockAuthorityFixture } from '@/tests/fixtures/stock-authority';
import {
  describeItemIntelligence,
  itemIntelligenceUnavailableView,
} from '../item-intelligence-view';

describe('shared item evidence presentation', () => {
  it('sends a paused source-controlled count to reconciliation, not a generic count write', () => {
    const answer = cableIntelligence();
    answer.stock.authority = {
      version: 'stock-authority-v1',
      items: [
        {
          ...stockAuthorityFixture({ state: 'paused' }),
          reasons: ['authority_paused'],
          needsVerification: true,
        },
      ],
    };
    answer.stock.authorityStatus = 'partial';
    answer.stock.onHand = null;
    answer.reorder.nextAction = 'verify_count';
    const view = describeItemIntelligence(answer);
    expect(view.detail).toContain('reconcile the complete count in Purchasing settings');
    expect(view.when).toBeNull();
    expect(view.rows.find((r) => r.label === 'Stock sources')?.value).toContain('need review');
    expect(view.rows.find((r) => r.label === 'Last source processing')?.value).toContain(
      'No current',
    );
  });
  it('keeps the golden cable spend, stock and timing in the same explicit scope', () => {
    const answer = cableIntelligence();
    const view = describeItemIntelligence(answer, () => 'cables');
    expect(view.headline).toBe('Order in 3 days');
    expect(answer.reorder.orderBy).toBe('2026-10-28T12:00:00.000Z');
    expect(view.rows).toEqual(
      expect.arrayContaining([
        { label: 'On hand in this building', value: '20 cables' },
        { label: 'Verified purchase spend', value: 'USD 1,000.00' },
        { label: 'Suggested quantity', value: '40 cables' },
        { label: 'Purchase period', value: '2026-10-01 to 2026-11-01 (end excluded; UTC)' },
      ]),
    );
    expect(view.rows.find((r) => r.label === 'Verified purchase spend')?.value).toBe(
      answer.purchase.spend!.map(formatSpendMoney).join(' · '),
    );
    expect(view.rows.find((r) => r.label === 'Purchase coverage')?.value).toContain(
      'source coverage unknown',
    );
  });
  it('keeps exact money above the JavaScript integer limit and currencies separate', () => {
    const answer = cableIntelligence();
    answer.purchase.spend = [
      { ...answer.purchase.spend![0]!, amountMinor: '9007199254740993' },
      { ...answer.purchase.spend![0]!, currency: 'JPY', exponent: 0, amountMinor: '-25' },
    ];
    expect(
      describeItemIntelligence(answer).rows.find((r) => r.label === 'Verified purchase spend')
        ?.value,
    ).toBe('USD 90,071,992,547,409.93 · JPY -25');
  });
  it.each(['restricted', 'unavailable', 'not_requested'] as const)(
    'qualifies %s spend without a fabricated zero',
    (status) => {
      const answer = cableIntelligence();
      answer.purchase = {
        ...answer.purchase,
        status,
        spend: null,
        quantity: null,
        lastPrice: null,
        coverage: null,
      };
      const view = describeItemIntelligence(answer);
      expect(view.rows.find((r) => r.label === 'Verified purchase spend')?.value).not.toMatch(
        /0[.,]00|No verified/,
      );
      expect(view.rows.some((r) => r.label === 'Last recorded purchase price')).toBe(false);
    },
  );
  it('does not leak stale date, zero or buy quantity when count verification fails', () => {
    const answer = cableIntelligence();
    answer.stock.onHand = null;
    answer.reorder.nextAction = 'verify_count';
    answer.reorder.orderBy = null;
    const view = describeItemIntelligence(answer);
    expect(view.when).toBeNull();
    expect(view.orderToday).toBe(false);
    expect(view.rows.find((r) => r.label === 'On hand in this building')?.value).toContain(
      'Not verified',
    );
    expect(view.rows.some((r) => r.label === 'Suggested quantity')).toBe(false);
  });
  it('preserves move-first with purchase evidence even though no order plan exists', () => {
    const answer = cableIntelligence();
    answer.reorder = {
      ...answer.reorder,
      action: 'move',
      nextAction: 'move_stock',
      plan: null,
      orderBy: null,
    };
    const view = describeItemIntelligence(answer);
    expect(view.headline).toBe('Move stock first');
    expect(view.rows.find((r) => r.label === 'Verified purchase spend')?.value).toBe(
      'USD 1,000.00',
    );
    expect(view.orderToday).toBe(false);
  });
  it('renders failed reads explicitly without totals or dates', () => {
    const view = itemIntelligenceUnavailableView();
    expect(view.headline).toBe('Item evidence unavailable');
    expect(view.detail).toContain('Reload to retry');
    expect(view.rows).toEqual([]);
    expect(view.when).toBeNull();
  });
});
