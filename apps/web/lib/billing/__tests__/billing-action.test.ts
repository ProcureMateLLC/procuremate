import { describe, it, expect } from 'vitest';
import { billingAction } from '../billing-action';
import type { BillingStatus } from '../status';

describe('billingAction — one primary action per billing state', () => {
  it.each<[BillingStatus, boolean, ReturnType<typeof billingAction>]>([
    ['active', true, { kind: 'portal', label: 'Manage subscription' }],
    ['active', false, { kind: 'portal', label: 'Manage subscription' }],
    // A trial user with a card must never be offered a SECOND checkout.
    ['trialing', true, { kind: 'portal', label: 'Manage billing' }],
    ['trialing', false, { kind: 'checkout', label: 'Add payment method', secondaryPortal: false }],
    ['past_due', true, { kind: 'portal', label: 'Update payment & reactivate' }],
    ['past_due', false, { kind: 'portal', label: 'Update payment & reactivate' }],
    [
      'canceled',
      true,
      { kind: 'checkout', label: 'Reactivate subscription', secondaryPortal: true },
    ],
    [
      'locked',
      false,
      { kind: 'checkout', label: 'Reactivate subscription', secondaryPortal: false },
    ],
  ])('%s, cardOnFile=%s', (status, cardOnFile, expected) => {
    expect(billingAction(status, cardOnFile)).toEqual(expected);
  });
});
