import type Stripe from 'stripe';
import { getStripe } from './client';

export interface SavedCard {
  brand: string;
  last4: string;
  expMonth: number;
  expYear: number;
}

/**
 * The card currently on file for a customer — their default payment method, or
 * the most recent card if no default is set. Returns null when nothing is saved.
 *
 * Setup-mode checkout ("add a card") never shows the user what's on file, so we
 * surface it in Settings → Billing for clear "your card is saved" confirmation.
 */
export async function loadDefaultCard(customerId: string): Promise<SavedCard | null> {
  const stripe = getStripe();
  const customer = await stripe.customers.retrieve(customerId, {
    expand: ['invoice_settings.default_payment_method'],
  });
  if (customer.deleted) return null;

  let pm: Stripe.PaymentMethod | null = null;
  const def = customer.invoice_settings?.default_payment_method;
  if (def && typeof def !== 'string') {
    pm = def;
  } else {
    const list = await stripe.paymentMethods.list({ customer: customerId, type: 'card', limit: 1 });
    pm = list.data[0] ?? null;
  }

  if (!pm?.card) return null;
  return {
    brand: pm.card.brand,
    last4: pm.card.last4,
    expMonth: pm.card.exp_month,
    expYear: pm.card.exp_year,
  };
}
