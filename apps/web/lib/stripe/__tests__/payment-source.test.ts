import type Stripe from 'stripe';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ retrieve: vi.fn() }));
vi.mock('../client', () => ({ getStripe: () => ({ customers: { retrieve: h.retrieve } }) }));
import { hasSubscriptionPaymentSource } from '../payment-source';

function subscription(overrides: Partial<Stripe.Subscription> = {}) {
  return {
    customer: 'cus_1',
    default_payment_method: null,
    default_source: null,
    ...overrides,
  } as Stripe.Subscription;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.retrieve.mockResolvedValue({
    id: 'cus_1',
    invoice_settings: { default_payment_method: null },
    default_source: null,
  });
});

describe('Stripe payment-source evidence', () => {
  it('never treats renewal consent or subscription status as a payment method', async () => {
    expect(
      await hasSubscriptionPaymentSource(
        subscription({
          status: 'trialing',
          metadata: { auto_renewal_consent_version: '2026-09-13' },
        }),
      ),
    ).toBe(false);
    expect(await hasSubscriptionPaymentSource(subscription({ status: 'active' }))).toBe(false);
  });

  it.each([{ default_payment_method: 'pm_1' }, { default_source: 'card_1' }])(
    'accepts a subscription default: %o',
    async (source) => {
      expect(await hasSubscriptionPaymentSource(subscription(source))).toBe(true);
      expect(h.retrieve).not.toHaveBeenCalled();
    },
  );

  it.each([
    { invoice_settings: { default_payment_method: 'pm_customer' } },
    { default_source: 'card_customer' },
  ])('preserves Checkout sources attached at customer level: %o', async (source) => {
    h.retrieve.mockResolvedValue({ id: 'cus_1', ...source });
    expect(await hasSubscriptionPaymentSource(subscription())).toBe(true);
    expect(h.retrieve).toHaveBeenCalledWith('cus_1');
  });

  it('rejects a deleted customer and does not hide a failed Stripe read', async () => {
    h.retrieve.mockResolvedValueOnce({ id: 'cus_1', deleted: true });
    expect(await hasSubscriptionPaymentSource(subscription())).toBe(false);
    h.retrieve.mockRejectedValueOnce(new Error('Stripe unavailable'));
    await expect(hasSubscriptionPaymentSource(subscription())).rejects.toThrow(
      'Stripe unavailable',
    );
  });
});
