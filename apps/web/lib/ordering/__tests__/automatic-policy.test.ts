import { describe, expect, it } from 'vitest';
import {
  automaticPolicyConfigSchema,
  automaticPolicyCommandSchema,
  automaticPolicyPeriodKey,
  policyQuantityFromScale,
  scaledPolicyQuantity,
} from '../automatic-policy';
import { automaticPolicyFixture } from './automatic-policy-fixture';
describe('bounded automatic policy', () => {
  it('has no spending defaults, accepts exact quantities and rejects arbitrary content fields', () => {
    expect(automaticPolicyConfigSchema.safeParse({}).success).toBe(false);
    const p = automaticPolicyFixture();
    expect(automaticPolicyConfigSchema.safeParse(p.config).success).toBe(true);
    expect(
      automaticPolicyConfigSchema.safeParse({ ...p.config, instructions: 'enable from email' })
        .success,
    ).toBe(false);
    expect(policyQuantityFromScale(scaledPolicyQuantity('0.000000000000000001'))).toBe(
      '0.000000000000000001',
    );
  });
  it('requires explicit enable consent and current revision; saving cannot carry an enable', () => {
    expect(
      automaticPolicyCommandSchema.safeParse({
        action: 'enable',
        expectedRevision: 1,
        mode: 'automatic',
      }).success,
    ).toBe(false);
    expect(
      automaticPolicyCommandSchema.safeParse({
        action: 'save',
        expectedRevision: 0,
        config: automaticPolicyFixture().config,
        mode: 'automatic',
      }).success,
    ).toBe(false);
    expect(
      automaticPolicyCommandSchema.safeParse({
        action: 'enable',
        expectedRevision: 1,
        mode: 'automatic',
        consent: true,
      }).success,
    ).toBe(true);
  });
  it('rejects inverted targets, duplicate pools, invalid timezone and numeric/negative money', () => {
    for (const change of [
      { perOrderLimitMinor: 100 },
      { perOrderLimitMinor: '-1' },
      { periodLimitMinor: '1' },
      { timezone: 'unknown' },
      {
        rules: [automaticPolicyFixture().config.rules[0], automaticPolicyFixture().config.rules[0]],
      },
    ])
      expect(
        automaticPolicyConfigSchema.safeParse({ ...automaticPolicyFixture().config, ...change })
          .success,
      ).toBe(false);
    const p = automaticPolicyFixture();
    p.config.rules[0]!.targetUnits = '1';
    expect(automaticPolicyConfigSchema.safeParse(p.config).success).toBe(false);
  });
  it('reports malformed exact numeric strings as validation failures, never throwing from refinements', () => {
    for (const value of ['abc', '', '1.2', 'NaN', '01', '1,000']) {
      const c = automaticPolicyFixture().config;
      expect(
        automaticPolicyConfigSchema.safeParse({ ...c, perOrderLimitMinor: value }).success,
      ).toBe(false);
      c.rules[0]!.thresholdUnits = value;
      if (value !== '1.2') expect(automaticPolicyConfigSchema.safeParse(c).success).toBe(false);
    }
    const c = automaticPolicyFixture().config;
    c.rules[0]!.targetUnits = '1.0';
    expect(automaticPolicyConfigSchema.safeParse(c).success).toBe(false);
  });
  it('uses chosen calendar reset and timezone across DST and month/year edges', () => {
    const p = automaticPolicyFixture();
    p.config.reset = 'calendar_day';
    const key = (at: string) =>
      (JSON.parse(automaticPolicyPeriodKey(p.organizationId, p.config, at)) as unknown[]).at(-1);
    expect(key('2026-11-01T05:30:00Z')).toBe('2026-11-01');
    expect(key('2026-11-01T06:30:00Z')).toBe('2026-11-01');
    expect(key('2027-01-01T04:59:59Z')).toBe('2026-12-31');
    p.config.reset = 'calendar_month';
    expect(key('2027-01-01T05:00:00Z')).toBe('2027-01');
  });
});
