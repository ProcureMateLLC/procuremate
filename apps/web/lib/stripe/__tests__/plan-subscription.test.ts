import { describe, expect, it } from 'vitest';
import type Stripe from 'stripe';
import { buildPlanUpdate, selectionFromSubscription } from '../plan-subscription';

const ids = { starter: 'price_starter', pro: 'price_pro', camera: 'price_camera' };
function subscription(plan = ids.starter, extras = 0): Stripe.Subscription {
  return {
    items: {
      has_more: false,
      data: [
        { id: 'si_base', quantity: 1, price: { id: plan } },
        ...(extras ? [{ id: 'si_camera', quantity: extras, price: { id: ids.camera } }] : []),
      ],
    },
  } as unknown as Stripe.Subscription;
}
describe('subscription plan contract', () => {
  it('grants one included camera through Pro, only paid extras through the addon', () => {
    expect(selectionFromSubscription(subscription(ids.pro, 4), ids)).toEqual({
      plan: 'pro',
      extraCameras: 4,
    });
    expect(selectionFromSubscription(subscription(), ids)).toEqual({
      plan: 'starter',
      extraCameras: 0,
    });
  });
  it('rejects legacy building addons and Starter cameras rather than silently charging', () => {
    expect(() => selectionFromSubscription(subscription(ids.starter, 1), ids)).toThrow();
    expect(() => selectionFromSubscription(subscription('price_building'), ids)).toThrow();
    const doubled = subscription();
    doubled.items.data[0]!.quantity = 2;
    expect(() => selectionFromSubscription(doubled, ids)).toThrow();
  });
  it('updates rather than duplicates the base and avoids immediate charges', () => {
    const update = buildPlanUpdate(
      subscription(ids.pro, 2),
      { plan: 'starter', extraCameras: 0 },
      ids,
      { acceptedAt: 'now', version: 'v1' },
    );
    expect(update.items).toEqual([
      { id: 'si_base', price: ids.starter, quantity: 1 },
      { id: 'si_camera', deleted: true },
    ]);
    expect(update.proration_behavior).toBe('none');
    expect(update.billing_cycle_anchor).toBe('unchanged');
  });
});
