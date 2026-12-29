import { describe, it, expect } from 'vitest';
import { resolveVerdict, defaultSubstituteTier, type VerdictInput } from '../verdict';

function input(overrides: Partial<VerdictInput> = {}): VerdictInput {
  return {
    conflictFrozen: false,
    hasUnresolvedVisionFlag: false,
    hasValidPricing: true,
    daysUntilStockout: null,
    fastestVendorLeadDays: 3,
    safetyBufferDays: 2,
    kind: 'exact_match',
    substituteTier: 'EXACT',
    estAnnualSavings: 100,
    atOrBelowThreshold: false,
    priceLabel: 'FAIR',
    opportunisticEnabled: false,
    ...overrides,
  };
}

describe('resolveVerdict — Hard Limit guards always win', () => {
  it('guard 1a: conflict-frozen count → MANUAL_REVIEW_REQUIRED', () => {
    const r = resolveVerdict(input({ conflictFrozen: true, daysUntilStockout: 1 }));
    expect(r.verdict).toBe('MANUAL_REVIEW_REQUIRED');
    expect(r.rule).toBe('conflict_frozen');
  });

  it('guard 1b: unresolved vision flag → MANUAL_REVIEW_REQUIRED', () => {
    const r = resolveVerdict(input({ hasUnresolvedVisionFlag: true, daysUntilStockout: 1 }));
    expect(r.verdict).toBe('MANUAL_REVIEW_REQUIRED');
    expect(r.rule).toBe('vision_flag');
  });

  it('guard 2a: no valid pricing → MANUAL_REVIEW_REQUIRED', () => {
    const r = resolveVerdict(input({ hasValidPricing: false }));
    expect(r.verdict).toBe('MANUAL_REVIEW_REQUIRED');
    expect(r.rule).toBe('no_pricing');
  });

  it('guard 2b: no vendor can deliver before stockout → MANUAL_REVIEW_REQUIRED', () => {
    // Runs out in 2 days, fastest vendor lead is 3 days — cannot arrive in time.
    const r = resolveVerdict(input({ daysUntilStockout: 2, fastestVendorLeadDays: 3 }));
    expect(r.verdict).toBe('MANUAL_REVIEW_REQUIRED');
    expect(r.rule).toBe('cannot_deliver');
  });

  it('guard 2b: unknown lead time with imminent stockout → MANUAL_REVIEW_REQUIRED', () => {
    const r = resolveVerdict(input({ daysUntilStockout: 5, fastestVendorLeadDays: null }));
    expect(r.verdict).toBe('MANUAL_REVIEW_REQUIRED');
    expect(r.rule).toBe('cannot_deliver');
  });
});

describe('resolveVerdict — rule table (first match wins)', () => {
  it('rule 3: imminent but deliverable → BUY_NOW', () => {
    // Runs out in 4 days, lead 3 + buffer 2 = 5 → within window, can deliver (3 < 4).
    const r = resolveVerdict(input({ daysUntilStockout: 4, fastestVendorLeadDays: 3 }));
    expect(r.verdict).toBe('BUY_NOW');
    expect(r.rule).toBe('buy_now');
  });

  it('rule 4: equivalent + APPROVED + savings → SUBSTITUTE_RECOMMENDED', () => {
    const r = resolveVerdict(
      input({ kind: 'equivalent', substituteTier: 'APPROVED', estAnnualSavings: 50 }),
    );
    expect(r.verdict).toBe('SUBSTITUTE_RECOMMENDED');
    expect(r.rule).toBe('substitute');
  });

  it('substitute hard limit: a RISKY tier is NEVER the action', () => {
    const r = resolveVerdict(
      input({ kind: 'equivalent', substituteTier: 'RISKY', estAnnualSavings: 999 }),
    );
    expect(r.verdict).not.toBe('SUBSTITUTE_RECOMMENDED');
    // Falls through to WAIT (not at threshold, not opportunistic).
    expect(r.verdict).toBe('WAIT');
  });

  it('rule 4 requires cost justification: equivalent with no savings does not substitute', () => {
    const r = resolveVerdict(
      input({ kind: 'equivalent', substituteTier: 'APPROVED', estAnnualSavings: 0 }),
    );
    expect(r.verdict).not.toBe('SUBSTITUTE_RECOMMENDED');
  });

  it('rule 5: at/below reorder threshold → BUY_SOON', () => {
    const r = resolveVerdict(input({ atOrBelowThreshold: true }));
    expect(r.verdict).toBe('BUY_SOON');
    expect(r.rule).toBe('buy_soon_threshold');
  });

  it('rule 6: opportunistic GOOD price (flag ON) → BUY_SOON opportunistic', () => {
    const r = resolveVerdict(
      input({ atOrBelowThreshold: false, priceLabel: 'GOOD', opportunisticEnabled: true }),
    );
    expect(r.verdict).toBe('BUY_SOON');
    expect(r.rule).toBe('buy_soon_opportunistic');
    expect(r.isOpportunistic).toBe(true);
  });

  it('rule 6 is gated: GOOD price with flag OFF → WAIT (no opportunistic row)', () => {
    const r = resolveVerdict(
      input({ atOrBelowThreshold: false, priceLabel: 'GOOD', opportunisticEnabled: false }),
    );
    expect(r.verdict).toBe('WAIT');
    expect(r.isOpportunistic).toBe(false);
  });

  it('rule 7: none of the above → WAIT', () => {
    const r = resolveVerdict(input());
    expect(r.verdict).toBe('WAIT');
    expect(r.rule).toBe('wait');
  });
});

describe('defaultSubstituteTier', () => {
  it('maps equivalent → APPROVED, same-product → EXACT', () => {
    expect(defaultSubstituteTier('equivalent')).toBe('APPROVED');
    expect(defaultSubstituteTier('exact_match')).toBe('EXACT');
    expect(defaultSubstituteTier('pack_size')).toBe('EXACT');
  });
});
