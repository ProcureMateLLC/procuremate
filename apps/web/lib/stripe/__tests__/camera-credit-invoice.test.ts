import { describe, expect, it } from 'vitest';
import type Stripe from 'stripe';
import { cameraCreditFromInvoice } from '../camera-credit-invoice';

const prices = { starter: 'price_starter', pro: 'price_pro', camera: 'price_camera' };
const start = 1_790_000_000;
const end = start + 30 * 86_400;
const now = start + 10 * 86_400;

function line(
  price: string,
  quantity: number,
  changes: Partial<Stripe.InvoiceLineItem> = {},
): Stripe.InvoiceLineItem {
  return {
    id: `il_${price}`,
    amount: quantity * (price === prices.camera ? 10_000 : 50_000),
    currency: 'usd',
    quantity,
    period: { start, end },
    pricing: { type: 'price_details', price_details: { price } },
    parent: {
      type: 'subscription_item_details',
      subscription_item_details: { subscription: 'sub_1', proration: false },
    },
    ...changes,
  } as Stripe.InvoiceLineItem;
}

function invoice(changes: Partial<Stripe.Invoice> = {}): Stripe.Invoice {
  return {
    id: 'in_1',
    status: 'paid',
    currency: 'usd',
    customer: 'cus_1',
    parent: { type: 'subscription_details', subscription_details: { subscription: 'sub_1' } },
    billing_reason: 'subscription_cycle',
    amount_paid: 0, // A discount/customer balance can settle a genuine recurring invoice.
    ...changes,
  } as Stripe.Invoice;
}

function subscription(changes: Partial<Stripe.Subscription> = {}): Stripe.Subscription {
  return {
    id: 'sub_1',
    customer: 'cus_1',
    status: 'active',
    trial_end: start - 1,
    items: {
      data: [
        { current_period_start: start, current_period_end: end, price: { id: prices.pro } },
        { quantity: 999, price: { id: prices.camera } },
      ],
    },
    ...changes,
  } as Stripe.Subscription;
}

function read(
  lines = [line(prices.pro, 1), line(prices.camera, 2)],
  inv = invoice(),
  sub = subscription(),
  at = now,
) {
  return cameraCreditFromInvoice(inv, lines, sub, prices, at);
}

describe('camera credit paid-invoice evidence', () => {
  it('uses the paid lines, never the current selected quantity', () => {
    expect(read()).toEqual({
      plan: 'pro',
      extraCameras: 2,
      invoiceId: 'in_1',
      subscriptionId: 'sub_1',
      periodStart: new Date(start * 1000).toISOString(),
      periodEnd: new Date(end * 1000).toISOString(),
    });
  });

  it('supports paid Pro without extras and Starter renewal after a downgrade', () => {
    expect(read([line(prices.pro, 1)])).toMatchObject({ plan: 'pro', extraCameras: 0 });
    expect(read([line(prices.starter, 1)])).toMatchObject({ plan: 'starter', extraCameras: 0 });
  });

  it.each(['draft', 'open', 'void', 'uncollectible'] as const)(
    'grants nothing for an invoice that is %s',
    (status) => expect(read(undefined, invoice({ status }))).toBeNull(),
  );

  it.each(['trialing', 'canceled', 'incomplete_expired', 'paused'] as const)(
    'does not treat a %s subscription as paid camera evidence',
    (status) => expect(read(undefined, undefined, subscription({ status }))).toBeNull(),
  );

  it('rejects zero-dollar trial lines even after the subscription became active', () => {
    expect(
      read([line(prices.pro, 1, { amount: 0 }), line(prices.camera, 999, { amount: 0 })]),
    ).toBeNull();
    expect(read(undefined, undefined, subscription({ trial_end: end }))).toBeNull();
  });

  it('requires current coverage, not a future or already expired paid invoice', () => {
    expect(read(undefined, undefined, undefined, start - 1)).toBeNull();
    expect(read(undefined, undefined, undefined, end)).toBeNull();
    expect(read(undefined, undefined, undefined, start)).not.toBeNull();
  });

  it('does not grant an old period after the subscription has renewed', () => {
    const sub = subscription();
    sub.items.data[0]!.current_period_start = end;
    sub.items.data[0]!.current_period_end = end + 30 * 86_400;
    expect(read(undefined, undefined, sub)).toBeNull();
  });

  it('never derives a new recurring quantity from prorations', () => {
    const proration = line(prices.camera, 999, {
      parent: {
        type: 'subscription_item_details',
        invoice_item_details: null,
        subscription_item_details: {
          subscription: 'sub_1',
          subscription_item: 'si_camera',
          invoice_item: null,
          proration: true,
          proration_details: null,
        },
      },
    });
    expect(read([proration])).toBeNull();
    expect(read([line(prices.pro, 1), proration])).toMatchObject({ extraCameras: 0 });
  });

  it('rejects customer/subscription mismatches and non-subscription invoices', () => {
    expect(read(undefined, invoice({ customer: 'cus_other' }))).toBeNull();
    expect(read(undefined, invoice({ parent: null }))).toBeNull();
    expect(read(undefined, undefined, subscription({ id: 'sub_other' }))).toBeNull();
  });

  it.each([-1, 0, 0.5, 1000, Number.NaN])('refuses malformed camera quantity %s', (quantity) => {
    expect(() => read([line(prices.pro, 1), line(prices.camera, quantity)])).toThrow();
  });

  it('refuses an unknown quantity on an invoiced camera line', () => {
    expect(() => read([line(prices.pro, 1), line(prices.camera, 1, { quantity: null })])).toThrow();
  });

  it('accepts 999 cameras without money arithmetic overflowing', () => {
    expect(read([line(prices.pro, 1), line(prices.camera, 999)])).toMatchObject({
      extraCameras: 999,
    });
  });

  it('refuses duplicate plans, duplicate camera lines, unknown recurring prices and Starter extras', () => {
    for (const lines of [
      [line(prices.pro, 1), line(prices.starter, 1)],
      [line(prices.pro, 1), line(prices.camera, 1), line(prices.camera, 2)],
      [line(prices.pro, 1), line('price_unknown', 1)],
      [line(prices.starter, 1), line(prices.camera, 1)],
      [line(prices.pro, 2)],
    ])
      expect(() => read(lines)).toThrow();
  });

  it('refuses mixed currency, foreign subscription lines and inconsistent periods', () => {
    for (const camera of [
      line(prices.camera, 1, { currency: 'eur' }),
      line(prices.camera, 1, { period: { start: start + 1, end } }),
      line(prices.camera, 1, {
        parent: {
          type: 'subscription_item_details',
          invoice_item_details: null,
          subscription_item_details: {
            subscription: 'sub_other',
            subscription_item: 'si_other',
            invoice_item: null,
            proration: false,
            proration_details: null,
          },
        },
      }),
    ])
      expect(() => read([line(prices.pro, 1), camera])).toThrow();
  });

  it('does not confuse an unrelated one-off invoice item with a camera subscription', () => {
    const unrelated = line('price_shipping', 1, { parent: null });
    expect(read([line(prices.pro, 1), unrelated])).toMatchObject({ extraCameras: 0 });
  });
});
