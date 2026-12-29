import { describe, it, expect } from 'vitest';
import { mapStripeStatusToBilling, subscriptionRowFromStripe } from '../subscription-sync';

describe('mapStripeStatusToBilling', () => {
  it('maps every Stripe status to one of our five, defaulting unknowns to locked', () => {
    expect(mapStripeStatusToBilling('active')).toBe('active');
    expect(mapStripeStatusToBilling('trialing')).toBe('trialing');
    expect(mapStripeStatusToBilling('past_due')).toBe('past_due');
    expect(mapStripeStatusToBilling('unpaid')).toBe('past_due');
    expect(mapStripeStatusToBilling('canceled')).toBe('canceled');
    expect(mapStripeStatusToBilling('incomplete_expired')).toBe('canceled');
    expect(mapStripeStatusToBilling('paused')).toBe('locked');
    expect(mapStripeStatusToBilling('incomplete')).toBe('locked');
    // A status Stripe adds later must fail CLOSED, not leak an unlocked workspace.
    expect(mapStripeStatusToBilling('something_new')).toBe('locked');
  });
});

describe('subscriptionRowFromStripe', () => {
  it('reads the billing period from the first item (where Stripe moved it) and stamps updated_at', () => {
    const row = subscriptionRowFromStripe(
      {
        id: 'sub_1',
        status: 'trialing',
        cancel_at_period_end: true,
        items: {
          data: [{ current_period_start: 1_700_000_000, current_period_end: 1_702_592_000 }],
        },
      } as never,
      'org_1',
    );
    expect(row).toMatchObject({
      organization_id: 'org_1',
      stripe_subscription_id: 'sub_1',
      status: 'trialing',
      cancel_at_period_end: true,
      current_period_start: '2023-11-14T22:13:20.000Z',
      current_period_end: '2023-12-14T22:13:20.000Z',
    });
    expect(typeof row.updated_at).toBe('string');
  });

  it('tolerates a subscription with no items (period fields null, never a crash)', () => {
    const row = subscriptionRowFromStripe(
      {
        id: 'sub_1',
        status: 'canceled',
        cancel_at_period_end: false,
        items: { data: [] },
      } as never,
      'org_1',
    );
    expect(row.current_period_start).toBeNull();
    expect(row.current_period_end).toBeNull();
  });
});
