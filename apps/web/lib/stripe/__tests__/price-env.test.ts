import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const loggerError = vi.fn();
vi.mock('@/lib/logger', () => ({
  logger: { error: (...a: unknown[]) => loggerError(...a), warn: vi.fn(), info: vi.fn() },
}));

import { STRIPE_PRICES } from '../client';

/**
 * The rest of the Stripe suite mocks `STRIPE_PRICES` wholesale, so nothing
 * exercised the env read itself — which is exactly how PM-426 reached production.
 * These go through the real accessor.
 */
describe('STRIPE_PRICES env reads', () => {
  const original = { ...process.env };

  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    process.env = { ...original };
  });

  it('returns a clean Price id untouched and logs nothing', () => {
    process.env.STRIPE_PRICE_STARTER = 'price_1ExampleExampleExample00';
    expect(STRIPE_PRICES.starter()).toBe('price_1ExampleExampleExample00');
    expect(loggerError).not.toHaveBeenCalled();
  });

  it('reads through the PM-426 value and reports the misconfiguration', () => {
    process.env.STRIPE_PRICE_CAMERA = 'STRIPE_PRICE_CAMERA=price_1ExampleExampleExample00';
    // Self-heals, so a paying customer is not dead-ended by a paste error…
    expect(STRIPE_PRICES.camera()).toBe('price_1ExampleExampleExample00');
    // …but it is still wrong, and someone has to fix Vercel.
    expect(loggerError).toHaveBeenCalledWith(
      expect.stringMatching(/needed normalising/),
      expect.objectContaining({ name: 'STRIPE_PRICE_CAMERA' }),
    );
  });

  it('throws when the value is not a Price id at all', () => {
    process.env.STRIPE_PRICE_STARTER = 'prod_ABC123';
    expect(() => STRIPE_PRICES.starter()).toThrow(/not a valid Stripe Price id/);
  });

  it('never leaks the raw value into the thrown message', () => {
    process.env.STRIPE_PRICE_STARTER = 'sk_live_totally_not_a_price';
    expect(() => STRIPE_PRICES.starter()).toThrow(
      expect.objectContaining({
        message: expect.not.stringContaining('sk_live'),
      }),
    );
  });

  it('still throws a plain not-set error when unset', () => {
    delete process.env.STRIPE_PRICE_STARTER;
    expect(() => STRIPE_PRICES.starter()).toThrow(/is not set/);
  });
});
