import { describe, it, expect } from 'vitest';
import type Stripe from 'stripe';
import { isRecoverableSubscriptionStatus, pickRecoverableSubscription } from '../recover-checkout';

function sub(id: string, status: Stripe.Subscription.Status, created: number): Stripe.Subscription {
  return { id, status, created } as Stripe.Subscription;
}

describe('isRecoverableSubscriptionStatus', () => {
  it.each(['active', 'trialing'] as const)('treats %s as recoverable', (status) => {
    expect(isRecoverableSubscriptionStatus(status)).toBe(true);
  });

  it.each(['canceled', 'incomplete_expired', 'past_due', 'unpaid', 'paused'] as const)(
    'treats %s as dead',
    (status) => {
      expect(isRecoverableSubscriptionStatus(status)).toBe(false);
    },
  );

  it('refuses `incomplete` so an unsettled payment never unlocks a workspace', () => {
    expect(isRecoverableSubscriptionStatus('incomplete')).toBe(false);
  });
});

describe('pickRecoverableSubscription', () => {
  it('returns null when the customer has nothing', () => {
    expect(pickRecoverableSubscription([])).toBeNull();
  });

  it('returns null when every subscription is dead', () => {
    expect(
      pickRecoverableSubscription([sub('a', 'canceled', 10), sub('b', 'incomplete_expired', 20)]),
    ).toBeNull();
  });

  it('returns null when the only subscription is still unsettled', () => {
    expect(pickRecoverableSubscription([sub('a', 'incomplete', 10)])).toBeNull();
  });

  it('picks the single live subscription', () => {
    expect(pickRecoverableSubscription([sub('a', 'active', 10)])?.id).toBe('a');
  });

  it('picks the newest live subscription, ignoring dead ones', () => {
    const picked = pickRecoverableSubscription([
      sub('old', 'active', 100),
      sub('dead', 'canceled', 300),
      sub('new', 'trialing', 200),
    ]);
    expect(picked?.id).toBe('new');
  });

  it('breaks same-second ties by id regardless of list order', () => {
    const subs = [sub('sub_a', 'active', 200), sub('sub_z', 'trialing', 200)];
    expect(pickRecoverableSubscription(subs)?.id).toBe('sub_z');
    expect(pickRecoverableSubscription([...subs].reverse())?.id).toBe('sub_z');
  });

  it('is order-independent', () => {
    const subs = [sub('new', 'active', 200), sub('old', 'active', 100)];
    expect(pickRecoverableSubscription(subs)?.id).toBe('new');
    expect(pickRecoverableSubscription([...subs].reverse())?.id).toBe('new');
  });
});
