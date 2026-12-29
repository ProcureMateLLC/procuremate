import type Stripe from 'stripe';
import { getStripe } from './client';

function hasReference(
  source: string | { id: string; deleted?: boolean | void } | null | undefined,
): boolean {
  return typeof source === 'string' ? source.length > 0 : Boolean(source?.id && !source.deleted);
}

/** Stripe's current default source is evidence; status and consent metadata are not. */
export async function hasSubscriptionPaymentSource(
  subscription: Stripe.Subscription,
): Promise<boolean> {
  if (
    hasReference(subscription.default_payment_method) ||
    hasReference(subscription.default_source)
  ) {
    return true;
  }
  const customerId =
    typeof subscription.customer === 'string' ? subscription.customer : subscription.customer.id;
  // Checkout may attach the default at customer level instead of the subscription.
  // Read it afresh; an expanded subscription snapshot can predate that attachment.
  const customer = await getStripe().customers.retrieve(customerId);
  return (
    !customer.deleted &&
    (hasReference(customer.invoice_settings?.default_payment_method) ||
      hasReference(customer.default_source))
  );
}
