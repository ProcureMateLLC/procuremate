import type Stripe from 'stripe';
import type { BillingPlanId } from '@/lib/billing/pricing';
import type { PlanPriceIds } from './plan-subscription';

export interface PaidCameraCredit {
  plan: BillingPlanId;
  extraCameras: number;
  invoiceId: string;
  subscriptionId: string;
  periodStart: string;
  periodEnd: string;
}

/** A selected quantity is not payment evidence: use only paid recurring lines. */
export function cameraCreditFromInvoice(
  invoice: Stripe.Invoice,
  lines: Stripe.InvoiceLineItem[],
  sub: Stripe.Subscription,
  prices: PlanPriceIds,
  nowSeconds = Date.now() / 1000,
): PaidCameraCredit | null {
  const parent = invoice.parent?.subscription_details?.subscription;
  const subscriptionId = typeof parent === 'string' ? parent : parent?.id;
  const customerId = typeof invoice.customer === 'string' ? invoice.customer : invoice.customer?.id;
  const subCustomer = typeof sub.customer === 'string' ? sub.customer : sub.customer.id;
  if (
    invoice.status !== 'paid' ||
    sub.status !== 'active' ||
    subscriptionId !== sub.id ||
    customerId !== subCustomer ||
    (sub.trial_end != null && sub.trial_end > nowSeconds)
  )
    return null;

  const recurring = lines.filter(
    (line) =>
      line.parent?.type === 'subscription_item_details' &&
      !line.parent.subscription_item_details?.proration,
  );
  if (recurring.length === 0 || recurring.every((line) => line.amount === 0)) return null;
  const bases = recurring.filter((line) => {
    const price = line.pricing?.price_details?.price;
    const id = typeof price === 'string' ? price : price?.id;
    return id === prices.starter || id === prices.pro;
  });
  if (bases.length !== 1 || bases[0]?.quantity !== 1)
    throw new Error('Paid camera credit requires exactly one recurring plan');
  const base = bases[0];
  const basePrice = base.pricing?.price_details?.price;
  const plan =
    (typeof basePrice === 'string' ? basePrice : basePrice?.id) === prices.pro ? 'pro' : 'starter';
  const cameras = recurring.filter((line) => {
    const price = line.pricing?.price_details?.price;
    return (typeof price === 'string' ? price : price?.id) === prices.camera;
  });
  if (cameras.length > 1 || recurring.length !== 1 + cameras.length)
    throw new Error('Paid invoice contains an unrecognized recurring item');
  if (cameras[0] && (cameras[0].quantity == null || cameras[0].quantity <= 0))
    throw new Error('Paid invoice contains an invalid camera quantity');
  const extraCameras = cameras[0]?.quantity ?? 0;
  if (
    !Number.isSafeInteger(extraCameras) ||
    extraCameras < 0 ||
    extraCameras > 999 ||
    (plan === 'starter' && extraCameras !== 0)
  )
    throw new Error('Paid invoice contains an invalid camera quantity');
  const { start, end } = base.period;
  for (const line of recurring) {
    const parentSub = line.parent?.subscription_item_details?.subscription;
    if (
      parentSub !== sub.id ||
      invoice.currency !== 'usd' ||
      line.currency !== invoice.currency ||
      !Number.isSafeInteger(line.amount) ||
      line.amount <= 0 ||
      line.period.start !== start ||
      line.period.end !== end
    )
      throw new Error('Paid invoice has inconsistent recurring coverage');
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start)
    throw new Error('Paid invoice has invalid coverage dates');
  // A delayed invoice cannot restore an expired period after renewal, and a
  // prepaid future invoice must not grant spendable credit early.
  const currentPeriod = sub.items.data[0];
  if (
    start > nowSeconds ||
    end <= nowSeconds ||
    start !== currentPeriod?.current_period_start ||
    end !== currentPeriod.current_period_end
  )
    return null;
  return {
    plan,
    extraCameras,
    invoiceId: invoice.id,
    subscriptionId: sub.id,
    periodStart: new Date(start * 1000).toISOString(),
    periodEnd: new Date(end * 1000).toISOString(),
  };
}
