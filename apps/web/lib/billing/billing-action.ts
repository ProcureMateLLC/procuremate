import type { BillingStatus } from './status';

/**
 * The ONE primary billing action an admin sees on Settings → Billing, per state
 * (Alex-Stock rule — no menu of choices):
 *  - active, or trialing with a card already saved → the Stripe portal (update
 *    card, invoices, cancel). No second subscription is ever started.
 *  - trialing without a card → the checkout ("Add payment method").
 *  - past_due (including Stripe unpaid) → the portal to pay the existing invoice.
 *    Checkout refuses a second subscription while this balance remains open.
 *  - canceled / locked → checkout; the portal is also offered when a card is saved.
 *
 * Pure so the state machine is unit-tested; the pane only renders it.
 */
export type BillingAction =
  { kind: 'portal'; label: string } | { kind: 'checkout'; label: string; secondaryPortal: boolean };

export function billingAction(status: BillingStatus, cardOnFile: boolean): BillingAction {
  if (status === 'active') return { kind: 'portal', label: 'Manage subscription' };
  if (status === 'trialing' && cardOnFile) return { kind: 'portal', label: 'Manage billing' };
  if (status === 'past_due') return { kind: 'portal', label: 'Update payment & reactivate' };
  const label = status === 'trialing' ? 'Add payment method' : 'Reactivate subscription';
  return { kind: 'checkout', label, secondaryPortal: cardOnFile };
}
