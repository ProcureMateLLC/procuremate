import { describe, it, expect } from 'vitest';
import type { PriceContext } from '@procuremate/shared-types';
import { composeVerdictReason, type VerdictReasonInput } from '../verdict-reason';

function input(overrides: Partial<VerdictReasonInput> = {}): VerdictReasonInput {
  return {
    verdict: 'BUY_SOON',
    rule: 'buy_soon_threshold',
    itemName: 'Gloves',
    daysUntilStockout: 6,
    fastestVendorLeadDays: 2,
    estAnnualSavings: null,
    priceContext: null,
    suggestedVendor: 'CheaperCo',
    ...overrides,
  };
}

function pc(overrides: Partial<PriceContext> = {}): PriceContext {
  return {
    label: 'GOOD',
    current_landed: 8.5,
    baseline_landed: 9.6,
    delta_pct: -0.114,
    vendor_spread_pct: -0.05,
    sample_size: 9,
    baseline_source: 'history',
    ...overrides,
  };
}

describe('composeVerdictReason — baseline wording matches the price pill', () => {
  it('names the 90-day average for a history baseline', () => {
    expect(composeVerdictReason(input({ priceContext: pc() }))).toBe(
      'At your target level and 11% below your 90-day average. Buy soon.',
    );
  });

  it('says "what you last paid" for an invoice-fallback baseline (never claims a 90-day average)', () => {
    const reason = composeVerdictReason(
      input({ priceContext: pc({ baseline_source: 'invoice_fallback' }) }),
    );
    expect(reason).toBe('At your target level and 11% below what you last paid. Buy soon.');
    expect(reason).not.toMatch(/90-day/);
  });

  it('handles the above-baseline and in-line branches with the right baseline label', () => {
    expect(
      composeVerdictReason(
        input({
          rule: 'wait',
          verdict: 'WAIT',
          priceContext: pc({ delta_pct: 0.2, label: 'BAD', baseline_source: 'invoice_fallback' }),
        }),
      ),
    ).toBe('Stocked and 20% above what you last paid — no need to buy yet.');
    expect(
      composeVerdictReason(
        input({ rule: 'wait', verdict: 'WAIT', priceContext: pc({ delta_pct: 0 }) }),
      ),
    ).toBe('Stocked and in line with your 90-day average — no need to buy yet.');
  });

  it('omits the price clause entirely without a price context', () => {
    expect(composeVerdictReason(input())).toBe('At your target level. Buy soon.');
  });
});
