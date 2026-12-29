import { describe, it, expect } from 'vitest';
import {
  BILLING_PLANS,
  CAMERA_AI_CREDIT_MICROS,
  includedAiMicros,
  monthlyPlanUsd,
  formatUsd,
} from '@/lib/billing/pricing';
describe('PM-393 pricing', () => {
  it('prices organizations independently of buildings, rooms and seats', () => {
    expect(monthlyPlanUsd('starter')).toBe(250);
    expect(monthlyPlanUsd('pro')).toBe(500);
    expect(BILLING_PLANS.pro.includedCameras).toBe(1);
    expect(BILLING_PLANS.starter.aiIncludedMicros).toBe(10_000_000);
    expect(BILLING_PLANS.pro.aiIncludedMicros).toBe(30_000_000);
  });
  it('charges only for explicitly purchased additional Pro cameras', () => {
    expect(monthlyPlanUsd('pro', 3)).toBe(800);
    expect(() => monthlyPlanUsd('starter', 1)).toThrow();
    for (const quantity of [-1, 0.5, NaN, Infinity])
      expect(() => monthlyPlanUsd('pro', quantity)).toThrow();
  });
  it('formats USD', () => {
    expect(formatUsd(1230)).toBe('$1,230');
  });
});

describe('monthly AI credit quoted for paid camera slots', () => {
  it('quotes $60 for each invoiced slot, including the one in paid Pro', () => {
    expect(CAMERA_AI_CREDIT_MICROS).toBe(60_000_000);
    expect(includedAiMicros('starter')).toBe(10_000_000);
    expect(includedAiMicros('pro')).toBe(90_000_000);
    expect(includedAiMicros('pro', 1)).toBe(150_000_000);
    expect(includedAiMicros('pro', 2)).toBe(210_000_000);
    expect(includedAiMicros('pro', 200)).toBe(12_090_000_000);
    expect(includedAiMicros('pro', 999)).toBe(60_030_000_000);
  });

  it.each([-1, 0.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects an invalid extra-camera count of %s',
    (quantity) => {
      expect(() => includedAiMicros('pro', quantity)).toThrow(/nonnegative whole number/);
      expect(() => includedAiMicros('starter', quantity)).toThrow(/nonnegative whole number/);
    },
  );

  it('does not give Starter paid-camera credit', () => {
    expect(() => includedAiMicros('starter', 1)).toThrow(/Choose Pro/);
  });

  it('refuses totals that no longer fit exact integer micro-dollar arithmetic', () => {
    const largestExtraCount = Number(
      (BigInt(Number.MAX_SAFE_INTEGER) - 30_000_000n) / 60_000_000n - 1n,
    );
    const exactTotal = 30_000_000n + (1n + BigInt(largestExtraCount)) * 60_000_000n;
    expect(includedAiMicros('pro', largestExtraCount)).toBe(Number(exactTotal));
    expect(() => includedAiMicros('pro', largestExtraCount + 1)).toThrow(/safe integer/);
    expect(() => includedAiMicros('pro', Number.MAX_SAFE_INTEGER)).toThrow(/safe integer/);
  });
});
