import { describe, it, expect } from 'vitest';
import { isWorkspaceLocked } from '@/lib/billing/check';

describe('isWorkspaceLocked', () => {
  it('active subscription is unlocked', () => {
    expect(
      isWorkspaceLocked({
        billing_status: 'active',
        trial_ends_at: new Date('2020-01-01').toISOString(),
      }),
    ).toBe(false);
  });

  it('trialing within trial window is unlocked', () => {
    const future = new Date(Date.now() + 5 * 24 * 3600_000).toISOString();
    expect(isWorkspaceLocked({ billing_status: 'trialing', trial_ends_at: future })).toBe(false);
  });

  it('trialing past expiry is locked', () => {
    const past = new Date(Date.now() - 1).toISOString();
    expect(isWorkspaceLocked({ billing_status: 'trialing', trial_ends_at: past })).toBe(true);
  });

  it('trialing past expiry WITH a card on file stays unlocked (webhook-lag grace)', () => {
    const past = new Date(Date.now() - 1).toISOString();
    expect(
      isWorkspaceLocked({
        billing_status: 'trialing',
        trial_ends_at: past,
        has_payment_method: true,
      }),
    ).toBe(false);
  });

  it('trialing with an unparseable trial date fails CLOSED (locked)', () => {
    expect(isWorkspaceLocked({ billing_status: 'trialing', trial_ends_at: '' })).toBe(true);
    expect(isWorkspaceLocked({ billing_status: 'trialing', trial_ends_at: 'not-a-date' })).toBe(
      true,
    );
  });

  it('past_due is locked', () => {
    expect(
      isWorkspaceLocked({ billing_status: 'past_due', trial_ends_at: new Date().toISOString() }),
    ).toBe(true);
  });

  it('canceled is locked', () => {
    expect(
      isWorkspaceLocked({ billing_status: 'canceled', trial_ends_at: new Date().toISOString() }),
    ).toBe(true);
  });

  it('locked is locked', () => {
    expect(
      isWorkspaceLocked({ billing_status: 'locked', trial_ends_at: new Date().toISOString() }),
    ).toBe(true);
  });
});
