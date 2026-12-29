import type { BillingStatus } from './status';

/**
 * Why the workspace is locked, in the user's terms. The paywall used to say
 * "Your free trial has ended" to every locked org — including paying customers
 * whose renewal card failed. Pure so the copy is unit-tested per status.
 */
export function lockedHeadline(status: BillingStatus): string {
  switch (status) {
    case 'past_due':
      return 'Your last payment didn’t go through.';
    case 'canceled':
      return 'Your subscription has ended.';
    default:
      return 'Your free trial has ended.';
  }
}
