import type Stripe from 'stripe';
import {
  BILLING_PLANS,
  CAMERA_MONTHLY_USD,
  monthlyPlanUsd,
  type BillingPlanId,
} from '@/lib/billing/pricing';
import { STRIPE_PRICES } from './client';

export interface PlanSelection {
  plan: BillingPlanId;
  extraCameras: number;
}
export interface PlanPriceIds {
  starter: string;
  pro: string;
  camera: string;
}

export function configuredPlanPrices(): PlanPriceIds {
  return {
    starter: STRIPE_PRICES.starter(),
    pro: STRIPE_PRICES.pro(),
    camera: STRIPE_PRICES.camera(),
  };
}

/** Verify money and recurring cadence before opening a checkout or changing a subscription. */
export async function validatePlanPrices(
  stripe: Stripe,
  selection: PlanSelection,
): Promise<PlanPriceIds> {
  monthlyPlanUsd(selection.plan, selection.extraCameras);
  const ids = configuredPlanPrices();
  if (new Set(Object.values(ids)).size !== 3) throw new Error('Billing prices must be distinct');
  const expected = [
    {
      id: ids[selection.plan],
      amount: BILLING_PLANS[selection.plan].monthlyUsd * 100,
      purpose: `${selection.plan}_plan`,
    },
    ...(selection.extraCameras > 0
      ? [{ id: ids.camera, amount: CAMERA_MONTHLY_USD * 100, purpose: 'camera_addon' }]
      : []),
  ];
  for (const entry of expected) {
    const price = await stripe.prices.retrieve(entry.id);
    if (
      !price.active ||
      price.currency !== 'usd' ||
      price.unit_amount !== entry.amount ||
      price.type !== 'recurring' ||
      price.recurring?.interval !== 'month' ||
      price.recurring.interval_count !== 1 ||
      price.recurring.usage_type !== 'licensed' ||
      price.metadata.pm_purpose !== entry.purpose ||
      price.transform_quantity ||
      price.billing_scheme !== 'per_unit'
    ) {
      throw new Error('Our billing configuration is being updated. Please try again shortly.');
    }
  }
  return ids;
}

/** Stripe line items, not client metadata, determine granted entitlements. */
export function selectionFromSubscription(
  sub: Stripe.Subscription,
  ids: PlanPriceIds,
): PlanSelection {
  const bases = sub.items.data.filter((i) => i.price.id === ids.starter || i.price.id === ids.pro);
  if (sub.items.has_more || bases.length !== 1 || bases[0]?.quantity !== 1)
    throw new Error('Subscription must contain exactly one plan');
  const plan = bases[0].price.id === ids.pro ? 'pro' : 'starter';
  const cameras = sub.items.data.filter((i) => i.price.id === ids.camera);
  if (cameras.length > 1 || sub.items.data.some((i) => i !== bases[0] && i.price.id !== ids.camera))
    throw new Error('Subscription contains an unrecognized billing item');
  const extraCameras = cameras[0]?.quantity ?? 0;
  monthlyPlanUsd(plan, extraCameras);
  return { plan, extraCameras };
}

/** Update the existing subscription: preserve its discounts, dates and payment method. */
export function buildPlanUpdate(
  sub: Stripe.Subscription,
  selection: PlanSelection,
  ids: PlanPriceIds,
  consent: { acceptedAt: string; version: string },
): Stripe.SubscriptionUpdateParams {
  monthlyPlanUsd(selection.plan, selection.extraCameras);
  const current = selectionFromSubscription(sub, ids);
  const base = sub.items.data.find((i) => i.price.id === ids[current.plan])!;
  const camera = sub.items.data.find((i) => i.price.id === ids.camera);
  return {
    items: [
      { id: base.id, price: ids[selection.plan], quantity: 1 },
      ...(selection.extraCameras > 0
        ? [
            {
              ...(camera ? { id: camera.id } : {}),
              price: ids.camera,
              quantity: selection.extraCameras,
            },
          ]
        : camera
          ? [{ id: camera.id, deleted: true as const }]
          : []),
    ],
    // No unexpected immediate invoice. The selected monthly price starts at renewal.
    proration_behavior: 'none',
    billing_cycle_anchor: 'unchanged',
    payment_behavior: 'error_if_incomplete',
    metadata: {
      billing_plan: selection.plan,
      paid_camera_count: String(selection.extraCameras),
      auto_renewal_consent_at: consent.acceptedAt,
      auto_renewal_consent_version: consent.version,
    },
  };
}
