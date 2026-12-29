import { describe, it, expect, vi, beforeEach } from 'vitest';
import { ensureStripeCustomer } from '@/lib/stripe/customer';

const stripeCustomersCreate = vi.fn();

vi.mock('@/lib/stripe/client', () => ({
  getStripe: () => ({
    customers: { create: stripeCustomersCreate },
  }),
}));

beforeEach(() => {
  vi.resetAllMocks();
});

describe('ensureStripeCustomer', () => {
  it('returns existing id if already set', async () => {
    const sb = {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => ({ data: { stripe_customer_id: 'cus_existing' } }),
          }),
        }),
        update: () => ({ eq: async () => ({ error: null }) }),
      }),
    } as never;
    const id = await ensureStripeCustomer(sb, 'org-1', 'owner@example.com', 'Acme');
    expect(id).toBe('cus_existing');
    expect(stripeCustomersCreate).not.toHaveBeenCalled();
  });

  it('creates a new customer (keyed on the org) and claims the column conditionally', async () => {
    stripeCustomersCreate.mockResolvedValueOnce({ id: 'cus_new' });
    const updateCalls: Record<string, unknown>[] = [];
    const sb = {
      from: () => ({
        select: () => ({
          eq: () => ({ maybeSingle: async () => ({ data: { stripe_customer_id: null } }) }),
        }),
        update: (patch: Record<string, unknown>) => {
          updateCalls.push(patch);
          // .update().eq().is('stripe_customer_id', null).select().maybeSingle()
          return {
            eq: () => ({
              is: () => ({
                select: () => ({
                  maybeSingle: async () => ({ data: { stripe_customer_id: 'cus_new' } }),
                }),
              }),
            }),
          };
        },
      }),
    } as never;
    const id = await ensureStripeCustomer(sb, 'org-1', 'owner@example.com', 'Acme');
    expect(id).toBe('cus_new');
    // Idempotency key collapses concurrent first-touches to ONE Stripe customer.
    expect(stripeCustomersCreate).toHaveBeenCalledWith(
      { email: 'owner@example.com', name: 'Acme', metadata: { organization_id: 'org-1' } },
      { idempotencyKey: 'ensure-customer-org-1' },
    );
    expect(updateCalls).toContainEqual({ stripe_customer_id: 'cus_new' });
  });

  it('returns the winner id when a concurrent request already claimed the customer', async () => {
    stripeCustomersCreate.mockResolvedValueOnce({ id: 'cus_mine' });
    let selectCalls = 0;
    const sb = {
      from: () => ({
        select: () => ({
          eq: () => ({
            maybeSingle: async () => {
              selectCalls += 1;
              // 1st read: none yet. 2nd read (fresh, after losing the claim): the winner.
              return { data: { stripe_customer_id: selectCalls === 1 ? null : 'cus_winner' } };
            },
          }),
        }),
        // The conditional update matches no row (already set) → returns null.
        update: () => ({
          eq: () => ({
            is: () => ({ select: () => ({ maybeSingle: async () => ({ data: null }) }) }),
          }),
        }),
      }),
    } as never;
    const id = await ensureStripeCustomer(sb, 'org-1', 'owner@example.com', 'Acme');
    expect(id).toBe('cus_winner');
  });
});
